/**
 * dsh-hardssh — host half. Owns the local⇄remote mode store, the
 * /api/dsh-hardssh route family (loopback-only), the remote_* agent
 * tools, a model-facing announcement section, the generic workspace core,
 * and — since the legacy dsh-ssh package was merged
 * in — the SSH operations capability (host manager, ssh_* tools, /api/dsh-ssh,
 * web terminal). In SSH mode the model's ordinary read/write/edit/bash tools
 * run transparently on the remote host through those switch rows. File
 * operations and SSH operations ride ONE shared SshEngine/HostStore over
 * ~/.dsh/dsh-ssh.json (a single connection pool; SSH ops and workspaces
 * invalidate together on config change). The browser half (./client) renders
 * the header buttons, the SSH config dialog, the left workspace panel, and
 * the SSH host-manager surfaces.
 *
 * The announcement section is rendered PER SESSION from the workspace facts
 * (which workspace this session's cwd binds to), never from path-string
 * heuristics. There is no tool guard layer: routing lives in the fs/subprocess
 * seams, and the subprocess facade routes the one combination that no other
 * layer can — a client-side search helper (glob/grep's bundled ripgrep) inside
 * a remote-bound session, which the workspace-search bridge answers from the
 * bound host instead of searching the local anchor placeholder.
 *
 * The single WorkspaceLedger + internal WorkspaceWorldPool are the only
 * production workspace runtime. On the first upgraded boot, the frozen legacy SSH ledger is imported once into
 * `~/.dsh/workspaces/index.v1.json`; the atomic migration report is the durable
 * cutover marker. Emergency generic-to-legacy conversion is an offline export,
 * never an alternate in-process routing mode.
 */
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { HardsshCore } from './core.ts'
import { ledgerPath, anchorRoot } from './ledger.ts'
import { GenericWorkspaceStore, type WorkspaceStoreView } from './runtime/workspace-projection.ts'
import { makeRoutes, reconcileHostWorkspaces, type HostWorkspaceReconcileDeps, type HostWorkspaceReconcileReport } from './routes.ts'
import { makeWorkspaceTools } from './tools.ts'
import { capabilityToolOpsResolver } from './workspace-tool-ops.ts'
import { SshEngine } from './ssh/engine.ts'
import { mountSshCapability, SSH_SETTINGS_NAMESPACE } from './ssh/plugin.ts'
import { HostStore } from './ssh/store.ts'
import { SecureHostStore } from './ssh/store.ts'
import { checkCommand, commandGuardTargets } from './ssh/command-policy.ts'
import { KnownHostsStore } from './ssh/known-hosts.ts'
import { withSshConfig } from './ssh/ssh-config.ts'
import { Vault } from './ssh/vault.ts'
import { WorkspaceLedger, genericAnchorRoot, genericLedgerPath } from './runtime/workspace-ledger.ts'
import { WorkspaceWorldPool, mountWorkspaceSeam } from './runtime/world-pool.ts'
import { mountAmbientWorkspaceHooks } from './runtime/ambient-hooks.ts'
import { mountWorkspaceRuntime } from './runtime/service.ts'
import { mountExecHostBridge } from './exec-host-bridge/index.ts'
import { startMcpBridgeServer } from './mcp-bridge/server.ts'
import { mountHardsshHealth, watchHardsshOptionalServices } from './runtime/health.ts'
import { inspectGenericLedger, migrateLegacySshLedger, recoverGenericLedger, type WorkspaceMigrationReport } from './runtime/workspace-migration.ts'
import type { SshWorkspaceRecord } from './protocol.ts'

/** Stable cordis plugin name. */
export const name = 'hardssh'

/**
 * Services required before the workspace surfaces can mount. `webServer` is
 * deliberately NOT here: headless profiles lack it, and a hard inject would
 * block the whole load tree — routes register through the dynamic
 * ctx.inject(['webServer'], …) below (DSH 插件规范 §4.2).
 */
export const inject = ['tools']

