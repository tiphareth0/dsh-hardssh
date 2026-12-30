/**
 * The `ctx.fs` switching facade: routes every filesystem call to the backend
 * of the SESSION's workspace — a local session operates on the local sandbox,
 * an SSH-bound workspace on the remote host the workspace is bound to.
 *
 * Routing anchor: the cwd the tool call was made under (`resolve`'s
 * `opts.cwd`, the write/edit `sandboxPolicy.workspaceRoot`). The resolver
 * ("which SSH workspace owns this cwd?") lives in the deps; a hit routes to
 * that workspace's remote backend, a miss to the local backend. Later
 * operations (stat/read/write) receive only the resolved `FsTarget`, so the
 * backend identity is encoded into the target key — `ssh:<recordId>:<remoteKey>`
 * for remote targets, bare local keys for local ones — and decoded on every
 * dispatch. This keeps two SSH workspaces on DIFFERENT hosts (or different
 * directories on the SAME host) from colliding, and never misroutes a local
 * target.
 *
 * @module dsh-hardssh/switch-fs
 */

import { FileSystem, FsError } from '@deepseek-ai/dsh-fs'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import type {
  FsDeleteOutcome,
  FsDirEntry,
  FsEditOutcome,
  FsEditRequest,
  FsInfo,
  FsMoveOutcome,
  FsPathInfo,
  FsTarget,
  FsWriteBytesOutcome,
  FsWriteIntent,
  FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Context } from '@deepseek-ai/cordis'
import { translateAnchorPath } from '../shared/path-utils.ts'
import { isPathUnder } from '../shared/path-utils.ts'
import { currentAmbientWorkspaceId } from '../runtime/call-context.ts'

/** Key namespace: 'ssh:<recordId>:' (legacy) or 'wfs://<id>/' (current)
 *  for remote/workspace-bound targets. Both decode; new keys emit wfs://. */
export const REMOTE_PREFIX = 'ssh:'
/** New URI-style workspace namespace marker. */
export const WFS_PREFIX = 'wfs://'
/** Strict WFS key prefix (includes the double slash + separator). */
export const WFS_NAMESPACE_MARKER = `${WFS_PREFIX}`

/** Route one cwd anchor to a backend + namespace. */
export interface WorkspaceWorld {
  backend: FileSystem
  /** '' for local; 'wfs://<id>/' or legacy 'ssh:<recordId>:' for one workspace. */
  namespace: string
  /** The local anchor dir of the SSH workspace ('' for local) — used to
   *  translate a model-supplied anchor path into the remote root. */
  anchorPath?: string
  /** The remote root of the SSH workspace ('' for local). */
  remoteRoot?: string
}

/** Routing resolver offered by the mount site. */
export interface SwitchFsDeps {
  local: FileSystem
  /** The world for a session cwd (undefined = local). */
  worldFor(cwd: string | undefined): WorkspaceWorld
  /** The world owning one namespaced target key (never undefined: every
   *  key this facade issued maps back). */
  worldForNamespace(namespace: string): WorkspaceWorld | undefined
  /** Client-side roots that must stay LOCAL even in a bound workspace (dsh's
   *  own `~/.dsh` with skills & harness state, plugin configs, …). Default
   *  routing in a remote world is REMOTE for everything else. */
  localRoots?: ReadonlyArray<string>
  /** Windows inside `localRoots` that must NEVER be treated as local
   *  infrastructure — the managed workspace ANCHOR ROOT. Anchors physically
   *  live under `~/.dsh`, so without this carve-out a path inside the anchors
   *  window (including a stale anchor dir with no ledger record) would fall
   *  into the local exception and a remote session would silently write to
   *  the client machine. Semantics: local exception = localRoots MINUS
   *  exclusions. */
  localRootExclusions?: ReadonlyArray<string>
  /** Roots whose contents are NEVER accessible through this seam — the
   *  encrypted credential store. Enforced on every dispatch path (see
   *  `assertNotDenied`), so a bound session's agent cannot read the vault
   *  ciphertext through the routed filesystem and attack it offline. It does
   *  NOT constrain a command that runs natively on this machine as the same
   *  user (e.g. the client-side `pwsh` tool). */
  deniedRoots?: ReadonlyArray<string>
  /** The world owning an ABSOLUTE workspace anchor path (the caller's own
   *  workspace or a SIBLING workspace's anchor), or undefined when no
   *  workspace claims that path. Consulted BEFORE the `localRoots`
   *  carve-out: managed SSH workspace anchors live under `~/.dsh` (a
   *  declared local root), so routing a sibling anchor to local would
   *  silently run a remote-workspace file operation on this machine. */
  worldForAnchorPath?(path: string): WorkspaceWorld | undefined
  /** Resolve an ambient AsyncLocalStorage workspace id to its world. */
  worldForWorkspace?(workspaceId: string): WorkspaceWorld | undefined
}

