# dsh-hardssh

[![version](https://img.shields.io/badge/version-0.3.0-4D6BFE)](CHANGELOG.md)
[![dsh](https://img.shields.io/badge/dsh-0.4.0--rc.2-7a3ef3)](https://github.com/deepseek-ai/deepseek-harness)
[![license](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)

[中文](./README.md) · **English**

SSH workspaces and SSH operations plugin for DeepSeek Harness (DSH). Bind any remote directory over SSH as a DSH workspace so file I/O, search, and command execution transparently run on the remote host, alongside an integrated SSH terminal, SFTP transfer panel, port forwarding, and cluster execution tools.

## Features

- **SSH Workspaces**: Bind any `user@host` directory as a workspace. Standard tools (`read`, `write`, `edit`, `bash`, `glob`, `grep`) and plugins built on `ctx.fs` / `ctx.subprocess` run remotely without code changes.
- **SSH Operations Panel**: Right-sidebar `SSH` tab with Web terminal (xterm + WebSocket PTY), SFTP upload/download, local port forwarding, and remote command runner, automatically bound to the active session's workspace.
- **Host & Auth Management**: Live read-only parsing of `~/.ssh/config` (`Host`, `HostName`, `Port`, `User`, `IdentityFile`, `ProxyJump`; never modified), with authentication order `key → agent → password`.
- **Workspace Runtime SDK & MCP Bridge**: Public `ctx.workspaceRuntime` service (`@tiphareth/dsh-hardssh/runtime`), MCP-over-SSH bridge (`@tiphareth/dsh-hardssh/mcp-bridge` / `dsh-hardssh-mcp-bridge`), and optional `ctx.execHosts` bridge.

## Requirements

- **DSH**: `>=0.4.0-rc.2` (Cordis 4.3), Desktop and Web.
- **Node.js**: `^22.19.0 || >=24.0.0`.
- **Client**: Windows / Linux / macOS; **Remote host**: POSIX with SSH/SFTP.

## Installation

Current release: **`0.3.0`** (`@tiphareth/dsh-hardssh`).

### Option 1: DSH Desktop (Recommended)

Install directly through the built-in plugin manager UI in DSH Desktop:

1. Open **Plugins** from the left sidebar.
2. Click **Add plugin** to open the **Install a third-party plugin** dialog (supports npm packages, Git repositories, and local directories).
3. Enter the package name:
   ```text
   @tiphareth/dsh-hardssh
   ```
   Or pin a specific version with `@tiphareth/dsh-hardssh@0.3.0`.
4. Optionally expand the registry selector to pick a custom npm registry/mirror.
5. Click **Install**, confirm `@tiphareth/dsh-hardssh` is enabled under **My plugins**, and **restart DSH** when prompted.

### Option 2: CLI (DSH Web / CLI)

```sh
dsh plugin --profile web add @tiphareth/dsh-hardssh@0.3.0
```

Restart `dsh` after installation. For local development from source:

```sh
dsh plugin --profile web add link:</path/to/dsh-hardssh>/packages/dsh-hardssh
```

## Quick Start

1. **Configure a Host**
   Open **SSH Workspaces** from the left sidebar:
   - Entries in `~/.ssh/config` appear automatically (read-only).
   - Or click **New host** to add `alias`, `host`, `port`, `user`, and auth settings.
2. **Create an SSH Workspace**
   Select **SSH remote directory** in the new-workspace flow (or from the SSH Workspaces panel), pick a host, and choose the remote directory.
3. **Work Remotely**
   Open a session in that workspace. Standard file and shell tools route to the remote host automatically. Open the right-sidebar **SSH** tab via `+` or the sidebar guide for terminal, file transfer, tunnels, and commands.

## Configuration

Plugin settings live under `dsh-hardssh` in DSH Settings, and host entries live in `~/.dsh/dsh-ssh.json`:

| Setting | Default | Description |
|---|---|---|
| `secretStorage` | `none` | `none` (in-memory for active connections) or `vault` (AES-256-GCM + scrypt at `~/.dsh/ssh-secrets/dsh-ssh-vault.json`) |
| `connectTimeoutMs` | `30000` | SSH handshake/connection timeout (`5000`–`600000` ms) |
| `probeTimeoutMs` | `20000` | Connectivity probe timeout (`5000`–`600000` ms) |
| `sftpOpenTimeoutMs` | `30000` | SFTP subsystem open timeout (`5000`–`120000` ms) |
| `idleTimeoutMs` | `0` | Idle connection timeout (`0` disables idle eviction; positive range `60000`–`86400000` ms) |
| `execHostBridge` | `auto` | Optional official `ctx.execHosts` bridge (`auto` / `off`) |
| `commandPolicy` | disabled | Optional per-host command guardrail (`deny`, `denyCommands`, `allowCommands`, `hint`) |

## Agent Tools

- **SSH Operations**: `ssh_list`, `ssh_exec`, `ssh_upload`, `ssh_download`, `ssh_tunnel`, `ssh_cluster`
- **Remote Workspace**: `remote_status`, `remote_ls`, `remote_search`

## Documentation

- **Plugin Adaptation Guide**: [packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md)
- **Security Policy & Static-Scan Notes**: [SECURITY.md](./SECURITY.md) / [SECURITY-SCAN-FINDINGS.md](./SECURITY-SCAN-FINDINGS.md)
- **Compatibility Matrix**: [compat/README.md](./compat/README.md)
- **Changelog**: [CHANGELOG.md](./CHANGELOG.md)

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @tiphareth/dsh-hardssh build
```

## License

[BSD-3-Clause](./LICENSE)
