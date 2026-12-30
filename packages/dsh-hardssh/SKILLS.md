# SKILLS — 将 DSH 插件适配到 SSH 工作区

本文档说明如何以最小改动将任意 DSH 插件适配到 `@tiphareth/dsh-hardssh` 提供的 SSH 工作区与会话模型。

- **适用版本**：`0.3.0` 及以上（DSH `>=0.4.0-rc.2` / Cordis 4.3）。
- **破坏性变更**：旧版 `ctx.workspaceCore`、`WorkspaceCore`、`WorkspaceConnection`、`WorkspaceRecord`、`WorkspaceProvider`、`WorkspaceProviderRegistry` 以及 `@tiphareth/dsh-hardssh/workspace`、`@tiphareth/dsh-hardssh/base` 已移除，统一迁移至 `ctx.workspaceRuntime` 与 `@tiphareth/dsh-hardssh/runtime`。
- **参考实现**：`src/runtime/service.ts`、`src/runtime/world-pool.ts`、`src/client/session-connect-gate.ts`、`src/client/ssh/session-target.ts`。

## 0. 判定是否需要改动

| 插件当前实现 | 适配成本 |
|---|---|
| 通过 DSH 标准服务 `ctx.fs` / `ctx.subprocess` 或标准工具（`read` / `write` / `edit` / `bash` / `pwsh`）访问文件与进程 | **无需改动**。路由门面已按会话自动生效 |
| 依赖 `glob` / `grep` 检索工作区 | **无需改动**。`dsh-tool-fs-search` 的 ripgrep 调用会经 subprocess 门面路由到远端（宿主机无 `rg` 时由搜索阶梯代答并保持输出格式）；需显式正则预算或目录列举时可使用 `remote_search` / `remote_ls` |
| 直接调用 `node:fs` / `node:child_process`，自建「本地/远端」状态、workspace 句柄、本地临时文件或本地 HTTP/MCP 端口 | 需要按第 1～4 节替换接口 |

扫描插件源码以定位需替换点：

```sh
rg -n "node:fs|node:child_process|from 'fs'|from 'child_process'|spawn\(|execFile\(" src
rg -n "remote|isRemote|mode\s*[:=].*local" src
```

## 1. 文件与进程：切换至标准服务

将直接的 Node 文件系统与进程调用替换为 DSH 标准服务：

| 现有用法 | 替换为 | 来源 |
|---|---|---|
| `node:fs`、`node:fs/promises` | `ctx.fs`（`FileSystem`） | `@deepseek-ai/dsh-fs` |
| `node:child_process`（`spawn` / `exec` / `execFile`） | `ctx.subprocess`（`SubprocessRuntime`） | `@deepseek-ai/dsh-subprocess` |

替换后无需在插件内编写 SSH 分支；`dsh-hardssh` 通过 `cordis.patch.yml` 将两个服务替换为路由门面，按会话 `cwd` 自动分发到本机或远端。

```ts
// 文件读写：先 resolve 得到 FsTarget，再执行读写
const file = await ctx.fs.resolve(targetPath)
const text = await ctx.fs.readText(file)
await ctx.fs.writeText(file, next)

// 进程执行：spawn 同步返回句柄，等待 done 获取结果
const handle = ctx.subprocess.spawn({ argv: ['bash', '-lc', cmd], cwd })
const outcome = await handle.done
```

## 2. 工作区身份与 Runtime SDK：`ctx.workspaceRuntime`

需要感知工作区身份、将现有 `fs/promises` / `child_process` 代码低成本迁移、暂存远端文件供本地工具消费、或转发远端服务端口时，使用公开服务 `ctx.workspaceRuntime`（`@tiphareth/dsh-hardssh/runtime`）：

| 场景 | 推荐接口 |
|---|---|
| 判断 `cwd` 是否属于某个远端工作区 | `ctx.workspaceRuntime.matchAnchor(cwd)`（同步最长锚点匹配） |
| 解析工作区执行目标 | `await ctx.workspaceRuntime.resolveTarget({ cwd })` 或 `{ workspaceId }` → `WorkspaceTarget` |
| 兼容 `node:fs/promises` 风格调用 | `target.fsPromises()`（10 个常用方法与标准 `errno` 映射） |
| 兼容 `node:child_process` 风格调用 | `target.childProcess()`（`spawn` / `execFile`） |
| 本地工具需读取/回写远端二进制或大文件 | `target.transfer.stageToLocalTemp()`（基于 `StagingManager`，支持哈希暂存与版本校验回写） |
| 访问远端监听的本地服务端口 | `target.network.forwardPort()`（基于引用计数的 `PortForwardManager`） |
| 暴露远端 HTTP MCP 服务给本机 | `exposeRemoteHttpMcp()`（`@tiphareth/dsh-hardssh/runtime`） |
| 桥接远端 stdio MCP 服务 | `@tiphareth/dsh-hardssh/mcp-bridge` 或 CLI `dsh-hardssh-mcp-bridge` |

```ts
export const inject = ['workspaceRuntime']

const entry = ctx.workspaceRuntime.matchAnchor(cwd)
if (entry !== undefined) {
  const target = await ctx.workspaceRuntime.resolveTarget({ workspaceId: entry.id })
  const remoteRoot = target.root
  const fsp = target.fsPromises()
  const cp = target.childProcess()
  const alias = typeof entry.config.alias === 'string' ? entry.config.alias : undefined
}
```

