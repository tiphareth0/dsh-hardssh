# dsh-hardssh

[![version](https://img.shields.io/badge/version-0.3.0-4D6BFE)](CHANGELOG.md)
[![dsh](https://img.shields.io/badge/dsh-0.4.0--rc.2-7a3ef3)](https://github.com/deepseek-ai/deepseek-harness)
[![license](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)

**中文** · [English](./README.en.md)

DeepSeek Harness (DSH) 的 SSH 工作区与 SSH 运维插件，支持将远端服务器目录挂载为 DSH 工作区，使会话内的文件读写、搜索和命令执行透明路由到远端主机，同时内置 SSH 终端、文件传输、端口转发和集群命令工具。

## 功能概览

- **SSH 工作区**：将任意 `user@host` 目录绑定为工作区。绑定后，`read` / `write` / `edit` / `bash` / `glob` / `grep` 以及所有基于标准 `ctx.fs` / `ctx.subprocess` 的插件都会自动在远端执行，无需修改插件代码。
- **SSH 运维操作台**：右侧栏「SSH」标签页内置 Web 终端（xterm + WebSocket PTY）、SFTP 文件上传/下载、本地端口转发和远端命令执行；操作目标自动跟随当前会话绑定的工作区。
- **主机与认证管理**：支持实时只读解析 `~/.ssh/config`（`Host` / `HostName` / `Port` / `User` / `IdentityFile` / `ProxyJump`，从不回写），认证按 `key → agent → password` 顺序尝试。
- **通用运行时底座与 MCP 桥接**：对外提供 `ctx.workspaceRuntime`（`@tiphareth/dsh-hardssh/runtime`）供第三方插件按需集成，并内置 MCP over SSH 桥接（`@tiphareth/dsh-hardssh/mcp-bridge` / `dsh-hardssh-mcp-bridge`）及可选的官方 `ctx.execHosts` 桥接。

## 运行要求

- **DSH**：`>=0.4.0-rc.2`（Cordis 4.3），支持 Desktop 桌面版与 Web 版。
- **Node.js**：`^22.19.0 || >=24.0.0`。
- **客户端系统**：Windows / Linux / macOS；**远端主机**：支持 SSH/SFTP 的 POSIX 系统。

## 安装

当前稳定版本为 **`0.3.0`**（包名 `@tiphareth/dsh-hardssh`）。

### 方式一：DSH Desktop 桌面版（推荐）

在 DSH 桌面端直接通过内置插件管理页面安装：

1. 点击左侧栏的 **插件**，进入插件管理页。
2. 点击 **添加插件**，打开 **安装第三方插件** 弹窗（支持 npm 包、Git 仓库和本地目录）。
3. 在 **包名或地址** 输入框中填写：
   ```text
   @tiphareth/dsh-hardssh
   ```
   如需锁定版本，可填写 `@tiphareth/dsh-hardssh@0.3.0`。
4. 如需切换镜像源，可展开 **安装源**（支持默认安装源、npm 官方源、中国大陆镜像源或自定义地址）。
5. 点击 **安装** 等待完成，在 **我的** 标签页确认 `@tiphareth/dsh-hardssh` 已启用，并按提示 **重启 DSH** 使插件生效。

### 方式二：命令行安装（DSH Web / CLI）

```sh
dsh plugin --profile web add @tiphareth/dsh-hardssh@0.3.0
```

安装完成后重启 `dsh`。如需从本地源码调试，可用链接安装：

```sh
dsh plugin --profile web add link:</path/to/dsh-hardssh>/packages/dsh-hardssh
```

## 快速开始

1. **配置服务器**
   在左侧栏点击 **SSH 工作区** 打开管理面板：
   - 已写入 `~/.ssh/config` 的主机自动可见，无需导入；
   - 也可点击「新建服务器」手动填写 `alias`、`host`、`port`、`user` 及认证方式（私钥 / ssh-agent / 密码）。
2. **创建 SSH 工作区**
   在新建工作区流程中选择 **SSH 远端目录**（或在「SSH 工作区」面板中选择主机），浏览并确认远端目录即可创建。
3. **在远端开展工作**
   进入该 SSH 工作区的会话后，所有标准文件工具与命令工具自动运行在远端主机；右侧栏可通过「+」或引导页打开 **SSH** 运维标签页（终端 / 传输 / 隧道 / 命令）。

## 常用配置

插件配置位于 DSH 设置页的 `dsh-hardssh` 分组，或在主机配置 `~/.dsh/dsh-ssh.json` 中维护：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `secretStorage` | `none` | 凭据存储策略：`none`（仅内存，连接存活期复用）或 `vault`（AES-256-GCM + scrypt 加密落盘至 `~/.dsh/ssh-secrets/dsh-ssh-vault.json`） |
| `connectTimeoutMs` | `30000` | SSH 握手与连接超时（范围 `5000`–`600000` ms） |
| `probeTimeoutMs` | `20000` | 连通性探测超时（范围 `5000`–`600000` ms） |
| `sftpOpenTimeoutMs` | `30000` | SFTP 子系统打开超时（范围 `5000`–`120000` ms） |
| `idleTimeoutMs` | `0` | 空闲回收时间（`0` 表示不因空闲断开；正值范围 `60000`–`86400000` ms） |
| `execHostBridge` | `auto` | 可选的官方 `ctx.execHosts` 桥接开关（`auto` / `off`） |
| `commandPolicy` | 未启用 | 单主机级命令守卫（可在编辑主机时配置 `deny` / `denyCommands` / `allowCommands` / `hint`） |

## Agent 工具

- **SSH 运维**：`ssh_list`、`ssh_exec`、`ssh_upload`、`ssh_download`、`ssh_tunnel`、`ssh_cluster`
- **远端工作区**：`remote_status`、`remote_ls`、`remote_search`

## 插件适配与文档

- **第三方插件适配指南**：[packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md)
- **安全边界与静态扫描说明**：[SECURITY.md](./SECURITY.md) / [SECURITY-SCAN-FINDINGS.md](./SECURITY-SCAN-FINDINGS.md)
- **兼容性矩阵**：[compat/README.md](./compat/README.md)
- **更新日志**：[CHANGELOG.md](./CHANGELOG.md)

## 本地开发

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm --filter @tiphareth/dsh-hardssh build
```

## 许可证

[BSD-3-Clause](./LICENSE)