/** Membership test for a REMOTE world. Default: EVERYTHING routes remote —
 *   a bound session's work lives on the server (including absolute paths
 *   outside the workspace tree, e.g. another project dir on that host).
 *   The ONLY exclusion is the DECLARED client infrastructure (`localRoots`:
 *   dsh's own `~/.dsh` with skills + harness state, plugin configs, …),
 *   which stays local on any client OS. `localRootExclusions` subtract the
 *   workspace-anchor window from that exception, because anchors physically
 *   live under `~/.dsh` and must never be treated as local. No host-OS
 *   syntax guessing. */
function belongsToRemoteWorld(path: string, deps: Pick<SwitchFsDeps, 'localRoots' | 'localRootExclusions'>): boolean {
  if (deps.localRootExclusions?.some((root) => isPathUnder(root, path)) === true) return true
  if (deps.localRoots !== undefined && deps.localRoots.some((root) => isPathUnder(root, path))) return false
  return true
}

/** The routing filesystem facade. */
export class SwitchFileSystem extends FileSystem {
  private readonly local: FileSystem

  constructor(ctx: Context, private readonly deps: SwitchFsDeps) {
    super(ctx)
    this.local = deps.local
  }

  /** The deployment's local backend is still a sandboxed filesystem, and
   *  `dsh-tool-fs` reads this capability fact ONCE at apply() to decide whether
   *  to advertise `sandbox_permissions` / `justification` at all. Returning
   *  undefined here disabled that escalation entry for EVERY session,
   *  including purely local ones, so the local backend's mode is the honest
   *  answer. Remote worlds are not confined by the local sandbox, so a wider
   *  per-call policy is meaningless for them and is dropped at the call site
   *  instead of being silently swallowed by a 4-parameter remote backend. */
  override get sandboxMode(): SandboxMode | undefined {
    return this.local.sandboxMode
  }

  /** Encode a raw key into the world's namespace. */
  private encode(rawKey: string, namespace: string): string {
    return namespace === '' ? rawKey : `${namespace}${rawKey}`
  }

