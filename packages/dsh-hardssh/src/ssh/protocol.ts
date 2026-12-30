/**
 * Wire contract between the host half (routes.ts) and the browser half
 * (client/api.ts). Pure types only — imported by both halves, bundled into
 * each, no runtime identity to share.
 */

/** Authentication flavors a host entry may carry. */
export type SshAuthKind = 'key' | 'password'

/** Per-host command guard policy: regex deny rules + operator hint.
 *  Shared with the guard engine (`src/ssh/command-policy.ts`). */
export interface SshCommandPolicy {
  /** One JS regular expression per entry, matched case-insensitively against
   *  a command line. Blank entries and lines starting with `#` are ignored. */
  deny: string[]
  /** Command basenames denied after unwrap (`bash -c python …`/`sudo python …`
   *  are resolved to the effective name first). `#`-lines and blanks ignored. */
  denyCommands?: string[]
  /** Basenames that override a `denyCommands` entry (specific exceptions). */
  allowCommands?: string[]
  /** Operator message appended to every refusal (how to run it properly). */
  hint?: string
}

/** One stored host entry (the ~/.dsh/dsh-ssh.json store shape). */
export interface SshHostEntry {
  /** Stable, user-chosen identifier used by every operation. */
  alias: string
  /** Hostname or IP of the target. */
  host: string
  /** SSH port (default 22). */
  port: number
  /** Login user. */
  user: string
  /** Authentication. */
  auth: {
    kind: SshAuthKind
    /** Absolute path to the private key for 'key' auth. */
    keyPath?: string
    /** Passphrase for an encrypted key. */
    passphrase?: string
    /** Password for 'password' auth. */
    password?: string
    /** Vault ref to the encrypted password/passphrase (v2 secure store). */
    secretRef?: string
  }
  /** Jump chain: local aliases connected through in order (ProxyJump). */
  proxyJump: string[]
  /** Free-form note. */
  description?: string
  /** Deployment environment label (development / production / ...). */
  environment?: string
  /** Free-form tags. */
  tags: string[]
  /** Physical location note. */
  location?: string
  /**
   * Per-host command guard: regex `deny` entries (matched against command
   * lines) plus an operator `hint`. Absent/empty = NO interception (default).
   */
  commandPolicy?: SshCommandPolicy
  /** Remote shell environment initialisation mode (default 'login'). */
  envInitMode?: 'login' | 'interactive-login' | 'none'
  /** Optional shell snippet run before dumping the remote environment. */
  envInitScript?: string
  /** Extra PATH entries prepended to the remote process environment. */
  pathPrepend?: string[]
  createdAt: number
  updatedAt: number
}

/** Public (secret-free) projection of an entry, safe for the browser/agent. */
export interface SshHostSummary {
  alias: string
  host: string
  port: number
  user: string
  auth: SshAuthKind
  /** Whether the key path exists on the host machine (key auth only). */
  keyReady: boolean
  proxyJump: string[]
  description?: string
  environment?: string
  tags: string[]
  location?: string
  /** Per-host command guard policy (see SshHostEntry). */
  commandPolicy?: SshCommandPolicy
  /** Remote shell environment initialisation mode (default 'login'). */
  envInitMode?: 'login' | 'interactive-login' | 'none'
  /** Optional shell snippet run before dumping the remote environment. */
  envInitScript?: string
  /** Extra PATH entries prepended to the remote process environment. */
  pathPrepend?: string[]
  createdAt: number
  updatedAt: number
}

/** Result of one non-interactive command execution. */
export interface ExecResult {
  success: boolean
  /** Remote exit code, or null when the channel died without one. */
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  /** Wall-clock duration of the round trip in ms. */
  durationMs: number
  /** Connection error message when the command never ran. */
  error?: string
}

/** One server entry in a cluster run. */
export interface ClusterResult {
  alias: string
  ok: boolean
  exitCode?: number | null
  timedOut?: boolean
  stdout?: string
  stderr?: string
  durationMs?: number
  error?: string
  /** Stable machine code for a per-host failure (B-14) — lets callers retry
   *  on an auth/TOFU gate instead of parsing the human message. */
  code?: 'NEEDS_PASSWORD' | 'HOST_KEY_UNKNOWN' | 'HOST_KEY_MISMATCH' | 'ALIAS_NOT_FOUND' | 'ABORTED' | 'TIMEOUT' | 'ERROR'
  /** Which secret the host needs when `code` is NEEDS_PASSWORD. */
  secret?: 'password' | 'passphrase'
  /** Server-key fingerprint for HOST_KEY_UNKNOWN / HOST_KEY_MISMATCH. */
  hostKeyFingerprint?: string
  /** Expected/actual fingerprints for HOST_KEY_MISMATCH. */
  expected?: string
  actual?: string
}

/** SFTP transfer progress frame (upload stream). */
export interface TransferProgress {
  phase: 'connecting' | 'transferring' | 'done' | 'error'
  file: string
  transferred: number
  total: number
  percent: number
  speedBps?: number
  error?: string
}

/** One active local port-forward tunnel. */
export interface TunnelInfo {
  id: string
  alias: string
  localPort: number
  remoteHost: string
  remotePort: number
  state: 'forwarding' | 'connecting' | 'failed'
  error?: string
  startedAt: number
}

