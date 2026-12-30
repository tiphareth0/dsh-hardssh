# Security policy and static-scan rationale

This document states what `@tiphareth/dsh-hardssh` is allowed to do, what it deliberately
does **not** do, and why the capability-surface items a static scanner reports on this
repository are expected rather than exploitable.

## 1. What this plugin is

A DSH (DeepSeek Harness) plugin with two halves:

1. **SSH operations** — host management, Web terminal, upload/download, local port
   forwarding, and the `ssh_exec` / `ssh_cluster` agent tools. Running commands on the remote
   hosts **the user configured** is the point of this half.
2. **Workspace routing** — `cordis.patch.yml` disables the deployment's own `fs-sandbox` /
   `subprocess` rows and this package provides routing facades in their place, so a session
   bound to an SSH workspace has its file I/O and commands executed on that host. A local
   session behaves exactly like the stock rows.

Executing commands is therefore **the feature**, not an incident. Everything below is the
constraint set around it.

## 2. Trust boundaries

| Surface | Constraint | Where |
|---|---|---|
| HTTP REST (`/api/dsh-ssh/*`, `/api/dsh-hardssh/*`) | loopback peer **and** loopback `Host` header **and** same-origin (`Origin` / `Sec-Fetch-Site`) — a DNS-rebound page cannot reach it | `src/host-http.ts`, `src/routes.ts`, `src/ssh/routes/common.ts` (`guard()`) |
| WebSocket terminal upgrade | the same loopback + same-origin check before `handleUpgrade` | `src/ssh/routes/terminal-ws.ts` |
| MCP over SSH bridge | binds `127.0.0.1` only; requires a per-session random Bearer token stored in a `0600` descriptor file; enforces per-host `commandPolicy` before spawning remote MCP servers | `src/mcp-bridge/server.ts`, `scripts/mcp-bridge.mjs` |
| Public workspace runtime SDK | third-party plugins receive `WorkspaceTarget` facades only; internal ledger, world pool, `SshEngine`, and Vault credentials stay in `#private` fields and are never exposed | `src/runtime/service.ts`, `src/sdk/index.ts` |
| Optional `exec-host` bridge | disabled via `execHostBridge: 'off'`; verifies daemon SHA-256 and uploads atomically with `0700`/`0600` permissions; never downloads Node binaries onto remote hosts | `src/exec-host-bridge/daemon-loader.ts`, `src/exec-host-bridge/transport.ts` |
| Host configuration | Plugin state is `~/.dsh/dsh-ssh.json`, written `0600` inside a `0700` directory. `~/.ssh/config` is a live **read-only** host source (`Host`/`HostName`/`Port`/`User`/`IdentityFile`/`ProxyJump`) and is never written back | `src/ssh/store.ts`, `src/ssh/ssh-config.ts` |
| Credentials | **not persisted by default** (`secretStorage: none`): session memory only, reused for the lifetime of a pooled connection. Opt-in `vault` mode encrypts at rest with AES-256-GCM + scrypt (N=131072, r=8, p=1; per-entry nonce; min 8-char master password) in `~/.dsh/ssh-secrets/dsh-ssh-vault.json` (`0600` in a `0700` directory). Env auto-unlock is off unless `vaultAutoUnlock: env` is explicitly configured; the current and pre-relocation vault directories are denied to the fs seam even in a bound session | `src/ssh/vault.ts`, `src/fs.ts` (`deniedRoots`) |
| Host identity | trust-on-first-use; a changed host key re-prompts | `src/ssh/…` |
| Workspace-routed remote file operations | every workspace file operation is resolved and confined to that workspace's remote root; a symlink that escapes fails closed. Explicit SSH operations are different (next row) | `src/remote/remote-fs.ts` (`confine`) |
| Explicit SSH operations | `ssh_exec` / `ssh_cluster` / the Web terminal run commands on the user-configured host; `ssh_upload` / `ssh_download` and their REST routes accept explicit absolute remote paths (upload parent dirs are created). These intentionally carry the configured remote account's authority and are **not** confined to a workspace root | `src/ssh/tools.ts`, `src/ssh/routes/sftp.ts`, `src/ssh/sftp/service.ts` |
| Local workspace operations | confined to the local workspace root via DSH's `SandboxedFileSystem` and `LocalSubprocessRuntime`; shell spawns keep the host's local policy | `src/switch/switch-fs.ts`, `src/switch/switch-subprocess.ts` |
| Command policy (optional) | per-host deny/allow for command **names** and regexes, enforced at the tool layer and at the subprocess seam. Documented as a **guardrail, not a sandbox** | `src/ssh/command-policy.ts` |
| Outbound network | only the SSH hosts the user configured — no telemetry, no third-party endpoint anywhere in `src/` | — |

The local OS sandbox does **not** constrain remote execution: a process on the server cannot
be confined by the client's kernel. The plugin states that boundary instead of hiding it.

## 3. What it does not do

- No telemetry, analytics, or update pings. Every `fetch()` in the source targets this
  plugin's own `/api/...` routes; the only outbound sockets are SSH connections to hosts the
  user added.
- Credential-file handling is limited to what SSH authentication needs. `~/.ssh/config` is
  parsed **read-only** on demand for the host fields above and is never written back.
  Private-key files are read only during authentication: an explicit `keyPath` /
  `IdentityFile` is honoured (a missing explicit path is an error, never a silent fallback);
  only a key-auth host with **no** explicit key path probes the OpenSSH default names
  (`~/.ssh/id_ed25519`, `id_ecdsa`, `id_rsa`, `id_dsa`). Password-auth hosts never auto-load
  default private keys. An encrypted default key is skipped when a password or agent is
  available, and otherwise prompts for its passphrase; with a supplied passphrase the key is
  used. Key material lives in memory only for the SSH handshake and is never written,
  copied, or logged by the plugin.