/** Plugin config (schemastery; optional fields use .default, never .optional). */
export interface Config {
  /**
   * Workspace-surface switch (default on). It gates ONLY the SSH-workspace
   * surfaces this row mounts after the check below: the /api/dsh-hardssh
   * workspace CRUD routes, the remote_* workspace agent tools, and the
   * workspace announcement section. It does NOT gate the SSH operations
   * capability (host manager, ssh_* tools, /api/dsh-ssh, web terminal — its
   * own `dsh-ssh` settings namespace `enabled`), the shared
   * engine/host-store/vault, the fs/subprocess routing rows, or the seam
   * replacement itself: those mount before this switch and keep running.
   */
  enabled: boolean
  /** Whether the model-facing announcement section is mounted. */
  announceToAgent: boolean
  /**
   * Secret storage mode: 'none' (default, VSCode Remote-SSH style: passwords
   * never persisted, prompted once per session) or 'vault' (encrypted at
   * rest, for unattended agents).
   *
   * This is the SINGLE SOURCE for the mode: the Vault and SecureHostStore are
   * constructed once from it when the plugin loads, so changing it requires a
   * plugin reload. The `dsh-ssh` settings namespace also exposes
   * `secretStorage` for the settings UI, but that value cannot switch storage
   * mode at runtime (see reportSecretStorageDrift below).
   */
  secretStorage: 'none' | 'vault'
  /**
   * Whether the credential vault may auto-unlock from the
   * `DSH_CREDENTIAL_PASSWORD` environment variable at plugin load.
   *
   * `'off'` (default): the vault stays locked until a password is entered, so a
   * leaked ciphertext is not enough to recover credentials. `'env'` is the
   * explicit opt-in for unattended/headless agents.
   */
  vaultAutoUnlock: 'off' | 'env'
  /**
   * SSH handshake timeout in milliseconds (default 30s).
   *
   * A first connection to a far host — DNS, TCP, key exchange, ProxyJump hops —
   * can easily exceed the previous 15s, which surfaced as a spurious "timed out"
   * on first use. Raise it for slow links; the value also bounds the whole
   * connect phase, including a SYN-level hang.
   */
  connectTimeoutMs: number
  /**
   * Connectivity-probe (`true`) budget in milliseconds (default 20s).
   *
   * The GUI's connection gate and `POST /api/dsh-ssh/test` run one trivial
   * command after the handshake; on a high-latency host this is the step that
   * decides whether the workspace is usable.
   */
  probeTimeoutMs: number
  /**
   * Close a pooled connection after this many idle milliseconds. `0` (default)
   * keeps it open.
   *
   * The old default (30 min) retired the transport while the user was away, and
   * retirement discards the in-memory session password — the next run then died
   * with `NeedsPasswordError` mid-message. Keepalive pings already hold the
   * transport, so "never" is the safe default; set a value (1 min – 24 h) only
   * when many hosts must not stay connected.
   */
  idleTimeoutMs: number
  /**
   * Budget for opening one SFTP subsystem channel (default 30s).
   *
   * A busy lab/NFS-backed host can take longer than the old 15s to spawn
   * sftp-server; the failure surfaced as
   * SFTP subsystem open timed out after 15000ms and killed the whole run.
   */
  sftpOpenTimeoutMs: number
  /** Official ctx.execHosts bridge mode (default 'auto'; 'off' disables Plane 1). */
  execHostBridge: 'auto' | 'off'
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  announceToAgent: z.boolean().default(true),
  secretStorage: z.union([z.const('none'), z.const('vault')]).default('none'),
  vaultAutoUnlock: z.union([z.const('off'), z.const('env')]).default('off'),
  /** SSH handshake timeout; a first connection to a far host can exceed 15s. */
  connectTimeoutMs: z.number().default(30_000),
  /** Connectivity-probe (`true`) budget used by the connection gate and /test. */
  probeTimeoutMs: z.number().default(20_000),
  /** Close an idle pooled connection after this many ms; 0 = keep it open. */
  idleTimeoutMs: z.number().default(0),
  /** Budget for opening one SFTP subsystem channel (5s–2min). */
  sftpOpenTimeoutMs: z.number().default(30_000),
  execHostBridge: z.union([z.const('auto'), z.const('off')]).default('auto'),
})

/**
 * The ONE effective secretStorage mode: the plugin config value, defaulting to
 * 'none'. The Vault and SecureHostStore are constructed from this value once
 * (plugin load), which is what makes it authoritative.
 */
export function resolveSecretStorageMode(config?: { secretStorage?: unknown }): 'none' | 'vault' {
  return config?.secretStorage === 'vault' ? 'vault' : 'none'
}

/** Lower/upper bounds for the connection budgets (5s … 10min). */
const TIMEOUT_FLOOR_MS = 5_000
const TIMEOUT_CEILING_MS = 10 * 60_000

/**
 * Resolve the two connection budgets from the plugin config.
 *
 * A first connection to a far host (DNS + TCP + KEX + auth + ProxyJump hops)
 * routinely exceeds the old 15s handshake budget and the old 10s probe, which
 * users experienced as a spurious "timed out" on first use. Both are now
 * configurable and default to 30s / 20s.
 *
 * Values are clamped: a bad config (`0`, `NaN`, a negative or absurd number)
 * must not disable the timeout — a zero budget would hang every connect — nor
 * pin a dead host for hours.
 * @param config - the plugin config slice (any shape; unvalidated input).
 * @returns the effective handshake and probe budgets in milliseconds.
 */
export function resolveConnectionTimeouts(config?: { connectTimeoutMs?: unknown; probeTimeoutMs?: unknown; sftpOpenTimeoutMs?: unknown }): {
  connectTimeoutMs: number
  probeTimeoutMs: number
  sftpOpenTimeoutMs: number
} {
  return {
    connectTimeoutMs: clampTimeout(config?.connectTimeoutMs, 30_000, TIMEOUT_FLOOR_MS, TIMEOUT_CEILING_MS),
    probeTimeoutMs: clampTimeout(config?.probeTimeoutMs, 20_000, TIMEOUT_FLOOR_MS, TIMEOUT_CEILING_MS),
    // A busy lab/NFS-backed host can take longer than 15s to spawn sftp-server.
    sftpOpenTimeoutMs: clampTimeout(config?.sftpOpenTimeoutMs, 30_000, 5_000, 120_000),
  }
}

/**
 * Clamp one millisecond budget.
 * @param value - the configured value (unvalidated).
 * @param fallback - used for non-numbers / NaN.
 * @param floor - smallest accepted value.
 * @param ceiling - largest accepted value.
 * @returns the effective budget.
 */
function clampTimeout(value: unknown, fallback: number, floor: number, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.trunc(value), floor), ceiling)
}

/** Idle-close bounds: 1 min … 24 h; `0` keeps a connection open. */
const IDLE_FLOOR_MS = 60_000
const IDLE_CEILING_MS = 24 * 60 * 60_000