  /** Decode a namespaced key back to (rawKey, world). Supports both the
   *  current `wfs://<id>/…` form and the legacy `ssh:<recordId>:…` form. */
  private decode(key: string): { rawKey: string; world: WorkspaceWorld } | undefined {
    if (key.startsWith(WFS_NAMESPACE_MARKER)) {
      // wfs://<encodedId>/<raw path>
      const rest = key.slice(WFS_NAMESPACE_MARKER.length)
      const end = rest.indexOf('/')
      if (end > 0) {
        const namespace = `wfs://${rest.slice(0, end + 1)}` // 'wfs://<id>/'
        const world = this.deps.worldForNamespace(namespace)
        if (world !== undefined) return { rawKey: rest.slice(end + 1), world }
      }
      // Unknown workspace namespace: fail closed (never fall through to local).
      return undefined
    }
    if (key.startsWith(REMOTE_PREFIX)) {
      const end = key.indexOf(':', REMOTE_PREFIX.length)
      if (end > REMOTE_PREFIX.length) {
        const namespace = key.slice(0, end + 1)
        const world = this.deps.worldForNamespace(namespace)
        if (world !== undefined) return { rawKey: key.slice(namespace.length), world }
      }
      // Unknown SSH namespace: the owning workspace was removed (or the key
      // is stale from before a plugin reload). Fail closed — never fall
      // through to the local backend with a remote key, which could silently
      // misroute an operation to the wrong filesystem. Callers treat an
      // undefined decode as "cannot route this target".
      return undefined
    }
    // A plain key addresses the LOCAL world, and this is the funnel every
    // target-based operation decodes through (stat/readText/streamText/
    // readBytes/listDir/writeText/editText) — not just resolve/lstat. The deny
    // check therefore lives here as well, so a protected client directory stays
    // unreachable no matter how the target was obtained. The local backend keys
    // targets by CANONICAL path, so a symlink into the protected directory is
    // refused too.
    this.assertNotDenied(key, '')
    return { rawKey: key, world: { backend: this.local, namespace: '' } }
  }

  /**
   * Refuse a protected client directory before any backend sees it.
   *
   * Only a LOCAL world is checked: for a remote world the path is a path on the
   * SERVER, which may legitimately look like a client path (both can be
   * `/home/me/.dsh/…`).
   *
   * @param path - the path (or canonical target key) about to be dispatched.
   * @param namespace - the resolved world's namespace ('' = local).
   */
  private assertNotDenied(path: string, namespace: string): void {
    if (namespace !== '') return
    const denied = this.deps.deniedRoots?.find(root => isPathUnder(root, path))
    if (denied !== undefined) {
      throw new Error(`fs-hardssh: '${path}' is not accessible through the workspace filesystem (protected client directory)`)
    }
  }

  /**
   * Deny-check a LOCAL path robustly: resolve relative paths against the call's
   * cwd, then canonicalize through the nearest existing ancestor so a symlink
   * pointing into the protected client directory cannot bypass the check.
   * Missing tails (ENOENT/ENOTDIR) are checked against the resolved ancestor.
   */
  private assertLocalPathAllowed(path: string, cwd: string | undefined): void {
    const absolute = isAbsolute(path) || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\')
      ? path
      : resolvePath(cwd ?? process.cwd(), path)
    this.assertNotDenied(absolute, '')
    let cursor = absolute
    const suffix: string[] = []
    for (;;) {
      let real: string
      try {
        real = realpathSync.native(cursor)
      } catch (error: unknown) {
        const code = (error as { code?: unknown }).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return
        const parent = dirname(cursor)
        if (parent === cursor) return
        suffix.unshift(basename(cursor))
        cursor = parent
        continue
      }
      // Outside the try: a denial must propagate, not look like a realpath miss.
      const target = suffix.length === 0 ? real : join(real, ...suffix)
      this.assertNotDenied(target, '')
      return
    }
  }

  /**
   * The world owning one call: an explicit anchor path (this workspace's or a
   * SIBLING's) wins over the session cwd, because anchors are physically under
   * the local-infrastructure root and would otherwise be carved out as local.
   * Falls back to the session cwd's world, then to the caller's default.
   */
  private worldForPath(path: string, cwd: string | undefined): WorkspaceWorld {
    const anchorWorld = this.deps.worldForAnchorPath?.(path)
    if (anchorWorld !== undefined) {
      this.assertNotDenied(path, anchorWorld.namespace)
      return anchorWorld
    }
    const pathWorld = this.deps.worldFor(path)
    if (pathWorld.namespace !== '' && pathWorld.anchorPath !== undefined && pathWorld.remoteRoot !== undefined) {
      return pathWorld
    }
    // Ambient binding: an unqualified POSIX or relative path inside a bound
    // tool execution (no cwd passed) routes to the ambient workspace, never local.
    if (cwd === undefined && !/^[a-zA-Z]:/.test(path) && !path.startsWith('\\\\')
      && belongsToRemoteWorld(path, this.deps)) {
      const ambientId = currentAmbientWorkspaceId()
      const ambient = ambientId === undefined ? undefined : this.deps.worldForWorkspace?.(ambientId)
      if (ambient !== undefined && ambient.namespace !== '') {
        this.assertNotDenied(path, ambient.namespace)
        return ambient
      }
    }
    const chosen = this.deps.worldFor(cwd)
    this.assertNotDenied(path, chosen.namespace)
    return chosen
  }