- No credential exfiltration path: with the default storage the password/passphrase never
  reaches disk, and no code path sends it anywhere except the SSH handshake.
- No local privilege escalation and no persistence installation (no cron/systemd/rc files,
  no `authorized_keys` writes, no edits to `~/.ssh/config`). Local destructive writes are
  limited to the plugin's own state files and workspace-owned anchors. Workspace-routed
  remote file ops are confined to the workspace root, but the explicit SSH operations
  (`ssh_exec`, `ssh_upload`, terminal, tunnels) intentionally carry the configured remote
  account's authority and may target remote paths/processes outside the workspace root when
  the user or agent asks.

## 4. Static-scan findings: expected, and why

The per-item list — every site the scanner matches, what it is, and who can reach it — is in
[SECURITY-SCAN-FINDINGS.md](./SECURITY-SCAN-FINDINGS.md). Summary:

| Scanner finding | What the code actually is |
|---|---|
| `Shell command execution` — `src/ssh/capabilities/service.ts`, `src/exec-host-bridge/transport.ts` | **Interface declarations** (`RemoteCapabilityDeps.exec`, `SshEngineLike.exec`). No implementation, no shell, no `child_process`. The rule matches the method name. |
| `Shell command execution` — `src/ssh/engine.ts` | The SSH exec API: run one command on a **user-configured remote host** over the pooled connection, with a server-side budget so a timeout cannot orphan the remote process. Reached by the `ssh_exec` / `ssh_cluster` tools and by the loopback-only `/api/dsh-ssh/exec` route. |
| `Child process module usage` — `src/sdk/child-process-adapter.ts` | **JSDoc comment only** describing the adapter shape. No `node:child_process` import (runtime or type-only) exists anywhere under `src/`; local commands delegate to DSH's `LocalSubprocessRuntime`, and remote commands run over SSH exec channels. |
| `Reference to .ssh credentials` | UI hint strings now describe key paths generically, but `.ssh` references are also a real feature: read-only `~/.ssh/config` parsing and private-key reads during authentication. See section C of [SECURITY-SCAN-FINDINGS.md](./SECURITY-SCAN-FINDINGS.md) for the exact rules. |
| `HTTP request to a raw IP address` — `tests/host-http.test.ts:69/91/95` | Assertions of the **loopback / DNS-rebinding guard itself**: they pin that a non-loopback peer, a foreign `Origin`, and a cross-site fetch are all refused. The literals are loopback addresses inside test fixtures. |

None of these are hardcoded secrets, exfiltration endpoints, destructive operations, or
mining — the categories a submission gate treats as blocking.

## 5. Reporting a vulnerability

Open a GitHub security advisory (preferred) or contact the maintainer privately. Please
include the plugin version, the platform, and a minimal reproduction. There is no bug-bounty
program; fixes ship in the next release and are credited in `CHANGELOG.md` unless you ask
otherwise.

## 6. 中文摘要

本插件的功能本身就是在**用户自行配置的远端主机**上执行命令、读写文件，因此静态扫描器必然会
命中 `exec` 方法名、`child_process` 导入这类能力面条目——它们不是漏洞，也不是密钥或地址泄露：

- `src/ssh/capabilities/service.ts` 与 `src/exec-host-bridge/transport.ts` 中命中的 `exec` 只是**接口声明**，没有实现、没有本地 shell；
- `src/ssh/engine.ts` 的 `exec` 是远端 SSH 命令 API，HTTP 入口限本机回环 + 同源，WebSocket 终端升级同样先过该校验；MCP 桥接服务仅监听 `127.0.0.1` 并要求 `0600` 描述符中的随机 Bearer token，同时执行主机 `commandPolicy`；
- 公开的 `ctx.workspaceRuntime` / `WorkspaceTarget` 不向第三方插件暴露 `SshEngine`、Vault 或凭据；可选的 `exec-host` 桥接仅以 SHA-256 校验并原子上传 daemon（`0700`/`0600`），不自动下载远端 Node；
- `src/` 下没有任何 `node:child_process` 导入（仅 `src/sdk/child-process-adapter.ts` 的注释中提及该模块名）；本地命令委托给 DSH 内置的 `LocalSubprocessRuntime`，远端命令经 SSH 通道执行；
- `.ssh` 相关命中包含真实能力：`~/.ssh/config` 按需只读解析（从不写回）；私钥文件只在认证时读取——显式 `keyPath`/`IdentityFile` 必须存在且不会回退到默认密钥，仅“密钥认证且未显式指定 keyPath”的主机才会探测默认 `~/.ssh/id_*`，密码认证主机不触碰默认私钥；无口令且已有密码或 agent 可用时会跳过加密默认私钥，否则提示输入口令。密钥材料只在内存中用于握手，插件不写入、不复制、不记录日志；
- 测试里的 `127.0.0.1` 是**回环守卫的断言**本身，正是防 DNS rebinding / 跨站请求的回归用例。

凭据默认不落盘；可选的 `vault` 模式以 AES-256-GCM + scrypt 加密存放在 `~/.dsh/ssh-secrets/`
（`0600`/`0700`，当前与旧位置均被 fs seam 拒绝访问），环境变量自动解锁默认关闭，仅在显式配置
`vaultAutoUnlock: env` 时启用。源码中没有任何第三方外联地址，出站连接只有用户配置的 SSH 主机。
工作区路由的文件操作被限制在该工作区远端根内；但 `ssh_exec`/`ssh_upload`/终端等显式 SSH 运维
能力按设计可以操作工作区根之外的远端路径或进程（使用用户配置的远端账户权限），不是工作区沙箱。
命令策略是**护栏而非沙箱**，硬约束应放在服务器侧。