/**
 * Resolve the idle-close budget.
 *
 * `0` (the default) keeps pooled connections open: keepalive pings hold the
 * transport, and retiring it discards the in-memory session password, which made
 * a later run fail with `NeedsPasswordError` after a period of inactivity. Any
 * non-positive or invalid value also means "never"; a real value is clamped to
 * 1 min – 24 h so it cannot disable cleanup by accident or pin a dead host.
 * @param config - the plugin config slice (any shape; unvalidated input).
 * @returns the idle-close budget in milliseconds (`0` = never).
 */
export function resolveIdleTimeout(config?: { idleTimeoutMs?: unknown }): number {
  const value = config?.idleTimeoutMs
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.max(Math.trunc(value), IDLE_FLOOR_MS), IDLE_CEILING_MS)
}

/** Read the `secretStorage` field out of a resolved settings section. */
function secretStorageOf(section: unknown): 'none' | 'vault' | undefined {
  if (typeof section !== 'object' || section === null) return undefined
  const value = (section as { secretStorage?: unknown }).secretStorage
  return value === 'vault' ? 'vault' : value === 'none' ? 'none' : undefined
}

/**
 * Report a secretStorage disagreement between the RUNNING mode (fixed when the
 * Vault/SecureHostStore were constructed at plugin load) and the value the
 * `dsh-ssh` settings namespace currently resolves to. The mode cannot change
 * at runtime, so staying silent would let the settings UI claim a storage mode
 * this process is not using.
 * @param running - the construction-time mode actually in effect.
 * @param section - the resolved `dsh-ssh` settings section (any shape).
 * @returns the warning text, or undefined when both agree / the value is unusable.
 */
export function secretStorageDriftMessage(running: 'none' | 'vault', section: unknown): string | undefined {
  const requested = secretStorageOf(section)
  if (requested === undefined || requested === running) return undefined
  return `[dsh-hardssh] secretStorage: the dsh-ssh settings namespace resolves to '${requested}' but this process is running '${running}'. The mode is fixed by the plugin config (secretStorage) when the plugin loads — the vault and host store are constructed once — so the namespace value is ignored; set secretStorage: '${requested}' in the plugin config and reload the plugin (restart dsh web) to switch.`
}

/**
 * Report secretStorage drift once at mount and on every committed settings
 * change (deduplicated, so a repeated change does not spam the log). The
 * settings service is a sibling context and cordis events travel UP from the
 * emitting ctx, so the listener sits on the root context; `ctx.effect` keeps
 * the subscription tied to this plugin's lifetime.
 * @param ctx - the plugin context (provides `settings` when present).
 * @param running - the construction-time mode actually in effect.
 */
/**
 * Resolve the root context in a version-tolerant way.
 *
 * Cordis 4.3 (DSH 0.4.0-rc.2) removed the string property `ctx.root` and exposes
 * the root through the symbol `Context.root`; accessing `ctx.root` through the
 * service proxy throws `cannot get property "root" without inject`. On older
 * lines the symbol is absent (or the property is the plain root context).
 * @param ctx - the plugin context.
 * @returns the root context when discoverable, otherwise the given context.
 */
function rootContextOf(ctx: Context): Context {
  const bySymbol = (ctx as unknown as Record<PropertyKey, unknown>)[Context.root]
  if (bySymbol !== undefined && typeof (bySymbol as Context).on === 'function') return bySymbol as Context
  return ctx
}

export function watchSecretStorageDrift(ctx: Context, running: 'none' | 'vault'): void {
  let last: string | undefined
  const report = (section: unknown): void => {
    const message = secretStorageDriftMessage(running, section)
    if (message === undefined || message === last) return
    last = message
    console.warn(message)
  }
  const settings = ctx.get('settings') as { get?: (ns: string) => unknown; describe?: unknown } | undefined
  if (typeof settings?.get === 'function') {
    report(settings.get(SSH_SETTINGS_NAMESPACE))
    // DSH 0.4.0 replaced the settings service with `SettingsForms` (describe /
    // update / configure) and no longer emits `settings/updated`. The legacy
    // event subscription stays wired only when the old `get(ns)` shape exists;
    // the event name is untyped so this still compiles against cordis 4.3's
    // stricter Events map.
    const root = rootContextOf(ctx) as unknown as {
      on?: (event: string, listener: (ns: string, next: unknown) => void) => () => void
    }
    if (typeof root.on === 'function') {
      const on = root.on
      ctx.effect(() => on('settings/updated', (ns, next) => {
        if (ns === SSH_SETTINGS_NAMESPACE) report(next)
      }), 'dsh-hardssh: secretStorage drift watch')
    }
  } else {
    // 0.4.0: the plugin's exported Config schema drives the settings forms, and
    // secretStorage remains a construction-time choice (changes take effect on
    // plugin reload). Nothing to watch here.
    console.debug('[dsh-hardssh] settings service is SettingsForms (DSH 0.4+): secretStorage drift watch is inactive')
  }
}

/** Isolated-path options for one generic startup (tests inject temp dirs). */
export interface GenericBootOptions {
  /** The frozen legacy SSH ledger file (~/.dsh/dsh-hardssh-workspaces.json). */
  legacyPath: string
  /** The generic ledger target (~/.dsh/workspaces/index.v1.json). */
  genericPath: string
  /** Migration report path. The report is also the durable cutover marker. */
  reportPath?: string
}

