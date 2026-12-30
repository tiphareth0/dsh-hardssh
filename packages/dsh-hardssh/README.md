# @tiphareth/dsh-hardssh

DeepSeek Harness (DSH) SSH 工作区与 SSH 运维插件（版本 `0.3.0`，适配 DSH `>=0.4.0-rc.2` / Cordis 4.3）。

## 主要能力

- **SSH 工作区路由**：通过 `cordis.patch.yml` 提供 `ctx.fs` / `ctx.subprocess` 路由门面，使绑定到 SSH 工作区的会话自动在远端执行文件操作、检索与命令；本地会话保持原生行为。
- **SSH 运维操作台**：右侧栏 `SSH` 标签页提供 Web 终端、SFTP 传输、本地端口转发与远端命令，目标自动跟随当前会话。
- **Agent 工具**：`ssh_list`、`ssh_exec`、`ssh_upload`、`ssh_download`、`ssh_tunnel`、`ssh_cluster`、`remote_status`、`remote_ls`、`remote_search`。
- **公共扩展入口**：
  - `@tiphareth/dsh-hardssh/runtime`：`WorkspaceRuntimeService`、`WorkspaceTarget`、`WorkspaceEntry`、`RuntimeBackend`、`StagingManager`、`PortForwardManager`、`exposeRemoteHttpMcp` 等。
  - `@tiphareth/dsh-hardssh/mcp-bridge`：MCP over SSH 桥接服务与 stdio 传输（附带 `dsh-hardssh-mcp-bridge` CLI）。

## 安装

### DSH Desktop 桌面版（推荐）

在桌面端侧边栏进入 **插件 → 添加插件 → 安装第三方插件**，填入 `@tiphareth/dsh-hardssh`（或 `@tiphareth/dsh-hardssh@0.3.0`），按需选择安装源后点击 **安装**，并在 **我的** 页面确认已启用后重启 DSH。

### DSH CLI / Web 版

```sh
dsh plugin --profile web add @tiphareth/dsh-hardssh@0.3.0
```

## 文档

- 插件适配指南：[SKILLS.md](./SKILLS.md)
- 完整说明与配置：[仓库 README](https://github.com/tiphareth0/dsh-hardssh#readme)
- 安全策略：[SECURITY.md](https://github.com/tiphareth0/dsh-hardssh/blob/master/SECURITY.md)
- 更新日志：[CHANGELOG.md](https://github.com/tiphareth0/dsh-hardssh/blob/master/CHANGELOG.md)

## 许可证

BSD-3-Clause
