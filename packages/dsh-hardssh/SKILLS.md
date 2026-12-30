# SKILLS — 把任意 DSH 插件适配到 SSH 工作区

> 写给 agent 的执行手册。目标：用**最少的接口替换**，让一个插件在 SSH 工作区及其 session 下正常工作。
> 底座包：`@tiphareth/dsh-hardssh`（本包）。参考实现：`src/client/session-connect-gate.ts`、`src/client/ssh/session-target.ts`、`src/runtime/service.ts`、`src/runtime/world-pool.ts`。
>
> **适用版本：`0.3.0-alpha` 起**。旧的 `ctx.workspaceCore`、`WorkspaceCore`、`WorkspaceConnection`、`WorkspaceRecord`、`WorkspaceProvider`、`WorkspaceProviderRegistry` 以及 `@tiphareth/dsh-hardssh/workspace`、`@tiphareth/dsh-hardssh/base` 均已移除；请使用 `ctx.workspaceRuntime` 和 `@tiphareth/dsh-hardssh/runtime`。

## 0. 先判断属于哪一类（决定要不要改）

| 插件的做法 | 结论 |
|---|---|
| 通过 `ctx.fs` / `ctx.subprocess`（DSH 标准服务）或标准工具（read / write / edit / bash / pwsh…）访问文件与进程 | **0 改动**。seam 已被替换，路由自动生效 |
| 依赖 **glob / grep** 做检索 | **0 改动**（0.2.5 起）。它们走 `dsh-tool-fs-search` 打包的 ripgrep，spawn 会被 subprocess seam 交给绑定的主机：宿主机有 rg 就跑同一条 argv，否则由搜索阶梯代答并投影成 rg 的输出形状。需要正则/显式预算时仍可用 `remote_search`，列目录用 `remote_ls` |
| 直接 `import 'node:fs'` / `node:child_process`，或自建「本地/远端」状态、自建 workspace 句柄 | 需要改接口，按第 1～3 节替换 |

判定命令（在插件源码根执行）：

```sh
rg -n "node:fs|node:child_process|from 'fs'|from 'child_process'|spawn\(|execFile\(" src
rg -n "remote|isRemote|mode\s*[:=].*local" src
```

命中即按对应小节替换。

## 1. 文件 / 进程：改用底座已替换的 seam

**把** 直接的 Node 文件与进程调用 **改为** DSH 标准服务：

| 现在 | 改为 | 导入 |
|---|---|---|
| `node:fs`、`node:fs/promises` | `ctx.fs`（`FileSystem`） | `@deepseek-ai/dsh-fs` |
| `node:child_process`、`spawn`、`exec` | `ctx.subprocess`（`SubprocessRuntime`） | `@deepseek-ai/dsh-subprocess` |

改完后 **不需要**任何 SSH / 远端分支：`dsh-hardssh` 已通过 `cordis.patch.yml` 把这两个 seam 替换为路由门面，按 session 的 cwd 决定本机还是远端。

```ts
// before
import { readFile } from 'node:fs/promises'
const text = await readFile(target, 'utf8')

// after —— ctx.fs 是 DSH FileSystem：先 resolve 得到 FsTarget，再读写
const file = await ctx.fs.resolve(target)      // 远端会话自动解析到远端
const text = await ctx.fs.readText(file)
await ctx.fs.writeText(file, next)

// before
import { execFile } from 'node:child_process'

// after —— ctx.subprocess 是 DSH SubprocessRuntime：spawn 同步返回句柄，done 给结果
const handle = ctx.subprocess.spawn({ argv: ['bash', '-lc', cmd], cwd })
const outcome = await handle.done
```

## 2. 工作区身份：使用 `ctx.workspaceRuntime`，不要自建映射

**把** 插件自己的「路径 → 远端 / 模式」映射与自建 workspace 句柄 **改为** 公共 `WorkspaceRuntimeService`：

| 现在 | 改为 | 位置 |
|---|---|---|
| 自己维护 path→远端映射 | `ctx.workspaceRuntime.matchAnchor(path)` / `resolveTarget({ cwd })` | 公共 service |
| 需要「这个 cwd 属于哪个工作区」的执行目标 | `await ctx.workspaceRuntime.resolveTarget({ cwd })` → `WorkspaceTarget` | `@tiphareth/dsh-hardssh/runtime` |
| 自己的 workspace 句柄类型 | `WorkspaceEntry` / `WorkspaceTarget` / `WorkspaceRuntimeService` | 同上 |
| 自己实现的文件/进程能力契约 | `target.fs` / `target.subprocess` | 同上 |

```ts
export const inject = ['workspaceRuntime']

const entry = ctx.workspaceRuntime.matchAnchor(cwd)   // 同步最长锚点匹配；未命中 = 本地/未绑定
if (entry !== undefined) {
  const target = await ctx.workspaceRuntime.resolveTarget({ cwd })
  const remoteRoot = target.root                      // 远端根
  const fs = target.fs                                // DSH FileSystem
  const subprocess = target.subprocess                // DSH SubprocessRuntime
  const alias = typeof entry.config.alias === 'string' ? entry.config.alias : undefined
}
```

要点：