  override async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const world = this.worldForPath(path, opts?.cwd)
    // Translate a model-supplied LOCAL ANCHOR path into the remote root when
    // the call routes to an SSH workspace: the model sees the anchor as "the
    // current directory" (the session cwd) and may pass it verbatim. Rewrite
    // `<anchor>` / `<anchor>/…` to `<remoteRoot>` / `<remoteRoot>/…` so the
    // remote backend resolves it cleanly instead of glueing a Windows path
    // onto /data/….
    const effectivePath = world.anchorPath !== undefined && world.remoteRoot !== undefined
      ? translateAnchorPath(world.anchorPath, world.remoteRoot, path)
      : path
    // Host-infrastructure roots are considered only after anchor translation;
    // otherwise a valid remote anchor nested under ~/.dsh routes locally.
    if (world.namespace !== '' && !belongsToRemoteWorld(effectivePath, this.deps)) {
      // This is the point where the routing decision is finally LOCAL, so a
      // protected client directory is refused here rather than handed to the
      // local backend.
      this.assertLocalPathAllowed(path, opts?.cwd)
      const raw = await this.local.resolve(path, opts)
      return { targetKey: String(raw.targetKey) as FsTarget['targetKey'], displayPath: raw.displayPath }
    }
    if (world.namespace === '') {
      this.assertLocalPathAllowed(path, opts?.cwd)
    }
    const raw = await world.backend.resolve(effectivePath, this.remoteOpts(world, opts))
    return {
      targetKey: this.encode(String(raw.targetKey), world.namespace) as FsTarget['targetKey'],
      displayPath: raw.displayPath,
    }
  }

  /** The cwd a REMOTE backend must see for one world.
   *
   *  A bound session's cwd IS the workspace's local anchor directory, which
   *  exists only on this machine. Remote cwds (a real server path chosen by the
   *  model) and the local fallback pass through untouched — so this only ever
   *  rewrites the anchor, never a remote path that merely looks local.
   *
   *  Why it matters: a POSIX backend cannot tell the two apart. On Windows the
   *  anchor (`C:\…`) is not POSIX-absolute and the backend fell back to its
   *  remote root; on Linux/macOS the anchor IS absolute, so it was used as the
   *  server cwd — a relative path then resolved to `<client anchor>/app.txt`
   *  and failed root confinement (`workspace.ssh-outside-root`), and a spawn
   *  `cd`-ed into a directory that does not exist on the host. */
  private remoteOpts(
    world: WorkspaceWorld,
    opts?: { cwd?: string; signal?: AbortSignal },
  ): { cwd?: string; signal?: AbortSignal } | undefined {
    const cwd = opts?.cwd
    if (cwd === undefined || world.anchorPath === undefined || world.remoteRoot === undefined) return opts
    const translated = translateAnchorPath(world.anchorPath, world.remoteRoot, cwd)
    return translated === cwd ? opts : { ...opts, cwd: translated }
  }

  /**
   * Translate a caller's sandbox policy into the remote world's coordinates.
   * Local anchors in workspaceRoot/additionalWritableRoots become remote roots;
   * the remote backend then enforces the policy on the actual server paths.
   */
  private remoteSandboxPolicy(
    world: WorkspaceWorld,
    policy: SandboxExecutionPolicy | undefined,
  ): SandboxExecutionPolicy | undefined {
    if (policy === undefined) return undefined
    if (world.anchorPath === undefined || world.remoteRoot === undefined) return policy
    const mapRoot = (root: string): string => translateAnchorPath(world.anchorPath!, world.remoteRoot!, root)
    return {
      ...policy,
      workspaceRoot: mapRoot(policy.workspaceRoot),
      ...(policy.additionalWritableRoots === undefined
        ? {}
        : { additionalWritableRoots: policy.additionalWritableRoots.map(mapRoot) }),
    }
  }

  override processPath(target: FsTarget): string {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route stale workspace target')
    return decoded.world.backend.processPath({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath })
  }

  /**
   * Map a harness-host path into this filesystem's world.
   *
   * Only the local world can read host files. A protected client directory and
   * an SSH workspace anchor (a placeholder dir that holds no real workspace
   * files) are never mapped; everything else delegates to the local backend.
   */
  override processPathFromHostPath(hostPath: string): string | undefined {
    if (this.deps.deniedRoots?.some(root => isPathUnder(root, hostPath)) === true) return undefined
    if (this.deps.localRootExclusions?.some(root => isPathUnder(root, hostPath)) === true) return undefined
    if (this.deps.worldForAnchorPath?.(hostPath) !== undefined) return undefined
    const local = this.local as FileSystem & { processPathFromHostPath?: (path: string) => string | undefined }
    return typeof local.processPathFromHostPath === 'function' ? local.processPathFromHostPath(hostPath) : undefined
  }

  override fileUrl(target: FsTarget): string {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route stale workspace target')
    return decoded.world.backend.fileUrl({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath })
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const p = this.decode(String(parent.targetKey))
    const c = this.decode(String(child.targetKey))
    // Namespace is the stable world identity carried by every target key:
    // '' = this facade's local world, wfs://<workspace-id>/ (or the legacy
    // ssh:<workspace-id>:) = one exact workspace. Do NOT compare backend object
    // identity here. Cordis exposes services through a proxy and two reads of
    // the same backend can be distinct wrapper objects; native WorkspaceFiles
    // then rejected even two byte-identical local targets as "outside". The
    // namespace check keeps the security boundary (different worlds never mix)
    // without depending on runtime wrapper identity.
    if (p === undefined || c === undefined || p.world.namespace !== c.world.namespace) return false
    return p.world.backend.contains(
      { targetKey: p.rawKey as FsTarget['targetKey'], displayPath: parent.displayPath },
      { targetKey: c.rawKey as FsTarget['targetKey'], displayPath: child.displayPath },
    )
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) return undefined
    return decoded.world.backend.stat({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, signal)
  }

  override async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const world = this.worldForPath(path, opts?.cwd)
    const effectivePath = world.anchorPath !== undefined && world.remoteRoot !== undefined
      ? translateAnchorPath(world.anchorPath, world.remoteRoot, path)
      : path
    if (world.namespace !== '' && !belongsToRemoteWorld(effectivePath, this.deps)) {
      this.assertLocalPathAllowed(path, opts?.cwd)
      return this.local.lstat(path, opts, signal)
    }
    if (world.namespace === '') {
      this.assertLocalPathAllowed(path, opts?.cwd)
    }
    return world.backend.lstat(effectivePath, this.remoteOpts(world, opts), signal)
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    return decoded.world.backend.readText({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    return decoded.world.backend.streamText({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    return decoded.world.backend.readBytes({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, signal, maxBytes)
  }

  /** DSH 0.1.5 byte-window contract; no `override` so the same source still
   *  compiles against the earliest 0.1.5-alpha base class that lacks it. */
  async readByteRange(
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    const backend = decoded.world.backend as FileSystem & {
      readByteRange?: (target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal) => Promise<Uint8Array>
    }
    if (typeof backend.readByteRange !== 'function') {
      throw new FsError('filesystem backend does not support byte-range reads on this DSH version', 'FS_IO_ERROR')
    }
    return await backend.readByteRange.call(
      backend,
      { targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath },
      range,
      signal,
    )
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    const entries = await decoded.world.backend.listDir({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, signal)
    if (decoded.world.namespace === '') return entries
    // Re-namespace child targets so they stay routable.
    return entries.map((entry) => ({
      ...entry,
      target: {
        targetKey: this.encode(String(entry.target.targetKey), decoded.world.namespace) as FsTarget['targetKey'],
        displayPath: entry.target.displayPath,
      },
    }))
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    const policy = decoded.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(decoded.world, sandboxPolicy)
    return decoded.world.backend.writeText({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, content, expected, signal, policy)
  }

  /** Exact-byte write routed through the same world as the target key. */
  override async writeBytes(
    target: FsTarget,
    data: Uint8Array,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteBytesOutcome> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new FsError('fs-ssh: cannot route target', 'FS_IO_ERROR')
    const policy = decoded.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(decoded.world, sandboxPolicy)
    return decoded.world.backend.writeBytes(
      { targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath },
      data,
      expected,
      signal,
      policy,
    )
  }

  /** Parser-level hunk patch routed through the same world as the target key. */
  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: ReturnType<typeof import('@deepseek-ai/dsh-fs').FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new FsError('fs-ssh: cannot route target', 'FS_IO_ERROR')
    const policy = decoded.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(decoded.world, sandboxPolicy)
    return decoded.world.backend.patchText(
      { targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath },
      hunks,
      expected,
      signal,
      policy,
    )
  }

  /** Guarded regular-file removal routed through the same world as the target key. */
  override async deleteFile(
    target: FsTarget,
    expected?: { version: ReturnType<typeof import('@deepseek-ai/dsh-fs').FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new FsError('fs-ssh: cannot route target', 'FS_IO_ERROR')
    const policy = decoded.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(decoded.world, sandboxPolicy)
    return decoded.world.backend.deleteFile(
      { targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath },
      expected,
      signal,
      policy,
    )
  }

  /** Move/rename within one world; crossing worlds is refused. */
  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: ReturnType<typeof import('@deepseek-ai/dsh-fs').FsVersion> }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const from = this.decode(String(source.targetKey))
    const to = this.decode(String(destination.targetKey))
    if (from === undefined || to === undefined) throw new FsError('fs-ssh: cannot route target', 'FS_IO_ERROR')
    if (from.world.namespace !== to.world.namespace) {
      throw new FsError('cannot move across different filesystem worlds', 'FS_IO_ERROR')
    }
    const policy = from.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(from.world, sandboxPolicy)
    return from.world.backend.moveFile(
      { targetKey: from.rawKey as FsTarget['targetKey'], displayPath: source.displayPath },
      { targetKey: to.rawKey as FsTarget['targetKey'], displayPath: destination.displayPath },
      options,
      signal,
      policy,
    )
  }

  /** Watch one target in the world that owns it (local delegation or remote watcher). */
  override async watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new FsError('fs-ssh: cannot route target', 'FS_IO_ERROR')
    const raw = { targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }
    if (decoded.world.namespace === '') return this.local.watch(raw, changed, signal)
    return decoded.world.backend.watch(raw, changed, signal)
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: ReturnType<typeof import('@deepseek-ai/dsh-fs').FsVersion> },
    signal?: AbortSignal,
    sandboxPolicy?: Parameters<FileSystem['editText']>[4],
  ): Promise<FsEditOutcome> {
    const decoded = this.decode(String(target.targetKey))
    if (decoded === undefined) throw new Error('fs-ssh: cannot route target')
    const policy = decoded.world.namespace === ''
      ? sandboxPolicy
      : this.remoteSandboxPolicy(decoded.world, sandboxPolicy)
    return decoded.world.backend.editText({ targetKey: decoded.rawKey as FsTarget['targetKey'], displayPath: target.displayPath }, edit, expected, signal, policy)
  }
}

export default SwitchFileSystem