/**
 * Run the Phase-7 cutover sequence against one generic core. A structurally
 * valid atomic migration report is the durable cutover marker: once it exists,
 * the generic ledger is permanently authoritative and startup never compares
 * it with (or even reads) the frozen legacy source again. Without a marker the
 * one-time migration runs and atomically publishes that report only after the
 * generic snapshot has committed and verified.
 *
 * A valid marker is also a proof of existence: it records that N workspaces
 * were committed, so a MISSING or UNREADABLE ledger underneath it is data loss,
 * not a fresh deployment. `WorkspaceLedger` treats ENOENT as an empty array,
 * which would silently drop every workspace forever (the marker suppresses the
 * one-time import); this gate therefore recovers the ledger — `.last-good`,
 * then the newest `.backup-*`, then a legacy re-import — and, failing that,
 * refuses to start so the surfaces fail closed instead of showing nothing.
 *
 * A valid non-empty `.last-good` or `.backup-*` snapshot is authoritative: the
 * marker's frozen id list can be stale after later deletions/creations, so it
 * must not veto a healthy newer snapshot. Only the last-resort legacy re-import
 * is checked against the marker's ids. A corrupt ledger is first moved aside to
 * `<ledger>.corrupt-<timestamp>` (preserved for inspection, never overwritten);
 * every restore candidate is written and structurally validated in a temporary
 * file before an atomic rename. A ledger that exists and is valid is
 * authoritative even when empty (deleting every workspace is a recorded intent).
 *
 * On any failure the promise rejects and the core stays NOT ready, so workspace
 * consumers fail closed instead of silently operating local files.
 */
export async function bootstrapGenericWorkspaceCore(
  target: { initialize(): Promise<void> },
  options: GenericBootOptions,
): Promise<void> {
  const reportPath = options.reportPath ?? join(options.genericPath, '..', 'migration-report.json')
  const marker = readGenericCutoverMarker(reportPath)
  if (marker === undefined) {
    await migrateLegacySshLedger({
      mode: 'generic',
      legacyPath: options.legacyPath,
      genericPath: options.genericPath,
      reportPath,
    })
  } else if (marker.recordCount > 0) {
    const state = await inspectGenericLedger(options.genericPath)
    if (state !== 'readable') {
      const recovery = await recoverGenericLedger({
        genericPath: options.genericPath,
        legacyPath: options.legacyPath,
        expectedIds: marker.ids,
      })
      if (!recovery.recovered) {
        throw new Error(
          `generic workspace ledger '${options.genericPath}' is ${state} although the cutover marker '${reportPath}' reports ${marker.recordCount} workspace(s) `
          + `(recovery failed: ${recovery.reason ?? 'unknown reason'}); refusing to start with a reduced workspace set `
          + '— restore the ledger from a backup, or delete the marker to re-run the one-time import',
        )
      }
      // Leave durable, user-inspectable evidence: a console line alone is easy
      // to miss, and this is the only signal that workspaces came back from a
      // recovery source rather than normal startup.
      writeRecoveryReport(options.genericPath, marker, recovery)
    }
  }
  await target.initialize()
}