- `matchAnchor(path)` 是**同步**最长锚点匹配；需要连接、文件系统、进程或状态时用 `resolveTarget()`。已知 `workspaceId` 时可直接传 `{ workspaceId }`，避免重复按路径解析。
- `WorkspaceEntry` 的公共字段是 `id`、`backendKind`、`title`、`anchorPath`、`remoteRoot`、`config`、`createdAt`、`updatedAt`。不再有公开的 `WorkspaceRecord.provider` / `WorkspaceConnection.get()`。
- `WorkspaceTarget` 提供 `kind`（`local` / `remote`）、`backendKind`、`workspaceId`、`platform`、`root`、`anchorPath`、`fs`、`subprocess`、`toTargetPath()` / `toAnchorPath()`、`fsPromises()`、`childProcess()`、`transfer`、`network`、`getState()` / `onStateChange()`；不暴露 `SshEngine`、Vault 或凭据。
- 未命中即本地；锚点目录下未注册的路径必须 fail closed。`target.kind === 'local'` 也可能是本地 fallback，不要把它当成远端。
- `workspaceRuntime` 应在宿主启动完成后调用：当前实现尚未在 `resolveTarget()` 内等待 workspace runtime 初始化完成，插件应等宿主就绪或账本加载完成后再解析。
- backend 身份看 `entry.backendKind` / `target.backendKind`，不要用 alias 当身份。SSH alias 在 `entry.config.alias`，远端根在 `entry.remoteRoot` / `target.root`。
- namespace 编码由接缝层处理：新键是 `wfs://<id>/...`，同时兼容读取旧的 `ssh:<id>:...`；workspace id 必须非空、非 `.`/`..`、不含 `/` 与 NUL。

## 3. 自定义后端（只有要接新后端时才做）

旧的 `WorkspaceProvider` / `WorkspaceProviderRegistry` / `registerProvider` 已删除。需要新后端时实现 `RuntimeBackend` 并注册到公共 service：

```ts
import type { RuntimeBackend } from '@tiphareth/dsh-hardssh/runtime'

const backend: RuntimeBackend = {
  kind: 'docker',
  async validateConfig(config) { /* 校验配置，不访问网络 */ },
  async open(entry, signal) { return target /* 实现完整 WorkspaceTarget */ },
  async close(workspaceId) { /* 释放该工作区资源 */ },
  async dispose() { /* 释放全部资源 */ },
}

const dispose = ctx.workspaceRuntime.registerBackend(backend)
```

- `registerBackend` 只让账本中 `backendKind === backend.kind` 的 `WorkspaceEntry` 走该 backend；当前公共 API 不提供任意后端账本记录的创建入口，记录仍需由宿主/迁移写入。
- 当前 SSH 后端由内部 `WorkspaceWorldPool` 提供（共享 `SshFileSystem` / `SshSubprocessRuntime` 缓存），**不是**通过 `registerBackend` 注册的。
- `RuntimeBackend.open()` 必须返回完整 `WorkspaceTarget`；不要在 target 上暴露 engine、vault 或明文凭据。

## 4. 客户端（浏览器侧）：按 session 取远端身份

**把** 自建的「当前是否远端 / 当前连哪台」状态 **改为** 从公开的 session 列表 + 工作区快照推导：

| 现在 | 改为 |
|---|---|
| 全局的 local/remote 开关 | `ctx.sessions.list.getSnapshot()`：当前 session 取 `byId[id].retainedBy.mainView > 0`（兼容旧 `current`），cwd 取 `byId[id].cwd` |
| 自建的 alias / 远端选择器 | 最长匹配的 workspace anchor → `workspace.alias` / `workspace.remoteRoot` |
| 各自轮询工作区列表 | 共享 `WorkspaceManager` 快照（工作区列表）与 `connection-status-store.ts`（连接状态，3s 轮询） |

参考实现（照抄以下文件即可）：

- `src/client/session-connect-gate.ts` — `SessionGateList` 适配层 + `makeAnchorWorkspaceResolver()`（最长锚点匹配、Windows 大小写折叠）+ 打开会话时探测服务器。
- `src/client/ssh/session-target.ts` — `createSessionSshTargetSource()`：`Session → 固定远端目标` 的可订阅数据源（`useSyncExternalStore` 友好，快照引用稳定）。
- `src/client/session-list-current.ts` — 当前 session 判定（`retainedBy.mainView`，兼容旧 `current`）。
- `src/client/connection-status-store.ts` — 共享连接状态轮询与 `useSyncExternalStore` 订阅。

约定：

- 面板 / Tab 的目标**跟随 session**，不要在面板里放服务器下拉框（切换服务器 = 切换 session）。
- session 未绑定工作区时，渲染明确的不可用状态（例如模糊蒙版），不要静默失败或回退到本机操作。

## 5. 自检清单

1. `rg "node:fs|node:child_process" src` 无生产命中（测试除外）。
2. 不再存在自建的 path→远端映射或 local/remote 全局状态。
3. 所有工作区查询都经 `ctx.workspaceRuntime`；backend 身份判断用 `entry.backendKind` / `target.backendKind`。
4. 在 SSH 工作区 session 中执行插件核心功能 → 落在远端（用 `remote_*` 工具或远端 `pwd` 复核）。
5. 在本地 session 中执行同一功能 → 行为与改造前一致。
6. 单元测试里用假 `WorkspaceRuntimeService`（实现 `matchAnchor()` / `resolveTarget()`）注入即可，无需真实 SSH。

## 6. 不要做

- 不要在插件里直接建 SSH 连接 —— 连接、凭据、TOFU 都由底座的引擎统一管理。
- 不要缓存 `WorkspaceRecord` / `WorkspaceEntry` 当作长期身份 —— 用 `id` + `resolveTarget()` / `matchAnchor()` 重新解析。
- 不要用本机 `realpath` 解析远端路径 —— 交给 `target.fs.resolve()` / `processPath()`。
- 不要假设锚点目录存在或可写 —— 它只是 session cwd 的占位锚点。
- 不要使用已删除的 `ctx.workspaceCore`、`@tiphareth/dsh-hardssh/workspace`、`WorkspaceProvider` 或 `./base`。