/** One directory listing entry (remote file browser). */
export interface RemoteDirEntry {
  name: string
  type: 'dir' | 'file' | 'other'
  size: number
  mtimeMs: number
  mode?: number
}

/** Test-connection outcome. */
export interface TestResult {
  ok: boolean
  latencyMs?: number
  error?: string
  /** Stable machine code for host-key routing (HOST_KEY_UNKNOWN / HOST_KEY_MISMATCH / NEEDS_PASSWORD). */
  code?: string
  /** Which secret a connection needs when code === 'NEEDS_PASSWORD'. */
  secret?: 'password' | 'passphrase'
  /** The pending/expected fingerprint when a host key was refused. */
  hostKeyFingerprint?: string
  /** Mismatch detail (expected vs actual) when the host key changed. */
  hostKeyMismatch?: { expected: string; actual: string }
}

/** Host edit payload (create/update); 'alias' comes from the URL for updates. */
export interface HostPayload {
  alias?: string
  host: string
  port?: number
  user: string
  /**
   * Authentication. Required on create; on update an omitted auth keeps the
   * stored secrets (the browser never receives them back).
   */
  auth?: SshHostEntry['auth']
  proxyJump?: string[]
  description?: string
  environment?: string
  tags?: string[]
  location?: string
  /** Per-host command guard policy (create/update payload). */
  commandPolicy?: SshCommandPolicy
  /** Remote shell environment initialisation mode (default 'login'). */
  envInitMode?: 'login' | 'interactive-login' | 'none'
  /** Optional shell snippet run before dumping the remote environment. */
  envInitScript?: string
  /** Extra PATH entries prepended to the remote process environment. */
  pathPrepend?: string[]
}

/** Import outcome from ~/.ssh/config. */
export interface ImportResult {
  parsed: number
  added: number
  skipped: number
  /** Aliases that failed to map (wildcard patterns, missing HostName, ...). */
  skippedNames: string[]
}

/** JSON error body used by every route. */
export interface ApiErrorBody {
  error: string
  /** Stable machine code (HOST_KEY_UNKNOWN / HOST_KEY_MISMATCH / HOST_IN_USE / ...). */
  code?: string
  /** Which secret a connection needs when code === 'NEEDS_PASSWORD'. */
  secret?: 'password' | 'passphrase'
  /** The fingerprint when a host key was refused. */
  hostKeyFingerprint?: string
  /** Mismatch detail (expected vs actual) when the host key changed. */
  hostKeyMismatch?: { expected: string; actual: string }
  /** Workspace titles referencing a host that cannot be deleted (HOST_IN_USE). */
  workspaces?: Array<{ id: string; title: string }>
}

/** WebSocket terminal protocol frames (host -> client and client -> host). */
export type TerminalServerFrame =
  | { type: 'ready'; alias: string }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number | null; error?: string }

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }

/** Host-side compatibility/degradation state exposed to the client. */
export type HardsshHealthState = 'ready' | 'degraded' | 'failed'
export type HardsshHealthFeature = 'sshTools' | 'workspaceCore' | 'fsRouting' | 'subprocessRouting' | 'execHostBridge'
export interface HardsshFeatureHealth {
  state: HardsshHealthState
  reason?: string
  missing?: string[]
}
export interface HardsshServiceProbe {
  service: string
  available: boolean
  missingMethods: string[]
}
export interface HardsshHealthSnapshot {
  packageVersion: string
  testedDshRange: string
  features: Record<HardsshHealthFeature, HardsshFeatureHealth>
  optionalServices: HardsshServiceProbe[]
  updatedAt: string
}

/** Route paths the client calls (shared literals). */
export const SSH_API_BASE = '/api/dsh-ssh' as const

export const SSH_API = {
  hosts: SSH_API_BASE + '/hosts',
  importSshConfig: SSH_API_BASE + '/hosts/import-ssh-config',
  test: SSH_API_BASE + '/test',
  exec: SSH_API_BASE + '/exec',
  cluster: SSH_API_BASE + '/cluster',
  upload: SSH_API_BASE + '/upload',
  download: SSH_API_BASE + '/download',
  ls: SSH_API_BASE + '/ls',
  tunnel: SSH_API_BASE + '/tunnel',
  terminal: SSH_API_BASE + '/terminal',
  knownHosts: SSH_API_BASE + '/known-hosts',
  vault: SSH_API_BASE + '/vault',
  sessionSecret: SSH_API_BASE + '/session-secret',
  connections: SSH_API_BASE + '/connections',
  health: SSH_API_BASE + '/health',
  refreshEnv: SSH_API_BASE + '/refresh-env',
} as const

/** One known-host record as seen by the browser (no secrets). */
export interface KnownHostView {
  alias: string
  host: string
  port: number
  keyType: string
  fingerprint: string
  status: 'pending' | 'trusted'
  firstSeenAt: number
  confirmedAt: number | null
}

/** Host-key trust actions the browser can perform. */
export type KnownHostAction = 'trust' | 'forget'

/** NDJSON transfer stream line shapes (upload). */
export type TransferStreamLine =
  | { type: 'progress'; progress: TransferProgress }
  /** The final remote rename is about to start; loss after this point means
   *  the target's result is unknown until inspected. */
  | { type: 'commit' }
  | {
    type: 'result'
    ok: boolean
    transferredBytes?: number
    error?: string
    code?: string
    secret?: 'password' | 'passphrase'
    hostKeyFingerprint?: string
  }