/** Best-effort sidecar record of one automatic ledger recovery. */
function writeRecoveryReport(
  genericPath: string,
  marker: WorkspaceMigrationReport,
  recovery: { source?: string; path?: string; recordCount?: number },
): void {
  try {
    const target = join(genericPath, '..', 'recovery-report.json')
    writeFileSync(target, `${JSON.stringify({
      schemaVersion: 1,
      recoveredAt: new Date().toISOString(),
      ledger: genericPath,
      source: recovery.source,
      sourcePath: recovery.path,
      restoredRecordCount: recovery.recordCount,
      markerRecordCount: marker.recordCount,
      markerIds: marker.ids,
    }, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.warn(`[dsh-hardssh] workspace ledger was restored but the recovery report could not be written: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Validate only the persisted report schema, never current ledger/source
 * content. The marker records that the migration committed and verified; its
 * presence is what makes later generic CRUD (including rename and deleting the
 * last SSH record) authoritative across restarts.
 *
 * The parsed marker is returned (not just a boolean) because its `recordCount`
 * is what distinguishes "the ledger is legitimately empty" from "the ledger
 * file went missing" at boot.
 *
 * @param path - the migration report path.
 * @returns the validated marker, or undefined when absent/malformed.
 */
function readGenericCutoverMarker(path: string): WorkspaceMigrationReport | undefined {
  if (!existsSync(path)) return undefined
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const marker = value as Record<string, unknown>
  if (marker.schemaVersion !== 1 || marker.mode !== 'generic') return undefined
  if (marker.status !== 'migrated' && marker.status !== 'unchanged') return undefined
  if (typeof marker.createdAt !== 'string' || Number.isNaN(Date.parse(marker.createdAt))) return undefined
  if (typeof marker.sourceDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(marker.sourceDigest)) return undefined
  if (typeof marker.targetDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(marker.targetDigest)) return undefined
  if (typeof marker.recordCount !== 'number' || !Number.isSafeInteger(marker.recordCount) || marker.recordCount < 0) return undefined
  if (!Array.isArray(marker.ids) || marker.ids.length !== marker.recordCount || marker.ids.some(id => typeof id !== 'string' || id === '')) return undefined
  if (new Set(marker.ids).size !== marker.ids.length) return undefined
  if (!Array.isArray(marker.differences) || marker.differences.some(difference => typeof difference !== 'string') || marker.differences.length !== 0) return undefined
  if (marker.backupPath !== undefined && typeof marker.backupPath !== 'string') return undefined
  return value as WorkspaceMigrationReport
}

/**
 * Migration report path next to the generic ledger (~/.dsh/workspaces/
 * migration-report.json). The migration module cannot know the deployment
 * directory (only the caller passes it through GenericBootOptions), so the
 * production assembly computes the path here once.
 */
function genericMigrationReportPath(): string {
  return join(genericLedgerPath(), '..', 'migration-report.json')
}

/** Order of the announcement section (right after the dsh-ssh section at 150). */
const SECTION_ORDER = 160

/** Minimal shape of the assembly context the guidance section reads. The DSH
 *  type (`AssembleContext`) only declares scope/signal, but the agent loop
 *  passes `{ agent, scope, signal }` (see dsh-agent assembleContextFor). */
interface GuidanceAssemblyContext {
  agent?: { session?: { header?: { cwd?: string } } }
}

/** Render the workspace guidance from the RECORD SOURCE for this session:
 *  a cwd the store binds renders the remote branch (with the real alias /
 *  remote root), everything else the local branch. No path-string matching. */
function renderWorkspaceGuidance(workspaces: WorkspaceStoreView, context: unknown): string {
  const agent = (context as GuidanceAssemblyContext).agent
  const cwd = agent?.session?.header?.cwd
  const record = cwd === undefined || cwd === '' ? undefined : workspaces.findByAnchorSync(cwd)
  if (record === undefined) return localGuidance()
  return remoteGuidance(record)
}

/** Local-session branch of the announcement. Exported for the guidance test. */
export function localGuidance(): string {
  return '本机已安装 dsh-hardssh 插件（SSH 工作区）。当前会话是本机工作区：正常使用全部工具（pwsh / glob / grep / read / write / edit），文件操作在本机。remote_ls / remote_search / remote_status 与 ssh_exec / ssh_upload / ssh_download / ssh_tunnel / ssh_cluster 用于一次性远程运维（消耗真实远程资源，先确认再执行）。用户提到「SSH 工作区 / 远程工作区 / 远程文件 / 远程项目 / 远程服务器上改代码」时即指本插件。'
}

/**
 * SSH-bound-session branch of the announcement.
 *
   * The tool facts here must match the seams. read/write/edit route through
   * `SwitchFileSystem` (server data remote, client-declared local roots local).
   * glob/grep run the CLIENT's bundled ripgrep through `ctx.subprocess`; in a
   * bound session the subprocess facade's workspace-search bridge intercepts
   * that invocation and serves it against the remote workspace (native rg on
   * the server when present, the find/grep or SFTP ladder otherwise) — it is
   * NOT refused. `pwsh` is a client-native binary and runs on this machine.
 *
 * Exported for the guidance test.
 */
export function remoteGuidance(record: SshWorkspaceRecord): string {
  return `本机已安装 dsh-hardssh 插件（SSH 工作区）。当前会话绑定到远程工作区「${record.title}」（${record.alias} @ ${record.remoteRoot}）：
- read / write / edit 自动路由到远程（SFTP）；路径用远程绝对路径（如 ${record.remoteRoot}/src/main.ts），相对路径以远程根目录为基准。
- glob / grep 在 SSH 工作区里**直接查远端**：宿主机有 ripgrep 时在服务器上执行同一条 rg 命令；没有时代答（POSIX find/grep 模板或 SFTP 遍历），返回格式与原生一致（glob 只列文件，grep 返回「路径:行号:内容」）。搜索路径按工作区根用 POSIX 形式给出，超出工作区根的路径会被拒绝。需要正则内容检索、更多条数/字节控制时用 remote_search（可选 syntax="regex"，宿主机既无 rg 也无 GNU grep 时会明确报错），列目录用 remote_ls，连接与回退状态用 remote_status。
- pwsh / powershell / cmd 是客户端原生二进制，在本机执行；远端为 POSIX 主机时请用 bash 语义命令或 ssh_exec。
- 远程操作消耗真实远程资源，先确认再执行。`
}

/**
 * The members of the host workspace registry this plugin uses. Both the 0.2.0
 * `ctx.workspace` service (`@deepseek-ai/dsh-workspace`) and the pre-0.2.0
 * `workspaceRegistry` service satisfy it.
 */
export interface HostWorkspaceRegistry {
  /** Resolve one path to its registered workspace; REJECTS for a missing path. */
  resolveByPath(path: string): Promise<{ id: string } | undefined>
  /** Register one existing directory; returns the existing record for a repeat call. */
  create(path: string, title?: string): Promise<{ id: string }>
  /** Remove the registration only; answers false for an unknown id. */
  delete(id: string): Promise<boolean>
}

/**
 * Resolve the host workspace registry across DSH versions.
 *
 * 0.2.0 renamed this service: `@deepseek-ai/dsh-workspace` registers
 * `super(ctx, 'workspace')` and ships no `workspaceRegistry` alias. A
 * single-name lookup therefore silently no-ops on 0.2.0 — the anchor never
 * becomes a real sidebar workspace, and nothing reports it. Newest name first;
 * the shape check keeps an unrelated same-named service from being mistaken for
 * the registry.
 * @param ctx - host plugin context.
 * @returns the registry, or undefined when this deployment has none.
 */
export function hostWorkspaceRegistry(ctx: Context): HostWorkspaceRegistry | undefined {
  const candidate = (ctx.get('workspace') ?? ctx.get('workspaceRegistry')) as Partial<HostWorkspaceRegistry> | undefined
  if (candidate === undefined) return undefined
  if (typeof candidate.create !== 'function' || typeof candidate.resolveByPath !== 'function') return undefined
  return candidate as HostWorkspaceRegistry
}

/**
 * Resolve one path through a registry whose `resolveByPath` rejects (rather than
 * answering undefined) for a path it does not know. Both readings mean the same
 * thing here: not registered.
 * @param registry - the host workspace registry.
 * @param path - the anchor path to look up.
 * @returns the registered workspace, or undefined when it is not registered.
 */
export async function resolveHostWorkspace(registry: HostWorkspaceRegistry, path: string): Promise<{ id: string } | undefined> {
  try {
    return await registry.resolveByPath(path)
  } catch {
    return undefined
  }
}

/**
 * A-04 startup half: replay host-workspace registration for every stored
 * record once the workspace store is ready, so a process restart (or a create
 * whose registration failed before the compensating rollback existed) cannot
 * leave a binding whose sidebar entry is missing. `registerHostWorkspace` is
 * create-if-missing, so replay is idempotent.
 *
 * Thin delegation to the shared `reconcileHostWorkspaces` (src/routes.ts) that
 * the loopback-guarded `/reconcile` route also calls, so the two halves cannot
 * drift. This wrapper owns the startup-only rules: never reject (a broken host
 * registry or an unreadable ledger must not break plugin load) and log what
 * happened instead of surfacing it to the loader.
 * @param deps - the record source and the host-registry registration hook.
 * @returns the shared reconcile report (empty when the record list failed).
 */
export async function reconcileHostWorkspacesOnStartup(deps: HostWorkspaceReconcileDeps): Promise<HostWorkspaceReconcileReport> {
  try {
    const report = await reconcileHostWorkspaces(deps)
    // The shared helper reports an unreadable record source instead of
    // throwing; the startup path must still surface it in the log.
    if (report.listError !== undefined) {
      console.warn(`[dsh-hardssh] host-workspace startup reconciliation could not list workspaces: ${report.listError}`)
    }
    for (const failure of report.failures) {
      console.warn(`[dsh-hardssh] host-workspace startup reconciliation failed for workspace '${failure.id}': ${failure.error}`)
    }
    return report
  } catch (error) {
    console.warn(`[dsh-hardssh] host-workspace startup reconciliation failed: ${error instanceof Error ? error.message : String(error)}`)
    return { registered: 0, failures: [] }
  }
}

/**
 * Mount the mode store, routes, tools, announcement, guard, and the shared core.
 * @param ctx - host plugin context carrying tools/systemPrompt (webServer optional).
 * @param config - resolved plugin config (schema defaults applied by the loader).
 */
export function apply(ctx: Context, config?: Config): void {
  const resolved = {
    enabled: config?.enabled ?? true,
    announceToAgent: config?.announceToAgent ?? true,
    // Secret storage: 'none' (VSCode Remote-SSH style; default) or 'vault'.
    // Single-sourced: the Vault/SecureHostStore below are built from THIS
    // value, and any disagreement with the dsh-ssh settings namespace is
    // reported through secretStorageDriftMessage (never silently accepted).
    secretStorage: resolveSecretStorageMode(config),
    // Env-based vault auto-unlock is opt-in (see the Config docs): the variable
    // is visible to anything running as this user, so it is not a default.
    vaultAutoUnlock: config?.vaultAutoUnlock === 'env' ? 'env' as const : 'off' as const,
    ...resolveConnectionTimeouts(config),
    idleTimeoutMs: resolveIdleTimeout(config),
    execHostBridge: config?.execHostBridge === 'off' ? 'off' as const : 'auto' as const,
  }

  // Single provider ownership is established BEFORE store/engine/core
  // construction. The fs/subprocess sibling rows bind dynamically and replay
  // their latest state when this provider becomes visible, so Cordis parallel
  // loading cannot race three `provide('hardsshHealth', …)` calls. Optional
  // services are watched dynamically too (parallel activation + HMR safe).
  const health = mountHardsshHealth(ctx)
  watchHardsshOptionalServices(ctx, health)

  // Host-key TOFU: connections are refused until the operator confirms the
  // server fingerprint (see known-hosts.ts). Default-enabled for new installs;
  // the engine falls back to pre-security behavior when no store is passed.
  const knownHosts = new KnownHostsStore()
  // Credential handling per secretStorage:
  // - 'vault': encrypt at rest (AES-256-GCM + scrypt) via SecureHostStore;
  //   for unattended agents running password hosts.
  // - 'none' (default): passwords are NEVER persisted — they are prompted
  //   once (VSCode Remote-SSH style) and held in the engine's in-memory table
  //   for that CONNECTION's lifetime (the pool's retirement drops them).
  const vault = resolved.secretStorage === 'vault'
    ? new Vault(undefined, { allowEnvUnlock: resolved.vaultAutoUnlock === 'env' })
    : undefined
  const secureHosts = new SecureHostStore(vault, undefined, undefined, resolved.secretStorage)
  // `~/.ssh/config` is a LIVE host source (VS Code Remote-SSH style): the stored
  // entries keep the override layer, and a host that exists only in that file is
  // usable without an import step. The engine reads through this view, so
  // exec/SFTP/terminal/tunnels/cluster all see the same aliases.
  const hosts = withSshConfig(secureHosts)
  const engine = new SshEngine(hosts, {
    connectTimeoutMs: resolved.connectTimeoutMs,
    probeTimeoutMs: resolved.probeTimeoutMs,
    idleTimeoutMs: resolved.idleTimeoutMs,
    sftpOpenTimeoutMs: resolved.sftpOpenTimeoutMs,
  }, {
    knownHosts,
    resolveSecrets: (entry) => secureHosts.resolveAuth(entry),
    redactOutput: vault === undefined ? undefined : (text) => vault.redact(text),
  })
  ctx.effect(() => () => {
    engine.dispose()
    vault?.dispose()
  }, 'dsh-hardssh: engine')

  // Single workspace ledger + seam world pool shared by fs, subprocess, routes,
  // tools, host-delete guards, and the public ctx.workspaceRuntime SDK service.
  const ledger = new WorkspaceLedger(genericLedgerPath(), genericAnchorRoot())
  const worldPool = mountWorkspaceSeam(ctx, new WorkspaceWorldPool(ctx, ledger, engine))
  health.set('workspaceCore', { state: 'degraded', reason: 'workspace runtime is still initializing' })
  const boot = bootstrapGenericWorkspaceCore(worldPool, {
    legacyPath: ledgerPath(),
    genericPath: genericLedgerPath(),
    // The atomically published report is also the permanent cutover marker.
    reportPath: genericMigrationReportPath(),
  })
  void boot.then(() => {
    health.set('workspaceCore', { state: 'ready' })
  }).catch((error: unknown) => {
    health.set('workspaceCore', {
      state: 'failed',
      reason: `workspace runtime failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
    })
    console.error('[dsh-hardssh] workspace runtime failed to initialize — workspace consumers will fail closed (no silent local fallback):', error instanceof Error ? error.message : String(error))
  })
  const workspaces: WorkspaceStoreView = new GenericWorkspaceStore(ledger, boot, anchorRoot())
  ctx.effect(() => mountAmbientWorkspaceHooks(ctx, workspaces), 'dsh-hardssh: ambient workspace context')
  mountWorkspaceRuntime(ctx, {
    ledger,
    worldPool,
    engine,
    sessionCwd: (sessionId) => {
      const sessions = ctx.get('sessions') as { get?: (id: string) => { header?: { cwd?: string } } | undefined } | undefined
      const cwd = sessions?.get?.(sessionId)?.header?.cwd
      return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
    },
  })

  // Host-side MCP-over-SSH bridge endpoint: the CLI reuses this engine's
  // connection pool and session credentials instead of re-prompting.
  const mcpBridge = startMcpBridgeServer({ engine: engine as never }).catch((error: unknown) => {
    console.warn('[dsh-hardssh] MCP bridge server failed to start:', error instanceof Error ? error.message : String(error))
    return undefined
  })
  ctx.effect(() => async () => {
    const server = await mcpBridge
    await server?.close()
  }, 'dsh-hardssh: mcp bridge')

  // SSH-specific integrations retain only the shared host store and engine.
  // Public workspace consumers use ctx.workspaceRuntime; the old workspaceCore
  // service and provider layer have been removed.
  const core: HardsshCore = { hosts: secureHosts, engine }
  ctx.provide('hardsshCore', core)

  // Late-bound hook so SSH host CRUD notifies the Plane 1 exec-host bridge once mounted.
  let notifyExecHostBridge: ((alias: string) => void) | undefined

  // SSH operations capability (host manager, ssh_* tools, /api/dsh-ssh,
  // terminal, settings, prompt) — mounted against the SAME engine/store and
  // kept independent of the workspace `enabled` switch below (its own
  // `dsh-ssh` settings namespace toggles it). The host-delete reference guard
  // reads the same record source as the workspace surfaces.
    mountSshCapability(ctx, {
      store: secureHosts,
      engine,
      knownHosts,
      vault,
      ledger: workspaces,
      health,
      config: { enabled: resolved.enabled, announceToAgent: resolved.announceToAgent },
      onHostChanged: (alias) => { notifyExecHostBridge?.(alias) },
    })

  // Per-host command guard (tool layer). Default is NO interception: only hosts
  // that explicitly carry a `commandPolicy` are gated. Covers ssh_exec /
  // ssh_cluster / bash — every remote-command channel the model can drive.
  // The seam layer (SshSubprocessRuntime) applies the same policy to spawns
  // from any consumer; the tool layer gives the operator the readable reason.
  const guardDispose = ctx.tools.guard((execution) => {
    const args = execution.arguments as Readonly<Record<string, unknown>> | undefined
    const targets = commandGuardTargets(execution.name, args, execution.agent?.session?.header?.cwd, {
      allAliases: () => engine.list().map(host => host.alias),
      aliasForCwd: (cwd) => (cwd === undefined || cwd === '' ? undefined : workspaces.findByAnchorSync(cwd)?.alias),
    })
    if (targets === undefined) return undefined
    for (const { alias, command } of targets) {
      const policy = engine.find(alias)?.commandPolicy
      if (policy === undefined) continue
      const denial = checkCommand(alias, command, policy)
      if (denial !== undefined) return denial
    }
    return undefined
  })
  ctx.effect(() => () => { guardDispose() }, 'dsh-hardssh: command-guard')

  // C-04: secretStorage is a construction-time decision (vault + store above).
  // The dsh-ssh settings namespace exposes the same key for the settings UI,
  // but its resolve() only reads enabled/announceToAgent, so editing it cannot
  // switch storage mode. Report the disagreement instead of pretending it
  // applied: once at mount, then on every committed settings change. The
  // namespace is registered by mountSshCapability above, so the first read
  // already sees the resolved value.
  watchSecretStorageDrift(ctx, resolved.secretStorage)

  if (!resolved.enabled) return

  // Plane 1 bridge to the official ctx.execHosts ecosystem. Purely optional:
  // absent execHosts or an unavailable remote Node keeps sessions on Plane 2.
  const execHostBridge = mountExecHostBridge(ctx, {
    engine,
    hosts,
    workspaces,
    health,
    logger: console,
  }, { execHostBridge: resolved.execHostBridge })
  notifyExecHostBridge = (alias) => {
    execHostBridge.invalidate(alias)
    execHostBridge.sync()
  }
  ctx.effect(() => () => {
    notifyExecHostBridge = undefined
    execHostBridge.dispose()
  }, 'dsh-hardssh: exec-host bridge')

  // Host workspace registration hooks (make the anchor a real sidebar
  // workspace). The registry is optional — headless profiles lack it.
  const registerHostWorkspace = async (anchorPath: string, title: string): Promise<string | undefined> => {
    const registry = hostWorkspaceRegistry(ctx)
    if (registry === undefined) return undefined
    const existing = await resolveHostWorkspace(registry, anchorPath)
    if (existing !== undefined) return existing.id
    // The 0.2.0 registry canonicalizes the path with fs.realpath and refuses a
    // directory that does not exist. The normal create path has already made the
    // managed anchor, but a startup reconcile replays records whose anchor may
    // have been removed since — restore it instead of failing the registration.
    await mkdir(anchorPath, { recursive: true })
    const created = await registry.create(anchorPath, title)
    return created?.id
  }
  const unregisterHostWorkspace = async (anchorPath: string): Promise<void> => {
    const registry = hostWorkspaceRegistry(ctx)
    if (registry === undefined) return
    const existing = await resolveHostWorkspace(registry, anchorPath)
    if (existing === undefined) return
    if (await registry.delete(existing.id)) return
    // `delete` answers false for an unknown id: an already-gone registration is
    // success, and only a registry that kept the record is a real refusal.
    if (await resolveHostWorkspace(registry, anchorPath) === undefined) return
    throw new Error(`host workspace registry refused to delete '${existing.id}'`)
  }

  const routes = makeRoutes({
    // Read-only host surface: the union of the stored hosts and the LIVE
    // `~/.ssh/config`, so the GUI lists (and validates aliases for) config-only
    // hosts too. Writes stay in the SSH routes, which own the JSON store.
    hosts,
    engine,
    workspaces,
    registerHostWorkspace,
    rememberShellWorkspace: (id, shellWorkspaceId) => workspaces.rememberShellWorkspace(id, shellWorkspaceId),
    unregisterHostWorkspace,
  })
  // webServer is optional (headless profiles lack it): dynamic inject keeps
  // this plugin loadable everywhere, mounting routes only when it appears.
  // The inject callback receives a scoped Context with the service available.
  ctx.inject(['webServer'], (scoped) => {
      // Explicit auth: the DSH 0.4.0 webserver defaults unset auth to required.
      const disposers = routes.map(route => scoped.webServer.register({ ...route, auth: 'required' as const }))
    return () => {
      for (const dispose of disposers) dispose()
    }
  })

  // A-04 startup half: a restart does not replay sidebar registration, and a
  // create whose registration failed before compensation existed leaves a
  // binding with no host workspace. Reconcile once, after the record source is
  // wired (the generic store gates on its boot). The helper never rejects; the
  // catch is belt-and-braces so a future change cannot break plugin load.
  //
  // The registry comes from a LATER-activated row (`dsh-web-app` mounts the
  // 0.2.0 `workspace` service), so a direct lookup here is too early on 0.2.0:
  // it answers undefined and the reconciliation silently registers nothing
  // (verified on 0.2.0-rc.2 — the anchors only appeared after an explicit
  // /reconcile). Cordis resolves that declaratively: inject the name this
  // deployment uses and run when it appears, so startup and the retry route end
  // up equivalent. Registration is create-if-missing, so the once-guard is only
  // about not doing the same work twice.
  let startupReconciled = false
  const reconcileStartupOnce = (): void => {
    if (startupReconciled) return
    startupReconciled = true
    void reconcileHostWorkspacesOnStartup({
      workspaces,
      registerHostWorkspace,
      rememberShellWorkspace: (id, shellWorkspaceId) => workspaces.rememberShellWorkspace(id, shellWorkspaceId),
    }).catch((error: unknown) => {
      console.warn('[dsh-hardssh] host-workspace startup reconciliation failed:', error instanceof Error ? error.message : String(error))
    })
  }
  // Both names are injected on purpose: neither deployment provides both, so
  // exactly one callback fires (the other stays a pending injection, the same
  // stance as the optional webServer above — headless profiles lack it too).
  ctx.inject(['workspace'], () => { reconcileStartupOnce() })
  ctx.inject(['workspaceRegistry'], () => { reconcileStartupOnce() })

  // Bound-workspace ops reuse the shared SSH world pool (fs + search).
  const toolOps = capabilityToolOpsResolver(workspaces, worldPool)
  const tools = makeWorkspaceTools({ workspaces, ops: toolOps })
  ctx.effect(() => {
    const disposers = tools.map(tool => ctx.tools.register(tool))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-hardssh: tools')

  // Tool routing for SSH-bound sessions is handled by the fs/subprocess
  // seams, not by tool guards: glob/grep operate through the routed fs
  // (server data remote, declared client roots local — skills readable),
  // and client-native binaries (pwsh.exe etc.) spawn locally via the
  // subprocess switch. See switch-fs.ts / switch-subprocess.ts.

  if (resolved.announceToAgent) {
    // Optional integration (see the inject note above): no system-prompt
    // service means no announcement, never a failed plugin load.
    const systemPrompt = ctx.get('systemPrompt') as { section?: (options: { name: string; order: number; text: (context: unknown) => string }) => unknown } | undefined
    if (typeof systemPrompt?.section === 'function') {
      systemPrompt.section({
        name: 'plugin:dsh-hardssh',
        order: SECTION_ORDER,
        text: (context) => renderWorkspaceGuidance(workspaces, context as never),
      })
    }
  }
}
