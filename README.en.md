# dsh-hardssh

[![version](https://img.shields.io/badge/version-0.2.9-4D6BFE)](CHANGELOG.md)
[![dsh](https://img.shields.io/badge/dsh-0.1.5%20~%200.2.1-7a3ef3)](https://github.com/deepseek-ai/deepseek-harness)
[![license](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

**English** · [中文](./README.md)

**SSH workspace + SSH operations plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).** Supports DSH **0.1.5 – 0.2.1**, **including the official Desktop (Electron) app**.

Turn any directory on a server into an **SSH workspace**: once bound, file I/O and
command execution in that session run **transparently on the remote host** — you and
the agent work exactly as if it were local — plus a complete SSH operations panel
(terminal, transfers, tunnels, commands).

## Screenshots

<div align="center">
  <img src="./image/SSH工作区预览.png" alt="SSH workspace preview" width="720px"/>
  <p><em>Turn a server directory into a workspace — file I/O and commands route transparently to the remote host</em></p>
  <img src="./image/SSH工作区管理.png" alt="SSH workspace manager" width="720px"/>
  <p><em>Manage SSH workspaces grouped by server: connection badges, edit/delete servers, add a new server</em></p>
</div>

## Why this plugin

### 1. Remote capability with zero changes to plugins

This is the key difference from other SSH approaches: **the official core is not
modified — only DSH's service seams are replaced.**

`cordis.patch.yml` disables the deployment's built-in `fs-sandbox` / `subprocess`
rows and mounts this plugin's routing facades instead. As a result **any plugin that
works through the standard `ctx.fs` / `ctx.subprocess` interfaces runs on the remote
host inside an SSH-workspace session**, with no SSH code in that plugin and no
awareness of the remote side at all.

> In short: **your existing plugin ecosystem runs on the server out of the box.**

**`glob` / `grep` are part of that too, through the workspace-search bridge.** The
official `dsh-tool-fs-search` plugin spawns the client's bundled ripgrep at an absolute
local path, which cannot read the remote workspace. Instead of refusing that spawn (the
pre-0.2.5 behaviour) the subprocess seam now serves it from the bound host: when the
host has ripgrep the **identical argv runs on the server**, and when it does not the
search ladder answers and the result is projected back into ripgrep's own output shape
(a `--files` listing / `rg --json` match records), so the native tool layer formats it
unchanged. Paths are POSIX paths under the workspace root, and a `path` argument outside
that root is refused. `remote_search` remains the tool for regex syntax and explicit
budgets, and for hosts where no regex engine is available. Likewise `pwsh` /
`powershell` / `cmd` are client-native binaries and run on this machine. Remote file
I/O and command execution (`read` / `write` / `edit` / `bash`) go through the replaced
seams and **do** take effect on the server.

### 2. One generic base, adaptable to every plugin

Workspace capability is not welded to SSH. Underneath sits a platform-neutral base:

```
WorkspaceRecord / WorkspaceProvider / WorkspaceConnection / capabilities
              +  WorkspaceRegistry / WorkspaceLedger / WorkspaceRouter / switch facades
```

- **SSH is just one provider** (provider id `ssh`); `local` is another. The same base
  can host `docker` / `wsl` / cloud devboxes / remote containers — with **no changes
  to the plugins, tools or UI above it**.
- **A single runtime**: no second assembly, no dual local/remote ledger, no runtime
  mode switch. Seam routing, workspace CRUD, the `remote_*` tools and the host-delete
  guard all read the same ledger.
- **Capability-based degradation**: a provider implements only what it supports
  (`workspace.fs` / `workspace.process` / `workspace.search`); consumers that cannot
  `get()` a capability degrade gracefully.

### 3. A few interface swaps for the rare plugin — with an agent-ready manual

Most plugins need **zero** changes through the seams. The rare plugin that brings its
own file/process abstraction or its own local/remote state only has to swap a few
touch-points for their generic-base equivalents:

| What the plugin has today | Replace with |
|---|---|
| direct `node:fs` / `node:child_process` | `ctx.fs` (DSH FileSystem) / `ctx.subprocess` (SubprocessRuntime) |
| its own path→remote map or "remote mode" flag | `ctx.workspaceCore.findByAnchor()` / `openByAnchor()` |
| its own workspace handle type | `WorkspaceCore` / `WorkspaceConnection` / `WorkspaceRecord` (`@tiphareth/dsh-hardssh/workspace`) |
| its own file/process capability contract | `connection.get('workspace.fs' \| 'workspace.process' \| 'workspace.search')` |
| its own client-side local/remote global switch | `ctx.sessions.list` (`current` + `byId[id].cwd`) + longest-anchor match over the workspace snapshot |

**Point an agent at [packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md) and it
can do the adaptation itself** — that file is an execution manual for agents: detection
commands, the interface mapping table, copy-ready snippets and a self-check list.

### 4. The session *is* the server: the console cannot hit the wrong machine

The right-sidebar SSH console takes its target **from the current session's SSH
workspace**; there is no host dropdown:

- whichever SSH session you switch to is the server its terminal / transfers /
  tunnels / commands talk to;
- for a local-workspace session the console renders a blurred, disabled mask that
  explains why — instead of silently operating on the local machine;
- startup/refresh connects **only the current session's** server; historical
  sessions are never swept;
- a failed connection raises an explicit error dialog (cancelling a
  password/fingerprint prompt yourself is not a failure).

### 5. VSCode Remote-SSH style secure defaults

- Passwords / passphrases are **never persisted** by default (`secretStorage: none`):
  entered once and reused **for the rest of this process** (memory only). Idle
  connections are no longer recycled, and a transport that dies from sleep or a
  network blip reconnects silently with the same secret; only a process exit, a
  rejected credential (auth failure) or a host-config edit asks again;
- opt-in `vault` mode (AES-256-GCM + scrypt) for unattended agents, stored at
  `~/.dsh/ssh-secrets/dsh-ssh-vault.json`. That directory **is inside `~/.dsh`**
  (which the fs seam declares a local root), so the protection is an explicit
  DENY — `deniedRoots` refuses it on `resolve` / `lstat` and on every target-based
  read/write path, and the pre-relocation path is denied too — not its location.
  Plainly: a command running as the same user on this machine (e.g. the
  client-side `pwsh`) can still read the file; what keeps the credential safe is
  that it is encrypted and that auto-unlock from `DSH_CREDENTIAL_PASSWORD` is
  **off by default** (`vaultAutoUnlock: env` opts in), so a stolen file is an
  offline scrypt target rather than a usable credential;
- host-key TOFU: fingerprint confirm on first connect, immediate warning on change;
- clicking **Connect** shows a **connecting indicator** on the workspace badge; a wrong
  password / rejected auth / dropped connection **immediately re-opens the password
  dialog with the concrete SSH reason** (not a generic failure);
- strict remote path confinement: the provider owns root confinement, `..` is
  rejected in relative paths, symlink escapes fail closed;
- **optional per-host command guard**: configure a set of "forbidden commands" for one
  host and the agent's attempt is refused with your own message (e.g. "this is a login
  node — submit with srun/sbatch"). **Nothing is intercepted by default**; see
  [Command guard](#command-guard-optional) below.

## Features

- **SSH workspaces** — any `user@host` directory can become a workspace; the bound
  session routes remotely. Sidebar rows carry the server badge (connected /
  disconnected, hover shows the remote directory).
- **SSH operations, bound to the session** — web terminal (xterm + WebSocket PTY),
  SFTP upload/download, local port forwarding (reach internal databases/services),
  remote commands on the current server.
- **Host management** — the left-sidebar "SSH workspaces" panel lists every host and
  workspace grouped per server with connected / disconnected badges, plus CRUD. The
  user's `~/.ssh/config` is **read live** (`Host` / `HostName` / `Port` / `User` /
  `IdentityFile` / `ProxyJump`) — no import step, and the plugin never rewrites that
  file (same-alias edits in the plugin store win).
- **Key-first authentication** — the order is fixed at **key → agent → password**: an
  explicit `IdentityFile` first, then `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa` /
  `id_dsa`, then the agent (`SSH_AUTH_SOCK`, plus the Windows OpenSSH named pipe), and
  only afterwards a password prompt — **a usable key means no password prompt**.
- **Agent tools** — `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download` /
  `ssh_tunnel` / `ssh_cluster`, plus the remote workspace tools `remote_status` /
  `remote_ls` / `remote_search`. `glob` / `grep` work remotely too (see the
  workspace-search bridge above); `remote_search` stays the tool for regex syntax,
  explicit budgets, and hosts without a usable regex engine.
- **Command guard (optional, per host)** — give one host a set of forbidden commands
  (regex lines and/or command names that are auto-unwrapped across `bash -c` / `sudo` /
  absolute paths); the agent's `ssh_exec` / `ssh_cluster` / `bash` attempt is refused
  with your own message. Editable right in the host dialog. Off by default.
- **Remote address display** — the "workspace files" panel and the sidebar row's
  **native hover card** show the **real remote path** (the local anchor directory is
  only a routing placeholder and is never exposed; the hover card's text is rewritten
  in place, so no second tooltip is stacked on top).
- **Multi-host** — any number of hosts (`host` / `port` / `user` + key, password, or
  `SSH_AUTH_SOCK` agent); passwords are optional at creation. Cross-host fan-out via
  `ssh_cluster`.
- **No core modification** — shipped as a normal plugin (directory flow, left-sidebar
  global entry row, right-sidebar tab); the official workspace core is untouched.

## Install

Published on npm (currently **`latest = 0.2.8`**; **`0.2.9` is the fix release and becomes latest once published**):

```sh
# one-line install (follows latest)
dsh plugin --profile web add @tiphareth/dsh-hardssh

# pin the version when needed
dsh plugin --profile web add @tiphareth/dsh-hardssh@0.2.9
```

For development / local iteration, install from the source checkout or a local tarball:

```sh
# source link (rebuild lib/ after edits and restart dsh; no re-packing)
dsh plugin --profile web add link:</path/to/dsh-hardssh>/packages/dsh-hardssh

# or pack a tarball first
pnpm --filter @tiphareth/dsh-hardssh pack --pack-destination dist
dsh plugin --profile web add </path/to/dsh-hardssh>/dist/tiphareth-dsh-hardssh-0.2.9.tgz
```

Alternatively add the package to the profile's `dependencies` (`file:...` → tarball) and
to `dsh.profile.bundles`, then restart `dsh`.

### Desktop (Electron) dsh

The official Desktop app **loads this plugin fine** (verified on 0.2.1-rc.5: plugin
activation, the `/api/dsh-ssh/*` and `/api/dsh-hardssh/*` routes, and workspace
registration into the official `ctx.workspace` all work). Its profile has two special
rules, so the install path differs:

1. **An ordinary CLI cannot manage the Desktop's `desktop` profile** — the command is
   rejected outright:
   ```
   error: profile "desktop" is managed exclusively by the Electron application
   ```
   That guard is a hardcoded name check. What *is* allowed to manage it is the **CLI
   carrier shipped with the Desktop app** (it runs with `manageDesktopProfile: true`
   and its own bundled Node/pnpm). Two ways to use it:
   - menu bar → "Manage dsh command" to put it on PATH, then plain
     `dsh plugin --profile desktop …`;
   - or call the app's copy directly:
     `<install dir>\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add link:<repo>/packages/dsh-hardssh`.

2. **Do not "enable" the plugin while the app is running.** The Desktop plugin manager
   enables in-process by hot-reloading the profile, and DSH currently has a known reload
   defect (the superseded generation is never disposed, so a process-global registry
   still holds the previous generation's registration). It fails with
   `session-controller … file-upload: Agent resolver is already registered`, rolls the
   install back, and every later session reports
   `active Service "sessionController" is unavailable`.
   **Do this instead: quit the app completely → install (edit `package.json`
   `dependencies` + `dsh.profile.bundles` and run `pnpm install` inside the profile, or
   use the bundled CLI command above) → start the app.** Applying the bundle patch at
   boot is the working path. Once the name is in `dsh.profile.bundles`, toggling it from
   inside the app takes the "restart required" branch and no longer triggers the defect.

> Known boundary: the Desktop's bundled dsh is the core version baked into the app
> (verified `0.2.1-rc.5`; the app's own release decides). The declared peer range puts
> no upper bound on 0.2.x, so later 0.2.x builds load as well.

npm package page: https://www.npmjs.com/package/@tiphareth/dsh-hardssh

> See "Why this plugin 1" for the seam mechanism: it compresses core-version adaptation
> into a thin layer, but **not to zero** — the plugin still depends statically on public DSH
> contracts, so the supported range is declared explicitly below.

## Compatibility

| Plugin | Verified DSH | Node | Remote hosts |
|---|---|---|---|
| `0.2.7` (current) | **`0.2.1-rc.5` / `0.2.0-rc.2` (verified on the Desktop/Electron app)** + `>=0.1.5-rc.1 <0.1.7 \|\| >=0.1.6-alpha.1` (four 0.1.x matrix lines green: `0.1.5-rc.1`, `0.1.5-rc.2`, `0.1.6-alpha.1`, `0.1.6-alpha.2`) | `^22.19.0 \|\| >=24.0.0` | POSIX (verified with a GNU userland: CentOS/RHEL; BSD/BusyBox hosts without the GNU flags fall back to SFTP — limited but usable) |
| `0.2.5` – `0.2.6-alpha` | `>=0.1.5-rc.1 <0.1.7 \|\| >=0.1.6-alpha.1` (the same four lines) | same | same |

> About the 0.2.x line: the host half (plugin activation, routes, workspace registration into the official `ctx.workspace`) was verified on the **Desktop app running dsh 0.2.1-rc.5 and 0.2.0-rc.2**, and the client session-follow was ported to the 0.2.x session API (`retainedBy.mainView`). The four 0.1.x lines are covered by the `compat/dsh-*.json` sets and the CI matrix; **a 0.2.x compat set is not in the matrix yet** (see the rules in `compat/README.md`).

> The earlier `0.1.5-alpha.1` is **not** supported: `dsh-client-ui-slots@0.1.5-alpha.1` declares no `main` slot, so the workspace panel has nowhere to mount (the matrix fails typecheck). See `compat/README.md`.

- **Core contract**: the runtime exports the plugin actually uses (`FileSystem`/`FsError`/`SubprocessRuntime`/`SandboxedFileSystem`/`defineTool`, …) are listed in `src/runtime/compat-contract.ts` and imported individually by a test; `peerDependencies` no longer use an unbounded `"*"`.
- **Optional integrations** (`settings` / `systemPrompt` / `webServer` / client slots) degrade instead of failing: the plugin loads and only the corresponding surface is missing.
- **Visible state**: `GET /api/dsh-ssh/health` reports `ready/degraded/failed` per surface (SSH tools, workspace runtime, file routing, command routing); the workspace panel shows a banner explaining any non-ready surface.
- **A failing seam cannot take down the host**: if the workspace runtime fails to initialize, the replacement rows still mount the local backend (local I/O and commands keep working), the managed anchor window stays fail-closed, and the `ssh_*` capability survives on its own.
- **Remote path canonicalization needs no GNU tools**: `workspace.fs` path resolution now uses the protocol-level SFTP `realpath` (a missing leaf is resolved through its nearest existing ancestor with the suffix re-appended) instead of running `realpath -mz … | base64 -w0`, so a BSD/macOS or BusyBox host no longer breaks every path resolution just for lacking GNU `realpath -m/-z`.
- **Remote search picks its rung from a probed capability report**: once per connection generation the plugin asks the host what it can actually do (`rg`, `find -printf`/`-mmin`, `grep -Z`/`--exclude-dir`, `mktemp` — never inferred from `uname`). Content search runs `rg` → POSIX `grep` → an **SFTP walk**, filename/glob search runs POSIX `find` → the same SFTP walk. The SFTP rung runs no remote command at all, carries depth/hit/byte budgets, and skips `.git`, `node_modules` and symlinked directories. `remote_search` accepts `syntax="fixed"` (default) or `"regex"`; regex needs ripgrep or GNU grep on the host and fails loudly otherwise.

## Quick start

1. **Add a host** — hosts already in `~/.ssh/config` appear in the list automatically
   (no import); you can also create one in the left-sidebar "SSH workspaces" panel:
   alias/host/port/user. The **password may be left empty** (a usable key or agent
   connects directly; otherwise it is asked on first use).
2. **Add an SSH workspace** — sidebar "Add workspace" → SSH workspace → pick a server
   → browse the remote directory (the first browse connects automatically: confirm the
   host fingerprint if untrusted; no password is asked when a key works) → name it.
3. **Work** — in that workspace session, reading/writing files and running commands
   executes on the remote host; the left panel shows the remote directory and the
   connection badge.
4. **SSH operations** — switch to that SSH-workspace session and open the
   right-sidebar tab strip "+" → SSH (or the guide entry). Terminal, transfers,
   tunnels and commands all act on **the current session's server**.

## Configuration

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `announceToAgent` | boolean | `true` | inject SSH system-prompt guidance & tools into the agent |
| `enabled` | boolean | `true` | **SSH-workspace surface switch, not a plugin master switch.** It gates only what this plugin mounts: the `/api/dsh-hardssh` workspace CRUD routes, the `remote_*` workspace tools and the workspace guidance section. The SSH operations capability (host manager, `ssh_*` tools, `/api/dsh-ssh`, web terminal) is controlled separately by the `enabled` key of the `dsh-ssh` settings namespace; the shared engine/host store, the fs/subprocess routing seams and the connection pool keep running. |
| `secretStorage` | enum | `none` | `none` = no persisted credentials, prompt at connect (VSCode Remote-SSH style); `vault` = encrypted storage (unattended agents). **This plugin config is the only source**: the vault and host store are constructed from it once at plugin load, so changing it requires a plugin reload / `dsh web` restart. |
| `vaultAutoUnlock` | enum | `off` | Whether the vault may auto-unlock from the `DSH_CREDENTIAL_PASSWORD` environment variable at plugin load: `off` (default, master password entered by hand) or `env` (explicit opt-in for unattended setups). That variable is visible to anything running as the same user, hence off by default. Only meaningful with `secretStorage: vault`. |
| `connectTimeoutMs` | number | `30000` | Total budget for the SSH handshake/connect phase in milliseconds. A first connection to a far host (DNS + TCP + KEX + auth + ProxyJump) can easily exceed the old 15s and surface as a spurious "timed out on first connect"; raise it for slow links. Clamped to 5s–10min. |
| `probeTimeoutMs` | number | `20000` | Connectivity-probe (`true`) budget in milliseconds, used by the GUI connection gate and `POST /api/dsh-ssh/test`. On a high-latency host this step decides whether the workspace is usable. Clamped to 5s–10min. |
| `idleTimeoutMs` | number | `0` | Retire a pooled connection after this many idle milliseconds. **`0` = never (default)**: keepalive pings hold the transport, and retiring it discards the in-memory session password — after a period of inactivity the next run then fails with `NeedsPasswordError` (and swallows the message being sent). A positive value is clamped to 1 min–24 h; non-positive or `NaN` means "never". |
| `sftpOpenTimeoutMs` | number | `30000` | Budget for opening one SFTP subsystem channel (ms). A busy lab / NFS-backed host can take longer than the old 15s to spawn `sftp-server`, surfacing as `SFTP subsystem open timed out after 15000ms` and failing the whole run; default 30s, tunable per deployment (clamped 5s–120s). Reads already allow one replay. |

Example (`cordis.patch.yml`):

```yaml
- id: hardssh
  name: dsh-hardssh
  config:
    secretStorage: none   # or vault
```

## Command guard (optional)

**Why**: some hosts must not run heavy work inline — the classic case is a Slurm
cluster's **login node**, where you may only submit jobs. Configure a set of
"forbidden commands" for that host and the agent's attempt is **refused with your own
message**, steering it to the correct submission path.

**Off by default**: a host without a `commandPolicy` behaves exactly as before.

### Where to configure it

Both write the same field into that host's entry in `~/.dsh/dsh-ssh.json`:

1. **GUI** — left sidebar "SSH workspaces" → the host row's ⚙ (edit server) → three
   inputs: "Forbidden commands (one regex per line)", "Forbidden command names (one
   per line, auto-unwrapped)", "Allowed command names (optional)" and "Message shown
   on block (optional)". Saving applies immediately (**the form is the truth**:
   clearing it removes the guard).
2. **Edit the config directly**:

```jsonc
{
  "alias": "login-node",
  "host": "192.0.2.10",
  "user": "alice",
  "auth": { "kind": "password", "secretRef": "…" },
  "commandPolicy": {
    "deny": [
      "(^|[;&|(])\\s*(?:/?[^ /]+/){0,3}(python[0-9.]*|ipython|Rscript|R|make|gcc|g\\+\\+)(\\s|$)"
    ],
    "denyCommands": ["python", "python3", "Rscript", "R", "matlab", "julia", "make", "cmake", "gcc", "g++"],
    "allowCommands": [],
    "hint": "This is a Slurm login node; submit work with srun/sbatch instead."
  }
}
```

### Which rule kind to use

| Field | How it matches | Typical forms it catches |
|---|---|---|
| `deny` (regex) | the **whole command text** (anchored at command positions) | `python x.py`, `cd /a && python x.py`, `/usr/bin/python3 …` |
| `denyCommands` (names) | **unwrapped** first: leading `FOO=bar` skipped, wrapper words peeled (`sudo` / `env` / `time` / `nohup` / `bash -c "…"`), path prefix stripped to basename | `bash -c 'python x.py'`, `sudo -u me python3 …`, `nohup /usr/bin/python3 x.py` |
| `allowCommands` | exceptions to the names above (allow wins) | a name you do allow to run inline occasionally |

They can be combined. Submission/query commands (`srun -p gpu python train.py`,
`sbatch run.sh`, `squeue`) are **not** caught, because `srun`/`sbatch` are not in the
denied names and the regex is anchored at command positions.

### Where the refusal happens

- **Tool layer**: `ssh_exec` / `ssh_cluster` / `bash` — resolved to the host by alias
  or by the session's bound workspace;
- **Seam layer**: every remote spawn through `ctx.subprocess` (including third-party
  plugins spawning directly) checks `argv[0]` and the joined command line.

The refusal text looks like:

```text
dsh-hardssh: 已阻止在 login-node 上执行该命令（命中该主机的禁止规则 /…/ 或 禁止命令 "python"）。
This is a Slurm login node; submit work with srun/sbatch instead.
```

### Honest boundary

This is a **guardrail, not a sandbox**: `$(…)`, base64, or a script that calls the
compute command later all evade it. Its value is preventing accidents and pointing the
agent at the submission path; hard enforcement belongs on the server (Slurm partition
limits, `pam_slurm_adopt`, a PATH shim). Also, `bash` itself should not go into
`denyCommands`: it is treated as a **wrapper** (which is exactly what makes
`bash -c python` catchable), so listing it would also block every spawn of the `bash`
tool itself.

## Data locations

- Host config: `~/.dsh/dsh-ssh.json` (including each host's `commandPolicy` guard, see above)
- Generic workspace ledger: `~/.dsh/workspaces/index.v1.json`
- Workspace anchors: `~/.dsh/workspaces/anchors`
- Host-key trust: `~/.dsh/ssh-known-hosts.json`
- `vault` mode ciphertext: `~/.dsh/ssh-secrets/dsh-ssh-vault.json` (inside `~/.dsh`,
  but denied to the fs seam on every dispatch path)
- Terminal diagnostic log: `~/.dsh/dsh-hardssh-terminal.log` (per sidebar-terminal spawn:
  `cwd`, argv before/after sanitizing, and whether it routed local or remote; nothing else
  — no environment variables, no credentials)

These files are written with owner-only permissions (0600 / 0700).

## Development

```sh
pnpm install
pnpm --filter @tiphareth/dsh-hardssh typecheck   # type check
pnpm test                                        # test suite (~12s; vault cases moved out)
pnpm test:vault                                  # vault crypto cases only (~21s, scrypt is slow by design)
pnpm --filter @tiphareth/dsh-hardssh build       # build (lib/ artifacts)
```

Pack & deploy: `pnpm --filter @tiphareth/dsh-hardssh pack --pack-destination dist`,
then `pnpm add file:...` into the profile and restart `dsh web`.

## FAQ

**A host I added to `~/.ssh/config` does not show up / my config edit has no effect** —
the plugin now **reads that file live** (`Host` / `HostName` / `Port` / `User` /
`IdentityFile` / `ProxyJump`), no import needed; same-alias edits stored by the plugin
win over the file (the GUI overlay layer; the planned migration reverses this).
`Include` / `Match` / wildcard `Host *` / multi-pattern `Host a b` blocks are not parsed
yet and are reported as skipped.

**Why am I still asked for a password when I have a key? / the first connect reported
`remote exit code null`** — the order is fixed at **key → agent → password**: a missing
explicit `IdentityFile` falls back to `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa`, then
the agent; only when all are rejected and the server allows it is a password asked.
Since `0.2.7` a channel hiccup on the first connect is retried once on a fresh channel,
and the failure is reported as timeout / channel closed early / non-zero exit code
instead of a bare `remote exit code null`.

**On the Desktop app, clicking an SSH-workspace session never asks me to log in** — dsh
0.2.0 removed `current` from the client session list (client sessions became
multi-instance), so older builds of this plugin concluded "no session is open" forever
on 0.2.0: no password prompt, and the right-sidebar console could not resolve its
target either, with no error anywhere. **Fixed in `0.2.7`** (it now reads
`retainedBy.mainView` off the list row, the same rule the official
`dsh-client-ui-session` uses). On `0.2.5` / `0.2.6-alpha`, upgrade to `0.2.7`; as a
stop-gap, use "Add workspace" → SSH → browse the remote directory — that path prompts
for the password itself and hands the credential to the engine.

**The Desktop app reports a failed plugin "enable", then new sessions say
`sessionController is unavailable`** — the Desktop plugin manager enables by
hot-reloading the profile in-process, and dsh currently has a known reload defect (the
superseded generation is never disposed, so a process-global registry keeps the previous
generation's registration). **Do not use the in-app enable switch**: quit the app
completely → install (see "Install → Desktop (Electron) dsh") → start it. The cold-boot
path is the working one; one restart also clears the half-applied state.

**In an SSH-workspace session, does the sidebar terminal open locally or on the server?**
— It follows the session: **in an SSH-workspace session it opens a REMOTE shell** (that
world's `$SHELL`, `/bin/sh` when unreadable, cwd = the remote root), and a local shell in a
local session. The built-in sidebar terminal picks its shell through the `ctx.subprocess`
seam, whose members carry no cwd; on Windows that pick is a client-native executable
(`cmd.exe`), which the "client-native binaries run here" rule then spawned **inside the
workspace's local anchor placeholder** — leaking an internal path and inviting exactly the
"think I'm on the server" mistake this plugin exists to prevent. Since `0.2.7` the program
is replaced with the session world's login shell instead. **Known cost:** the shell picker
still lists only local shells (`resolveExecutable()` has no cwd either), so an explicit
`pwsh.exe` pick in a bound session is mapped to the remote default shell rather than
failing. For full remote operations (transfers, tunnels, a target pinned to the session)
the **SSH console** in the right sidebar remains the richer entry point.

**The local terminal defaults to cmd — how do I get PowerShell 7 or another shell?** —
Two ways: (1) pick one in the terminal panel's shell selector (the built-in candidates are
`zsh/bash/fish/pwsh/powershell/cmd`); (2) make it the default by giving the terminal
controller a config entry in the profile's `cordis.patch.yml`:

```yaml
- id: terminal-controller
  name: "@deepseek-ai/dsh-api-terminal-controller"
  config:
    shell: { path: pwsh, name: pwsh, args: ["-NoLogo"] }
```

`path` may be a **bare name** (resolved through the subprocess provider's PATH) or an
**absolute path**, with two traps:

- **A Microsoft Store install of PowerShell 7 needs the absolute path.** It is not on the
  machine/user PATH, and the App Execution Alias the Store exposes
  (`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`) is a **0-byte reparse point** that the
  provider rejects as "not an executable" — a bare `pwsh` then fails with
  `terminal error: subprocess-local: command "pwsh" was not found on PATH`. The absolute
  path looks like
  `C:\Program Files\WindowsApps\Microsoft.PowerShell_<version>_x64__8wekyb3d8bbwe\pwsh.exe`
  — note the package directory is **version-stamped, so a Store update invalidates it**.
- **An MSI install** (`C:\Program Files\PowerShell\7\pwsh.exe`) adds its directory to the
  machine PATH, so a bare `pwsh` works and survives updates — the recommended long-term
  choice.

> A counter-intuitive detail: the terminal controller **verifies the shell with
> `resolveExecutable()` before handing it to the seam**, and that verification always runs
> locally — so a local shell that cannot be resolved breaks the REMOTE terminal of a bound
> session too, even though that shell is about to be replaced by the host's own.

> **Fixed at the root in `0.2.8`**: the plugin's `resolveExecutable()` replaces a
> `WindowsApps` alias with a real executable, and when resolution throws for a shell name
> (`pwsh` / `powershell` / `cmd`) it falls back to `Program Files\PowerShell\7\pwsh.exe` →
> `System32\WindowsPowerShell\v1.0\powershell.exe` → `ComSpec`. A bare `pwsh` therefore
> works, and the "absolute path required / the package directory carries a version" trap
> only exists on `0.2.7` and earlier. When debugging a terminal, check
> `~/.dsh/dsh-hardssh-terminal.log` (per spawn: `cwd`, argv before/after sanitizing, and
> the chosen world).

**Prompted to enter a password / "credential required"** — passwords are never saved
by default: connect and remote browse ask once, and the secret then stays in memory
**for the rest of this process**. Connections are no longer recycled when idle
(`idleTimeoutMs` defaults to `0`), so a sleep or a network blip reconnects silently
with the same secret; only a process restart, a rejected credential, or a host-config
edit asks again.

**Host key changed / possible MITM** — the server was reinstalled or rotated keys:
opening an SSH-workspace session on that server raises the "key changed" dialog;
press "Reset" and re-trust.

**Added a host but browsing fails** — make sure the host config is correct; the first
browse completes "trust fingerprint + enter password" first.

**Does opening the GUI connect every server?** — No. Startup/refresh connects **only
the current session's** server; historical sessions are never swept.

**A connection fails with no visible feedback** — a "Unable to connect to {alias}"
dialog names the concrete reason (unreachable host, auth failure, host-key problem,
…). Cancelling a password or fingerprint prompt yourself is not a failure.

**The right-sidebar SSH console is greyed out / won't open** — right-sidebar tabs are
per-session: switch to a session first, then open the tab from the strip "+". If the
session uses a **local** workspace the console stays blurred and disabled — it is only
available for SSH-workspace sessions.

**Why can't I pick a server in the console?** — By design: the console follows the
current session's server so a panel action can never hit the wrong host. Switch
sessions to change server.

**Where is my password stored?** — nowhere by default (session memory only, reused
for the lifetime of the pooled connection); with `secretStorage: vault` it is
encrypted in `~/.dsh/ssh-secrets/dsh-ssh-vault.json`. The fs seam refuses that
directory (and the pre-relocation path) wherever it is addressed, but a local command
running as the same user can still read the file — the real protection is the
encryption plus auto-unlock being off unless `vaultAutoUnlock: env` is set.

**How do I stop the agent from running compute commands on one server (e.g. a login node)?**
— give that host a `commandPolicy`: click the host row's ⚙ (edit server) in the GUI and
fill in the forbidden command names plus your message; or edit `~/.dsh/dsh-ssh.json`
directly. Nothing is intercepted by default. See
[Command guard](#command-guard-optional) — and note it is a guardrail, not a sandbox.

**How do I make another plugin work with SSH workspaces?** — most plugins need zero
changes (they go through the seams). For the rare one that needs interface swaps, point
an agent at [packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md).

## Safety

With host credentials configured, the agent runs commands on those hosts as your user.
Only add machines you trust. By default nothing is written to disk; host keys use
first-trust TOFU. Enable `vault` mode explicitly (and guard the master password) only
when unattended access to password hosts is required.

The full trust boundaries, capability inventory, and a per-finding answer to static scanners
live in [SECURITY.md](./SECURITY.md).

## Acknowledgements

Thanks to **[@Durian](https://github.com/Durian)**, who reproduced and reported the following 0.2.7 defects on a real Desktop setup (DSH 0.2.1-rc.x + a CentOS 6 remote host) with clear root-cause analysis and fix directions:

- `ssh_list` failed for the whole call on hosts with a command policy (`commandPolicy` was missing from the output schema);
- `timeout -k` made remote commands un-runnable on hosts with coreutils < 8.5;
- the Desktop "installed ≠ enabled" first-run experience;
- the terminal failing when the shell resolved to the Windows Store `pwsh.exe` alias.

Those reports became the 0.2.8 fix list.

## License

BSD-3-Clause

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).