关键约束：

- `matchAnchor(path)` 为同步最长锚点匹配，未命中表示本地或未绑定；需要连接、文件、进程或状态订阅时再调用 `resolveTarget()`。已知 `workspaceId` 时直接传入 `{ workspaceId }`。
- `WorkspaceEntry` 公开字段为 `id`、`backendKind`、`title`、`anchorPath`、`remoteRoot`、`config`、`createdAt`、`updatedAt`。
- `WorkspaceTarget` 暴露 `kind`（`local` / `remote`）、`backendKind`、`workspaceId`、`platform`、`root`、`anchorPath`、`fs`、`subprocess`、`toTargetPath()`、`toAnchorPath()`、`fsPromises()`、`childProcess()`、`transfer`、`network`、`getState()`、`onStateChange()`；不暴露 `SshEngine`、Vault 或明文凭据。
- `target.kind === 'local'` 表示本地目标，不可按远端假设处理；锚点目录下未注册的路径会 fail closed。
- `resolveTarget()` 应在宿主启动并加载完账本后调用。
- 判断后端类型使用 `entry.backendKind` / `target.backendKind`，不要依赖 `alias`；SSH 别名位于 `entry.config.alias`，远端根目录位于 `entry.remoteRoot` / `target.root`。
- 命名空间编码由接缝层统一处理：新格式为 `wfs://<id>/...`，同时兼容读取旧格式 `ssh:<id>:...`；`workspaceId` 必须非空、非 `.`/`..`、且不含 `/` 与 NUL。

## 3. 注册自定义后端（可选）

仅在需要接入非 SSH 远端后端时实现 `RuntimeBackend` 并注册到 `ctx.workspaceRuntime`：

```ts
import type { RuntimeBackend } from '@tiphareth/dsh-hardssh/runtime'

const backend: RuntimeBackend = {
  kind: 'docker',
  async validateConfig(config) { /* 校验配置，不发起网络请求 */ },
  async open(entry, signal) { return target /* 返回完整 WorkspaceTarget */ },
  async close(workspaceId) { /* 释放单工作区资源 */ },
  async dispose() { /* 释放全部资源 */ },
}

const dispose = ctx.workspaceRuntime.registerBackend(backend)
```

- `registerBackend` 使账本中 `backendKind === backend.kind` 的记录路由至该后端；当前公开 API 不提供任意后端账本记录的创建入口。
- 内置 SSH 后端由内部 `WorkspaceWorldPool` 管理，不经由 `registerBackend` 注册。
- `RuntimeBackend.open()` 必须返回完整 `WorkspaceTarget`，且不得暴露底层引擎或凭据。

## 4. 客户端（浏览器侧）：按会话推导远端目标

客户端状态应从公开会话列表与工作区快照推导，不要自建全局 local/remote 开关或服务器下拉框：

| 现有用法 | 替换为 |
|---|---|
| 全局 local/remote 状态 | `ctx.sessions.list.getSnapshot()`：当前会话取 `byId[id].retainedBy.mainView > 0`（兼容旧 `current`），工作目录取 `byId[id].cwd` |
| 自建远端选择器 | 最长匹配 workspace anchor → `workspace.alias` / `workspace.remoteRoot` |
| 独立轮询连接或工作区列表 | 复用 `WorkspaceManager` 快照与 `connection-status-store.ts`（统一 3s 轮询） |

参考模块：

- `src/client/session-connect-gate.ts` — `SessionGateList` 适配层与 `makeAnchorWorkspaceResolver()`（最长锚点匹配、Windows 大小写折叠）。
- `src/client/ssh/session-target.ts` — `createSessionSshTargetSource()`（`Session → 远端目标`，兼容 `useSyncExternalStore`）。
- `src/client/session-list-current.ts` — 当前会话判定（`retainedBy.mainView`，兼容旧 `current`）。
- `src/client/connection-status-store.ts` — 共享连接状态订阅。

约定：

- 面板与标签页的目标随当前会话自动切换。
- 会话未绑定远端工作区时，明确展示不可用状态，不要静默回退到本机操作。

## 5. 验收清单

1. `rg "node:fs|node:child_process" src` 在生产代码中无直接依赖（测试文件除外）。
2. 移除自建的 path→远端映射与全局 local/remote 状态。
3. 所有工作区查询均经由 `ctx.workspaceRuntime`，后端类型判断使用 `backendKind`。
4. 在 SSH 工作区会话中验证核心功能落在远端；在本地会话中验证原有行为不变。
5. 单元测试通过注入模拟的 `WorkspaceRuntimeService`（实现 `matchAnchor()` / `resolveTarget()`）完成，无需依赖真实 SSH 服务。

## 6. 禁止事项

- 不要在插件内自行建立 SSH 连接；连接池、凭据与主机密钥校验由底座统一管理。
- 不要长期缓存 `WorkspaceEntry` 对象作为身份句柄；保存 `workspaceId` 并在需要时通过 `resolveTarget()` / `matchAnchor()` 解析。
- 不要对远端路径调用本机 `realpath`；路径解析交由 `target.fs.resolve()` / `processPath()`。
- 不要假设本机锚点目录真实存在或可写；它仅用作会话 `cwd` 的定位锚点。
- 不要引用已移除的 `ctx.workspaceCore`、`@tiphareth/dsh-hardssh/workspace`、`WorkspaceProvider` 或 `./base`。
