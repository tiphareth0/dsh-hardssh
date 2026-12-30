# 更新日志（Changelog）

> 自 v0.1.2 起开始记录；更早的迭代版本见 Git 提交历史。

## v0.3.0-alpha — 2026-12-31（2026-12-30 初版）

### 兼容性

- **升级到 DSH 0.4.0-rc.2 / Cordis 4.3**：改用 `Context.root` symbol 获取根 scope（不再访问 `ctx.root`）；补齐 0.4 `FileSystem` 契约（`writeBytes` / `patchText` / `deleteFile` / `moveFile` / `watch` / `processPathFromHostPath`）、显式 route auth、4 个 `directoryFlow` 槽位、`SettingsForms` 兼容探测与 `@deepseek-ai/dsh-fs-patch` 契约。`peerDependencies` 改为 `>=0.4.0-rc.2`；旧 0.1.x/0.2.x 线不再支持。
- 新增 `compat/dsh-0.4.0-rc.2.json` 与 `tests/cordis-root-compat.test.ts`；CI 兼容矩阵只保留 `dsh-0.4.0-rc.2`。

### 通用底座架构（执行手册二：M2–M4）

- **M2 瘦身与 A 类插件 0 修改闭环**：新增共享无 Node 依赖的 `src/shared/path-utils.ts`；新增 `src/runtime/{types,service,world-pool,workspace-ledger,workspace-model,workspace-projection,workspace-migration,call-context,ambient-hooks}.ts`，以 `WorkspaceLedger` 单账本 + 内部 `WorkspaceWorldPool` 承载 SSH world，通过 Cordis 服务 `ctx.workspaceRuntime` 提供统一 `WorkspaceTarget`（fs/subprocess/fsPromises/childProcess/transfer/network/状态订阅），且不向第三方暴露 Vault、凭据或 SshEngine。`SwitchSubprocessRuntime` 支持本地解析命令到远端裸命令还原、远端解析结果、ambient 远端回退、argv/env 锚点翻译（脚本 `-c` 不误改）；`SwitchFileSystem` 支持 ambient 路由与 sandboxPolicy 远端坐标翻译，`SshFileSystem` 强制 read-only/workspace-write 校验、自适应轮询 watch 与短 TTL SFTP 元数据缓存；新增可配置远端环境初始化（`envInitMode`/`envInitScript`/`pathPrepend`、`refreshRemoteEnvironment`）。宿主配置/连接池增加连接状态订阅，非幂等写断连结果不明返回 `REMOTE_DISCONNECTED_OUTCOME_UNKNOWN`。
- **M3 公共 SDK 与 MCP over SSH**：新增 `src/sdk/`（fsPromises 10 方法 + errno 映射、childProcess spawn/execFile、StagingManager 哈希暂存/版本校验回写/LRU 清理、引用计数 PortForwardManager、`exposeRemoteHttpMcp`）与 `src/mcp-bridge/`（stdio Transport、带随机 Bearer token 的环回 WebSocket 桥、descriptor `0600`、`dsh-hardssh-mcp-bridge` CLI）；主插件自动启动并在卸载时关闭桥接服务；新增 `./runtime` 与 `./mcp-bridge` 导出。`WorkspaceTarget.fsPromises()` 通过 hooks 使用原生 `engine.mkdir` / `engine.rm`；直接调用 `createFsPromisesAdapter()` 且不传 hooks 时，仍受 DSH `FileSystem` 无 mkdir/rmdir 原语限制（mkdir marker / 有限递归 rm），已在文档中标注。
- **M4 Plane 1 `ctx.execHosts` 桥接**：新增 `src/exec-host-bridge/`（动态解析 daemon banner/SHA-256、基于 ssh2 的 `ExecHostTransport` open/copy、Node 版本探测、无 Node 返回 `EXEC_HOST_SSH_NODE_NOT_FOUND`、`agent/created` 绑定与失败不阻断回落 Plane 2、冲突检测、健康状态 `execHostBridge`）；插件配置新增 `execHostBridge: 'auto' | 'off'`。官方 exec-host 实验包（`dsh-exec-host` / `dsh-exec-host-policy` / `dsh-fs-exec-host` / `dsh-exec-host-ssh` / `dsh-exec-host-ssh-config` / `dsh-client-ui-exec-host`）已作为精确 `0.4.0-rc.2` `devDependencies` 安装（仅开发测试使用，不随包发布给用户，也不写入 peerDependencies）；新增 `@deepseek-ai/dsh-session-data@0.4.0-rc.2` devDependency 满足官方 session-store peer。新增真实官方 daemon + `ExecHostRegistry` + `ExecHostFiles` 端到端测试，以及真实 `ExecHostPolicyService` 经 `agent/created` 自动绑定与失败回滚测试；官方 daemon 的 Node 要求为 `^24.22.3 || >=26.13.1`，本机开发/测试 Node 已升级至 v26.15.1，真实协议测试不再使用 `nodeRange` 覆盖；另以模拟 v24.19.0 验证了不支持 Node 时正确返回 `EXEC_HOST_SSH_NODE_NOT_FOUND`。
- **结构拆分与客户端统一**：删除 `src/base/**`、`src/providers/local/**`、`src/backend.ts`、旧 `WorkspaceProvider` / `WorkspaceProviderRegistry` / `WorkspaceRouter` / `WorkspaceCore` 及 `./base`、`./workspace` 导出；账本/模型/迁移/投影与 `WorkspaceWorldPool` 收敛到 `src/runtime/`；`connection/manager.ts` 拆为 `types/auth/dial/exec/manager`，`ssh/routes.ts` 拆为 `routes/*`，`sftp/service.ts` 拆为 `channel/ops/cache/facade`，`directory-flow` 抽出复用 `HostFormDialog` 的 `AddHostDialog`。客户端新增 `i18n.ts`（`{name}` 占位符 + `ctx.locale` 响应式重绘）与共享 `connection-status-store.ts`（单一 3s 轮询）；清理未使用 locale key、CSS 类、protocol 类型、`searchNames()` 与 `compareWorkspaceShadow()`。当前完整套件：99 个测试文件 / 875 通过 / 4 跳过。
- **审计修复（2026-12-31）**：`WorkspaceRuntimeServiceImpl` 用 `#private` 隐藏 ledger/worldPool/engine，`sdk/index` 不再导出实现；ambient hook 改挂 `tools/execute`；exec-host `agent/created` 钩子返回可等待 Promise、瞬时探测错误不再污染 host、daemon 原子上传；MCP 桥增加 commandPolicy、pre-ready 缓冲上限、stdin 半关闭；Vault rekey/lock 竞态、staging legacy 迁移、`fsPromises.realpath` ENOENT、StagingManager 相对路径/Windows 保留名、`path-utils` `..` 逃逸、MOTD sentinel、`~/.ssh/config`-only 上传和 `refresh-env` 路由等修复均有回归测试覆盖；`WorkspaceWorldPool` 恢复旧 `ssh:<id>:` namespace 解码并增加路由/失效回归测试。当前 `typecheck` 通过、`test:all` 99 文件 / 875 通过 / 4 跳过、`build` 通过，DSH 0.4 烟雾验证三行插件 `state=2`、21 条路由显式 auth。

### 后端修复与加固

- **安全/边界**：默认私钥仅在密钥认证且未显式 `keyPath` 时探测；显式 `keyPath` 缺失立即报错；密码主机不自动加载默认私钥；PKCS#8 加密私钥识别；主机密钥 `trust()` 校验用户确认的指纹；Path traversal / dangling symlink 下载逃逸 / glob 搜索锚点与多 positional 路径收敛；命令策略正确解包 `sudo`/`timeout`/`bash -lc`；vault 锁定计数、并发代际与最长优先脱敏；账本损坏隔离、临时文件校验后原子恢复、不再被冻结 marker id 否决合法备份。
- **并发/资源/语义**：连接池断连立即移出活跃槽位；SFTP 递归上传逐级建目录、POSIX 路径、读流/读文件租约跟踪与 abort 释放；工作区 namespace 保留 ID 大小写；Windows shell 净化与真实路径保留；SFTP 单坏软链容错、`set -C` 可移植原子创建、`mode=0` 不 chmod；工具取消信号透传；终端早到退出缓冲与 `setWindow(rows, cols, 0, 0)`；上传路由先校验 alias/remotePath、连接失败不再 `engine.rm()` 二次重连、dispose 并行关闭；SSH config `Key=Value`/first-wins/去引号/Windows 默认用户/mtime 缓存；连接管理器多跳/worker 上限/探针超时文案、持久 UTF-8 增量解码、路由初始化单记录隔离、终端诊断默认关闭且 2 MiB 上限。
- **恢复语义**：损坏的通用工作区账本先移动到 `.corrupt-*` 保留，恢复候选先写临时文件并校验后原子发布；`.last-good`/`.backup-*` 有效快照不再被过时的 cutover marker id 列表否决（避免复活已删除工作区），仅 legacy 重导入仍按 marker id 校验。

### 客户端修复

- 连接/目录浏览重试循环 off-by-one：最多 3 次凭据提交，每次提交后必发一次校验；指纹确认使用独立计数，不再消耗密码重试次数。
- 下载保存对话框用户取消（`AbortError`）直接终止，不再走整文件 Blob 降级。
- 目录浏览取消恢复进入浏览前的 `dirPath`；隧道列表刷新按当前 alias 过滤；徽章每 3 秒轮询无变化时不做 DOM/observer 重建，连接状态变化原地更新，MutationObserver 150ms 防抖并保留 `data-hardssh-original-anchor` 追踪。
- 终端标签页改用容器 `ResizeObserver` 防抖 fit，初始化异常时释放 xterm 并进入 `error` 状态；清理乱码注释与过时的 glob/grep 拒绝说明。

### 文档与隐私

- 测试夹具、示例与 changelog 中的真实账号/课题/主机标识替换为中性合成数据（`alice` / `demo-host` / `demo-app`）；隐私扫描零命中。
- README 旧截图引用已移除并标记 `TODO(human)`——旧截图含真实别名/旧版 UI，已从仓库删除；待人工补充脱敏后的 0.4.0 截图。
- `SECURITY.md` 与 `SECURITY-SCAN-FINDINGS.md` 按实际实现修正：`~/.ssh/config` 只读、私钥仅在认证时按规则读取且不写盘/不泄漏、显式 SSH 运维能力不受工作区根限制、Vault 加密与目录拒绝访问的实际行为。

## v0.2.9 — 2026-11-06

### 修复

- **首次连接容易报超时**。旧的握手预算是 15s、连通性探针是 10s；到远端（尤其是跨境/实验室主机）的**首次**连接要经历 DNS + TCP + KEX + 认证（可能还有 ProxyJump 多跳），经常超过预算，表现为「首次连接超时」，而连接池复用后就一切正常。默认值上调为 **握手 30s / 探针 20s**，并新增两个可配置项：

  | 配置 | 默认 | 作用 |
  | --- | --- | --- |
  | `connectTimeoutMs` | `30000` | SSH 握手/连接阶段总预算；同时兜住 SYN 级挂起（ssh2 自带的 `readyTimeout` 只在 TCP 建连后才开始计时） |
  | `probeTimeoutMs` | `20000` | 连通性探针（`true`）预算：GUI 连接闸门与 `POST /api/dsh-ssh/test` |

  两者都钳制在 **5s–10min**：`0` / `NaN` / 负数不会把超时关掉（那会让连接永久挂起），超大值也不会把一台死主机钉住几小时。新增 `tests/connection-timeouts.test.ts` 覆盖默认值、自定义值与钳制行为。
- **一段时间不交互就「断联」，随后报 `NeedsPasswordError` 并吞掉正在发送的消息**。旧的 `idleTimeoutMs` 默认 30 分钟；空闲回收连接时 `onRetire` 会清掉内存里的会话密码，于是下一次操作要求重新输入密码，而当时发出的消息随这次失败一起被丢掉。现在默认 **`idleTimeoutMs: 0`（永不因空闲回收）**：keepalive 每 15s 维持链路，密码在进程存活期内一直有效；同时新增插件配置 `idleTimeoutMs`，设为正值时钳制在 **1min–24h**，非正数 / `NaN` 一律按「永不」处理。新增连接池测试：`0` 时两小时不回收，配置 `60s` 时仍按预期回收。
- **电脑睡眠 / 网络抖动后同样会「断联」，且会话密码被清掉**。连接被意外关闭（peer close、keepalive 超时、睡眠后链路死亡）时，池的 `onRetire` 一律清掉内存里的会话密码，于是醒来后的第一次操作又报 `NeedsPasswordError`。现在池的回收带上**原因**：`invalidate`（显式失效：改配置 / 删主机 / 主动断开）才清密码，`closed`（传输自行死亡）与 `idle`（空闲回收，默认已关闭）保留密码——睡眠或 Wi-Fi 抖动后下一次操作会静默重连并复用该密码。新增连接池测试：`closed` 与 `invalidate` 两种原因分别上报；引擎侧仍保持「认证被拒即清密码」的行为。
- **「明明连着」却报 `cannot resolve …: Not connected`**。睡眠/网络抖动后，池里可能还留着一条**已死但尚未被 keepalive 观察到**的传输；操作拿到它时，ssh2 在提交前就同步抛 `Not connected`（终端走的是另一条连接，所以看起来「还连着」）。`withClient` 现在把这一类错误视为「未提交、可安全重放」：标记该传输失效并在新连接上重试（受 `attempts` 限制），下一次操作因此会透明重连。新增 `isNotConnectedError` 判定与单元测试；`Channel open failure`、认证失败、超时等**不**被误判为重放对象。
- **`SFTP subsystem open timed out after 15000ms` 让整轮运行失败**。这不是"文件不存在"，而是打开 SFTP 子系统通道的预算（旧默认 15s）被耗尽：繁忙的实验室 / NFS/GPFS 主机启动 `sftp-server` 可能超过 15s，读操作本来允许一次重放，两次都超时才把错误抛给调用方。默认预算提升到 **30s** 并新增插件配置 `sftpOpenTimeoutMs`（钳制 5s–120s），慢主机可按需再调大。
- **DSH 原生菜单重命名后，插件记录与侧边栏标题不一致、徽章落空**。侧边栏的 `workspaces.rename` 只改 shell 自己的 workspace store，我们的 SSH 记录仍是旧标题，所有按标题匹配的界面（最明显是 SSH 徽章）就失效。两处一起修：
  - **徽章改按稳定 id 匹配**：DSH 给每个工作区行打了 `data-row-key="workspace:<workspaceId>"`，该 id 不随改名变化；徽章优先按它匹配，标题匹配只作兜底。
  - **原生改名回同步到插件记录**：客户端订阅 shell 的 `workspaces` 服务，按「锚点路径」把 shell 工作区与插件记录 join 起来，标题不一致时调用插件的重命名接口采纳新标题（空标题不采纳，避免把记录改成「未命名」）。
  新增 `tests/client/workspace-title-sync.test.ts`（join 的大小写/斜杠容错、漂移检测、空标题忽略）与徽章测试的「原生改名后仍显示」用例。
- **工作区名称较长时看不到 SSH 徽章**。DSH 0.2.1 的行结构是 `projectRow > [slot, slot, projectText > title, rowActions]`；徽章原先被追加到 `title` 文本 span **内部**，名字一长就被挤出行外、被侧边栏的 `overflow` 裁掉——看起来像「这个工作区没有徽章」。现在徽章作为 `projectText` 的**兄弟节点**插在行内（`flex` 子项），长名称只会让标题截断，徽章保持可见；同时会清理旧版本留在 `title` 内的徽章（否则读到的标题会混入徽章文字，导致匹配失败）。新增 `tests/client/workspace-badge-placement.test.ts`（jsdom）覆盖长名称与旧布局自愈。
- **两个同名工作区时徽章互相串台**（新建的同名工作区把旧工作区的徽章替换掉）。徽章原先按**标题**匹配，而 `byTitle` 是 Map：同名时后者覆盖前者，旧行就显示成新工作区的别名/远端。现在：
  - 徽章**优先按 DSH 工作区 id** 匹配（行上的 `data-row-key="workspace:<id>"`），标题匹配只在标题**唯一**时兜底——同名时宁可不显示，也不显示错的；
  - 工作区创建/启动对账时把 DSH 工作区 id 持久化到记录的 `extensions.shellWorkspaceId`（经 DTO 暴露），所以 id 匹配不依赖客户端能否拿到 shell 的 `workspaces` 服务；
  - 客户端对 `workspaces` 服务改为**惰性解析**（插件可能先于它挂载），服务出现后自动绑定订阅，恢复原生改名的标题回同步。
  新增测试：同名两行各自显示自己的徽章、无 id 映射时同名不显示徽章、`rememberShellWorkspace` 持久化与未知 id 的 no-op。
## v0.2.8 — 2026-11-04

### 致谢

感谢 **[@Durian](https://github.com/Durian)** 在真实桌面版环境（DSH 0.2.1-rc.x + CentOS 6 远端）中逐一复现并汇报了 0.2.7 的这些缺陷，并给出根因与修复方向；本轮修复清单直接来自这些反馈。


### 修复

- **`ssh_list` 在配置了命令守卫的主机上整条调用失败**（0.2.7 回归）。主机记录与 `summarize()` 会带 `commandPolicy`，但 `ssh_list` 的输出 schema 没声明它；DSH 按 `additionalProperties: false` 严格校验，任一台守卫主机就让整个调用被判非法。schema 已补上该字段（嵌套对象同样显式 `additionalProperties: false`，数组带 `items`），并新增一条“schema 覆盖输出值”的回归测试。
- **`timeout -k` 在 coreutils < 8.5 的主机上导致远端命令根本未执行**（CentOS 6 自带 8.4，返回 `[exit code: 125]` + `timeout: invalid option -- 'k'`）。服务端预算包装现在先用零时长 `true` 探测 `-k`，不支持则退回 `timeout -s KILL`（8.4 / busybox / BSD 均支持）；代价是降级分支在截止时硬杀而非先 TERM 再 KILL（客户端本身也会 KILL，语义上已覆盖）。测试补了探测与降级断言。

### 终端

- **终端在 shell 解析阶段就失败（`subprocess-local: … is not an executable file`）**。真正的失败点不是 spawn，而是 DSH 终端控制器**先**用 `resolveExecutable()` 解析所选 shell（`config.shell` / 记住的 `shellPath` 都会走这条路），**之后**才调用 `spawnTerminal()`；Windows Store 版 PowerShell 7 的 App Execution Alias 是重解析点，官方解析器在这一步就抛错，所以此前在 spawn 阶段做的 argv 清洗永远执行不到。
  修复在解析层：`SwitchSubprocessRuntime.resolveExecutable()`（与本地 workspace provider 的同名方法）先委托官方解析器——拿到 `WindowsApps` 别名就换成真实可执行；解析本身抛错且命令是 shell 名（`pwsh` / `powershell` / `cmd`）时，回退到 `Program Files\PowerShell\7\pwsh.exe` → `System32\WindowsPowerShell\v1.0\powershell.exe` → `ComSpec`。非 shell 命令行为不变；`spawnTerminal` 的 argv 清洗与 `terminalEnvironment` 的 `defaultShell` 清洗保留为纵深防御。
  本机用真实 `dsh-subprocess-local` 实测：官方解析器抛 `command "pwsh" was not found on PATH`（应用环境里 PATH 含别名时即报 "is not an executable file"），我们的解析器返回 `C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe`，并用它成功 spawn 了真实 PTY 终端（`tests/ssh/terminal-shell-resolution.test.ts`）。

### 兼容性矩阵（CI）

- **0.1.6-alpha.x 的 typecheck 失败**：`SubprocessHandle` 在该线新增必需成员 `control`（`Duplex | undefined`），`SidebarRightGuideEntry` 新增必需 `id`。两个 SSH 句柄显式声明 `control = undefined`（SSH exec 通道没有独立控制流），引导条目补 `id` 并断言类型（0.1.5 的类型还没有该字段，单一源码需同时编译两代）。
- **兼容集从未真正锁定传递依赖**：pnpm ≥ 10 不再读取 `package.json` 的 `pnpm.overrides`（只认 `pnpm-workspace.yaml` 的 `overrides`），矩阵一直在“声称锁定、实际未锁”的状态下安装。`scripts/compat/apply-set.mjs` 改为写入 workspace 文件的 `overrides`（幂等替换）。
- 四条 0.1.x 线（`0.1.5-rc.1` / `0.1.5-rc.2` / `0.1.6-alpha.1` / `0.1.6-alpha.2`）在本地副本中逐条验证：typecheck 通过、**78 个测试文件 / 736 通过 / 4 跳过**。

### 文档

- 桌面版安装章节补充“**安装 ≠ 启用**”：插件管理器只写 `dependencies`，不写 `dsh.profile.bundles`；关闭对话框且未点「立即启用」时插件不会加载（无入口、无工具）。由于应用内启用的热重载缺陷，仍推荐“退出应用 → 手工写入 bundles → 启动”。
## v0.2.7 — 2026-10-08

### 支持 dsh 0.2.0 与桌面版（Electron）

- **插件不再被 0.2.0 的兼容门禁整个跳过**。`peerDependencies` 里的 `@deepseek-ai/dsh-client-runtime` 在 0.2.0 已被移除（职责转给 `dsh-client-store` / `dsh-client-modules`），是不可满足的 peer；0.2.0 的启动检查因此拒绝加载整个插件：
  `dsh: skipping profile bundle "@tiphareth/dsh-hardssh": Error: Plugin … is incompatible with dsh 0.2.0-rc.2: peerDependencies {"@deepseek-ai/dsh-client-runtime":">=0.1.1-rc.2 <0.1.2"}`。
  该依赖是**类型级**的（浏览器半边 18 处 `@deepseek-ai/*` import 全部是 `import type`，构建后不产生任何运行时依赖），所以直接从 peer 中移除；`dsh.client.inject` 里那条旧 id 保留——0.2.0 的加载器对不存在的注入项是**跳过**，而 0.1.x 仍需要它排序。
- **工作区注册跟随 0.2.0 的服务改名**。官方注册表现在是 `ctx.workspace`（`@deepseek-ai/dsh-workspace`，`super(ctx, 'workspace')`），旧的 `workspaceRegistry` **没有兼容别名**：单名查找会静默 no-op——锚点不会成为真实侧边栏工作区，而且没有任何报错。现在按 `ctx.workspace` 优先、`workspaceRegistry` 回退解析，并兼容官方语义（`resolveByPath` 对未知路径**抛错**、`delete` 对未知 id 返回 `false`），注册前补建托管锚点目录。
- **启动注册的时序修复**。注册表由**后激活**的行提供，在原 `apply()` 里直接查会拿到 `undefined`（实测：冷启动注册 0 个）。改为 `ctx.inject(['workspace'])` / `ctx.inject(['workspaceRegistry'])`，谁存在谁触发（一次性）。在 dsh 0.2.0-rc.2 上实测：启动即把全部 7 个工作区写入官方注册表，失败 0。
- **客户端会话跟随适配 0.2.0**。0.2.0 删除了客户端会话列表状态里的 `current`（客户端会话改为多实例），而 SSH 操作台与连接闸门正是靠它判断「用户打开了哪个会话」——旧代码在 0.2.0 上**永远认为没有会话被打开**：点 SSH 工作区会话不弹登录框、操作台解析不到目标，且全程无报错。现在按官方语义推导：列表行上的 `retainedBy.mainView`（与 `dsh-client-ui-session` 的 `isMain()` 一致），并保留旧 `current` 回退，一份实现同时兼容 0.1.x 与 0.2.0。另加**形状守卫**：若列表形状两者都不是，打印一次明确警告——把这类静默故障变成可见。

### 修复：侧边栏终端在 0.2.0 上不可用

- **`SubprocessRuntime.terminalEnvironment()` 缺失**。0.2.0 把这个方法加进了子进程 seam 的抽象面（现在的抽象成员是 `resolveExecutable` / `terminalEnvironment` / `spawn` / `spawnTerminal`），而 `dsh-api-terminal-controller` 无条件 `await subprocess.terminalEnvironment(signal)` 来挑选默认 shell，再用**同一个 provider** 的 `resolveExecutable` 验证它。我们三个实现者都写在 0.1.x 线上（那时还没有这个成员），于是 0.2.0 上侧边栏终端直接失败：
  `终端错误：subprocess.terminalEnvironment is not a function`。
  现在 4 个成员齐全：`SwitchSubprocessRuntime` 委托本地 runtime（**必须与它本地的 `resolveExecutable` 同属一个世界**，否则控制器选出的 shell 会在本地验证失败）；`SshSubprocessRuntime` 报 `platform: 'posix'` 并从已缓存的远端 `env -0` 探针取 `SHELL`（读取失败或无 alias 时降级为只报平台，控制器退回 `/bin/sh`，真正的连接问题留给随后的 spawn）；本地 provider 的 `RootedLocalSubprocessRuntime`（作为 `workspace.process` capability 对外）同样补齐并转发。
  类型与本地推导放在 `src/subprocess-environment.ts`——不 import `@deepseek-ai/dsh-subprocess` 的类型，因为本插件仍构建在 0.1.x 线上（那时该类型不存在）；运行期是版本容错的：内部本地 runtime 实现了该方法就委托，没有就按官方 local provider 的同款公式在本地合成（Windows → `ComSpec`，POSIX → `$SHELL` 或 passwd 条目，空串视为缺席）。
- **终端按会话路由到远端（而不是开在本地锚点占位目录里）**。修好上面的缺失成员后暴露出的第二个问题：控制器把 `agent.session.header.cwd`（绑定会话 = 本地锚点）作为 cwd 交给 seam，而它挑出的 shell 在 Windows 上是客户端原生二进制（`cmd.exe` / `pwsh.exe`），命中我们 `spawn()` 的「客户端原生二进制在本机运行」规则——结果是一个**本机 shell 开在 anchor 占位目录里**：既把内部占位路径暴露给用户，又正好造成本插件最想避免的「以为在服务器上」的误判。
  现在 `spawnTerminal` 单独路由：世界为远端且 shell 是客户端原生二进制时，把程序换成**该世界自己的登录 shell**（`terminalEnvironment()` 取 `$SHELL`，取不到或读取失败用 `/bin/sh`）并按 POSIX 语义重建参数（`-i`），cwd 翻译成远端根。**`spawn()` 的规则不变**——那里调用方是明确要求某个程序（例如 `pwsh` 工具）；只有"给我一个会话世界的 shell"这个语义走新路径。
  已知代价（如实记录）：DSH 的 **Shell 选择器仍只能列出本机 shell**，因为 `resolveExecutable()` 同样没有 cwd 上下文、无法按会话路由；因此在绑定会话里显式选择的 Windows shell 会被映射成远端默认 shell，而不是报错。

### 修复：0.2.0 的设置服务探测误报

- 0.2.0 把 `ctx.settings` 换成了 **`SettingsForms`**（`configure` / `describe` / `update`，按每个插件自己的 `Config` schema 自动生成设置页），旧的 `installSection(owner, ns, schema, entry, hooks)` 不复存在。我们的「可选服务」探测只认旧方法名，于是在 0.2.0 上把 `settings` 报成 `available: false, missingMethods: ["installSection"]` —— 这是**误报**：配置界面其实照常工作（本插件本来就导出 `Config` schema，0.2.0 会据此自动生成那一页），而健康横幅却宣称该能力消失了。
  现在探测按「代际」匹配：每个可选服务列出多套可接受的方法面，任一套完整即算可用；都缺时报告**最接近**的那一代（已具备成员更多者优先，其次缺失更少），避免把 0.2.0 的服务描述成「缺 `installSection`」。0.1.x 的 `installSection` 路径与行为完全不变。

### 修复：SFTP 通道卡死不再让整个回合失败

- 真机现象：SSH 工作区里的一次运行直接失败
  `本轮运行失败 cannot resolve "/srv/projects/demo-app/.git": Error: remote realpath timed out after 15000ms`。
  只读探测那台 GPFS 主机后确认**文件系统并不慢**：同一个（并不存在的）路径经 shell 查询只需 **~5ms**，`realpath` 与负查询都是毫秒级、无 automount。所以 15s 预算是被**卡住的 SFTP 通道**烧掉的（请求发出去没有响应），属于典型的瞬时故障。
- 而连接池其实**已经**具备自愈的两半：任何非 abort 失败都会 `lease.markBroken()` 退役整条传输（`withClient` 的失败分支），`withSftpTimeout` 还会额外退役共享通道；缺的只是**允许读操作在新连接上重放一次**——SFTP 读路径用的是默认 `connect-only` 策略，于是超时直接抛出，把瞬时故障升级成「整轮失败」。
- 修法（复用既有机制，不引入缓存 / 新配置 / 失败开放）：新增 `readAccess(signal)` = `{ retryPolicy: 'idempotent', attempts: 2 }`，接到五个**纯读**路径上——`canonicalPath`、`realpaths`、`ls`、`stat`、`lstat`。`attempts: 2` 把交互式读限制为一次重放（而不是三个完整预算）。**写入类一律不动**（`upload`/`download`/`write`/`delete`/`rm`/`rename` 保持单次尝试）：重放一个已被服务端观察到的写 / 改名 / 删除可能造成重复操作——这正是 `withClient` 默认 `connect-only` 的理由。
- 测试 +4（`tests/ssh/sftp-read-replay.test.ts`）：五个读路径都请求可重放访问（且恰好一次重放）、写入类保持单次尝试；并端到端证明「首个通道卡死 → 超时 → 在新通道上重放 → `canonicalPath` 成功返回」，以及写入在同样情形下仍然报超时（不被重放）。

### 修复：终端 handle 缺少 0.2.0 新增的 resize / inspectActivity

- 真机现象：打开侧边栏终端即报 `终端错误：this.handle.resize is not a function`。
- 归属：**本插件的问题**（不是 DSH 自带终端组件的问题）。0.2.0 给 `SubprocessTerminalHandle` 加了成员，其中 `resize(cols, rows)` 被控制器在**每次附加终端时**调用（`BrowserTerminal` 里 `await this.handle.resize(cols, rows)`），`inspectActivity()` 也被保留观察器在**每个终端**上调用（`new TerminalRetention(policy, () => this.handle.inspectActivity(), …)`）。官方本地 provider 两个都实现了，而我们的 `SshTerminalHandle` 写在 0.1.x 线上（那时两者都不存在），于是绑定会话的远端终端一附加就抛。
- 修法：`SshTerminalHandle` 补上 `resize`（转发到引擎既有的 `ShellSession.resize` → `stream.setWindow`；已退出时拒绝，与官方本地 provider 一致；通道异常照常抛出而不是吞掉）与 `inspectActivity`。后者**恒报 `unknown` 而不是 `idle`**——裸 SSH PTY 没有任何提示符/作业证据，而 seam 契约明确允许"无法观察时报 unknown"；谎报 `idle` 会让控制器以为命令已结束。`revision` 仍在输入、resize、退出时递增，如实反映该 handle 确实能观察到的事实。
- 测试 +6（`tests/remote/remote-terminal-handle.test.ts`）：resize 转发尺寸、退出后拒绝、通道异常不吞、activity 恒为 unknown 且 revision 随输入/resize/退出递增、inspectForeground 仍为 undefined。

### 新增：密钥优先认证（VS Code Remote-SSH 式）

- **Windows OpenSSH agent**：Windows 的 agent 是命名管道（`\\.\pipe\openssh-ssh-agent`）且**不设置** `SSH_AUTH_SOCK`，此前即使 agent 在运行也一律报「no ssh-agent is available」。现在 `SSH_AUTH_SOCK` 优先，其次在 Windows 上探测该命名管道。
- **默认私钥发现**：配置的 `IdentityFile` 存在时优先用它；否则按 OpenSSH 顺序尝试 `~/.ssh/id_ed25519` → `id_ecdsa` → `id_rsa` → `id_dsa`。因此「config 里写了 key 但文件还没到位」的主机也能用既有默认 key 连上，而不是在握手前直接失败。
- **认证顺序**：ssh2 自己的默认顺序在同时配置密码与密钥时是 **password 先于 publickey/agent**——这正是「明明 key 能用却仍弹密码」的根源。现在通过 `authHandler` 固定为 **key → agent → password**。
- **按需密码**：password 类型的主机不再在连接前无条件抛 `NEEDS_PASSWORD`；只要有 key/agent 可用就先尝试，确实被拒后才弹出密码框（类型化错误交给 GUI）。更正了一处判定：判断「本次尝试是否带了密码」用的是**实际解析出的凭据**（vault/会话），不是存储条目里的 inline 字段——后者可能被空的 vault 解析遮蔽。
- **passphrase 归属**：显式密钥的 passphrase 只应用到它自己的 key；回退到默认 key 时不会被带过去。
- **修复：首次输入密码连接失败、第二次才成功**。`forgetSessionPassword` 原本在「该 alias 有会话凭据 + 认证被拒」时**无条件**清理。密钥优先后，一个在弹窗前就已启动的**只带 key 的**连接尝试被拒时，会把用户刚输入的密码一并清掉；于是弹窗的重试拿到空凭据、再次弹窗，第二次输入才生效。现在只在「本次尝试**实际携带的**凭据与当前存储的完全相同」时才清理（`shouldForgetSessionSecret`），既不误删刚存入的密码，也不会把握手期间被替换的新密码清掉；被拒的密码仍会照旧清除以便重弹。
- 测试 +14：新增 `tests/ssh/connect-auth-order.test.ts`（默认 key 发现/顺序、key→agent→password、回退、passphrase 作用域、vault 覆盖，以及 `shouldForgetSessionSecret` 的竞态回归 4 条），并把 `engine.test.ts` 的 agent/无 key 两个用例更新到新语义（默认 key 优先于 agent）。全量 **75 个测试文件 / 709 通过 / 4 跳过**。

### 新增：实时读取 `~/.ssh/config`（主机来源）

- 新增 `src/ssh/ssh-config.ts`：每次调用**实时**解析 `~/.ssh/config`（`Host` / `HostName` / `Port` / `User` / `IdentityFile` / `ProxyJump`；大小写不敏感、跳过注释与空行）。文件缺失或不可读 = **空来源而不是错误**（只用 `dsh-ssh.json` 的用户不受影响）。
- **不静默丢弃**：`Host *` / `Host web-?` 这类通配、以及没有 `HostName` 的块会被报告为 skipped（`wildcard` / `no-hostname`），而不是悄悄消失；`Host a b` 多模式也按不支持上报，不猜哪个名字才是用户要的。`Include` / `Match` 明确不在本阶段范围。
- `IdentityFile` 在 OpenSSH 里是**累加**语义，而本插件每次连接只带一把 key，因此保留块内**第一个**；`ProxyJump` 逗号分隔展开为跳板链。
- `withSshConfig(base)`：把「存储层 + 实时 config」组合成一个只读主视图——**`dsh-ssh.json` 覆盖层优先**（端口/用户/key/元数据以 GUI 编辑为准），config 只补缺；已接入引擎、工作区核心与**只读**的 GUI 路由，所以只存在于 config 里的别名能被列出、校验并直接用于 exec/SFTP/终端/隧道/集群。**插件从不写用户的 ssh config**。
- 映射规则：块内有 `IdentityFile` → key 认证（`keyPath` 指向该文件，支持 `~`）；没有则 → password 类型但**不带密码**，于是引擎先试 key/agent、被拒后才弹密码框。
- 测试 +14（`tests/ssh/ssh-config.test.ts`）：字段解析/默认值/大小写/首个 IdentityFile/ProxyJump 展开/通配与无 HostName 上报/重复块/缺失文件，以及组合视图的「存储优先、config 补齐、截图映射」。
- 已定方案（下一阶段实施）：主机定义以 config 为唯一来源；GUI 增删改直接编辑 config（删块、非"忽略"）；一次性幂等迁移现有 JSON 主机；孤立元数据/凭据仅在**显式清理**时删除。

### 新增：`~/.ssh/config` 写入层（方案 1 的基础，尚未接线）

主机定义改为以 `~/.ssh/config` 为唯一来源后，GUI 的增删改需要**安全地编辑这个用户文件**。本阶段只落地写入层（`src/ssh/ssh-config-write.ts`）与其测试，**尚未改动任何调用方，因此不会写你的 config**：

- **只改目标字段行**：仅 `Host`/`HostName`/`Port`/`User`/`IdentityFile`/`ProxyJump`；注释、空行、未知指令（`Compression`/`LocalForward`…）、块顺序、换行风格与 BOM 全部原样保留。
- **清空即删行**：`null` 表示移除该行（回落到 OpenSSH 默认），不会写出空值；`undefined` 表示保持不动。
- **同名重复块**：编辑第一份（OpenSSH 生效的那份）并报告其余重复；删除则**删除全部**重复块，并收拢多余空行、保真尾部换行。
- **追加**：新块写在文件末尾、带一个空行分隔，`Port 22` 不写（默认值）。
- **写入安全**：跨进程锁文件（桌面版与 `web` 可同时运行）+ 内容 hash 冲突检测（文件被外部改过 → `SshConfigConflictError`，绝不覆盖）+ 时间戳备份（保留最近 5 份）+ 同目录临时文件 rename 原子替换。
- 测试 +16（`tests/ssh/ssh-config-write.test.ts`）：块范围解析/重复检测/CRLF、精准改字段、新增与删除字段行、重复块编辑与全删、未知别名、BOM 与尾部换行保真、追加位置、备份与冲突拒绝、读写往返。全量 **76 个测试文件 / 725 通过 / 4 跳过**。

**下一阶段（未开始）**：一次性幂等迁移（把 7 台 JSON 主机写入 config，JSON 定义保留作备份）、合并优先级翻转为「config 为准」、GUI 增删改路由（含 diff 预览）与"孤立项手动清理"。

### 修复：新建 SSH 工作区卡片里按钮被挤出可视区

- 现象：新建 SSH 工作区的小卡片中，选到名字很长的服务器时，「浏览 / 创建」等按钮跑到卡片外面（实际是被 `overflow-x: hidden` **裁掉**，点不到）。
- 根因是三层叠加：① 卡片宽度**固定 360px**；② `.field select` 没设宽度，而 `<select>` 的固有宽度等于**最长选项**（`alias (user@host:port)`），把 grid 轨道撑宽；③ `.dialogActions` 没有 `flex-wrap`、按钮也不收缩。长名字只是触发条件。
- 修法：表单控件（`input`/`select`）改为 `width/max-width: 100%; min-width: 0`，**跟随卡片而不是撑宽卡片**；按钮行 `flex-wrap: wrap`，按钮 `flex: 0 0 auto; white-space: nowrap`（挤不下时换行而不是被裁）；卡片宽度按「锚点右侧剩余空间」动态收窄（上限 360、下限 220，窄窗口不再越界）；长主机名/文件名/错误信息用省略号或 `overflow-wrap: anywhere`，浏览态标题里的主机名可省略并带 hover 提示。
- 纯布局改动，无新增单测；全量 **76 个测试文件 / 725 通过 / 4 跳过**，typecheck 与构建通过（产物已含新规则）。

### 修复：SSH 工作区的悬停提示从"两个"变成一个

- 现象：鼠标悬停 SSH 工作区时，先出现 DSH 原生的样式化浮窗（显示**本地 anchor 路径**），随后又出现本插件额外加的提示（远端路径）——同一个需求用了两种实现，而原生那份的内容对用户无意义。
- 修法：**删掉我们自己的 `row.title`**（正是它产生了第二个提示），改为**改写 DSH 原生气泡里的文本**：把 anchor 路径替换成 `remoteRoot（alias）`，保留 DSH 的样式、出现时机与交互。纯函数 `replaceAnchorPaths` 负责替换（大小写不敏感、兼容正斜杠写法），`MutationObserver` 在气泡挂载/重渲染时自愈；同时清掉旧版本可能留在 row/标题上的 `<title>`，升级后无需刷新。
- 测试 +6（`tests/client/workspace-badges.test.ts`）：整段替换、嵌入长文本、大小写/正斜杠、无关文本不动、幂等且标签含 `$` 安全、空 anchor 忽略。全量 **77 个测试文件 / 731 通过 / 4 跳过**。

### 重构：去除重复实现（A 组）

- **客户端三套主机 API → 一套**：`SshHostsApi`（与 `SshApi` 完全重复）和 `WorkspaceApi.listHosts`（第三种列表形状）删除，目录流改用 `SshApi.listHosts/createHost`；服务端一直只有 `/api/dsh-ssh/hosts` 一套端点。
- **两套 `~/.ssh/config` 解析器 → 一套**：导入改为复用实时读取器（`ssh-config.ts`），删除 `parseSshConfigToImport`；`sshConfigPath()` 移入 `ssh-config.ts`（store 再导出）以消除循环依赖。行为收敛：非标准 `Password` 行不再被导入（ssh config 不承载密码），这类块按 skipped 上报。
- **客户端 anchor→远端 映射两份 → 一份**：新增 `client/anchor-display.ts`，悬停卡片（`workspace-badges`）与工作区文件面板地址（`workspace-files-path`）共用 `normalizeDisplayPath` / `remapAnchorToRemote` / `anchorLabels` / `replaceAnchorPaths`。
- **路径归一化收敛**：`switch-fs` 的包含判断移入 `base/anchor-path.ts`（`normalizeComparisonPath` / `isPathUnder`）；`backend.ts` 的 `normalizeRemoteRoot` 不再自带一份归一化，改为委托 `ledger.ts`（只保留 `BackendError` 错误类型映射）；`switch/anchor-path` 复用共享的 `trimTrailingSeparators`。
- **清理无调用代码**：删除客户端 `SshApi.importSshConfig` 与 `hosts.import*` 词典键（UI 已无入口）；服务端 `/hosts/import-ssh-config` 保留，注释标注弃用（方案 1 迁移时移除）。
- 测试：改写 1 条导入用例（断言非标准 `Password` 不入库）；全量 **77 个测试文件 / 731 通过 / 4 跳过**，typecheck 与构建通过。

### 内部清理

- 抽出 `src/utf8.ts`：两份有界输出收集器（引擎 exec 捕获的**头部**截断、远端子进程投影的**尾部**滑动窗口）共用同一份 UTF-8 序列边界算法；顺带修掉尾部窗口在字节预算边界裁剪时会切出半个字符（窗口开头解码成 U+FFFD）的隐患——只在「本次 push 确实丢弃了头部字节」时对齐，避免误伤跨 chunk 的合法字符。
- 抽出 `src/base/anchor-path.ts`：host 与浏览器共用同一份锚点归一化实现，删除客户端副本（此前因为 `base/ledger.ts` 依赖 `node:fs` 而必须保留两份并靠注释维持同步）。

### 测试

新增 61 条：客户端会话推导 8 条（0.1.x 形状 / 0.2.0 形状 / 无会话 / `ids` 顺序 / `ids` 外行 / 忽略其它来源 / 缺 `byId` / 形状守卫正反例）、工作区注册表适配 4 条、UTF-8 边界与尾部窗口 9 条、终端环境探针 12 条（本地推导与空串处理 / abort、委托与回退、门面委托与回退、远端 posix+`SHELL` / 读取失败降级 / 无 alias 不探测）、终端路由 6 条（绑定会话换世界 shell 并翻译 cwd、世界读不到 shell 时退回 `/bin/sh`、世界能跑的 shell 名不替换、本机会话原样、预中止不探测、以及 `spawn()` 保持客户端二进制规则的回归护栏）、设置服务代际匹配 2 条（两代都算可用 / 真正缺失时报最接近的一代）、SFTP 读重放 4 条、终端 handle 新成员 6 条（resize 转发/退出后拒绝/异常不吞/activity 恒 unknown 且 revision 递增/inspectForeground 仍 undefined）。全量 **74 个测试文件 / 691 通过 / 4 跳过**。

## v0.2.6-alpha — 2026-09-17

### 修复：认证被拒后不再卡死，可再次输入密码

场景：首次输错密码 → 引擎把错误密码存入会话凭据表 → 服务器认证被拒 → 重弹带原因的密码框 → 取消。由于连接从未到达 `ready`，连接池里没有记录，错误密码永远不会被清理，**之后每次点击会话都是硬失败**（"All configured authentication methods failed"），再也回不到密码框。

- `connectChain` 的两处 `connectClient` 外包裹 `connectOrForgetRejectedSecret`：当错误是**认证被拒**（ssh2 `all configured authentication methods failed` / `Permission denied`）且该 alias 用的是会话密码时，立即忘掉该会话密码；超时 / 连接拒绝 / 主机密钥等**不会误清**。
- 效果：被拒凭据即刻丢弃，`withClient` 重试时 `resolveEntryAuth` 重新判定，直接提升为 `NEEDS_PASSWORD`——本次调用就能重弹；取消后下一次点击同样回到密码框。
- 测试：`isAuthDenied` 判定单测（含负例）+ 内嵌 ssh2 服务器端到端回归（错密码 → 被拒 → 会话密码被清 → 下次探测 `NEEDS_PASSWORD`）。

### 兼容性：适配 0.1.6 线（0.1.6-alpha.1 / 0.1.6-alpha.2）

- **peer 范围**从 `>=0.1.5-rc.1 <0.1.6` 扩为 **`>=0.1.5-rc.1 <0.1.7 || >=0.1.6-alpha.1`**。加 `|| >=0.1.6-alpha.1` 这臂是因为 semver 的预发布匹配规则：候选预发布版只有在某比较符与其 major.minor.patch 相同且带预发布时才会被匹配，裸的 `>=0.1.5-rc.1 <0.1.7` 会悄悄把 `0.1.6-alpha.x` 排除掉（用 `npx semver` 实测确认包含/排除集合）。
- **矩阵新增三条线**：`0.1.5-rc.2`、`0.1.6-alpha.1`、`0.1.6-alpha.2`，加上基线 `0.1.5-rc.1`。三条新线均用 `scripts/compat/apply-set.mjs` + `pnpm install` 实证 **typecheck / 全量测试 / build 通过，源码零改动**（0.1.6 线没有破坏插件用到的运行时契约与抽象面）。
- `0.1.6-alpha.*` 集内**按包存在性回退**：逐组件核对 npm 后，只有 `@deepseek-ai/dsh-code-runtime` 未发布 0.1.6 线，该集内降到 `0.1.5-rc.2`；其余组件锁定在该线。
- **`0.1.5-alpha.*` 保持不支持**（`dsh-client-ui-slots@0.1.5-alpha.1` 缺 `main` 槽位，需降级 shim 才可救；成本高于收益，仍记录为 verified-incompatible）。
- CI 矩阵四线 × Node 22.19/24 全量跑（typecheck + 默认套件；`test:all` 仍只在基线腿跑一次）。

### 修复：覆盖已存在远端文件的原子写在 OpenSSH ≥ 7.9 上失败

`writeAtomic`（`writeText` / `editText` 的共用发布路径）对已存在文件的覆盖发布走 `engine.rename`
→ `sftp.rename`，发送的是标准 `SSH_FXP_RENAME`。OpenSSH ≥ 7.9 的 sftp-server **拒绝用该包覆盖已存在
的目标**（只有 `posix-rename@openssh.com` 扩展才允许原子覆盖），于是编辑一个已存在的远端文件会在
发布点直接报错——旧版（如 CentOS 7 的 OpenSSH 7.4）会覆盖，掩盖了问题。上传覆盖目标文件同理受影响。

- `SftpService.rename` 现在**优先发送 `posix-rename@openssh.com` 扩展**（ssh2 的 `ext_openssh_rename`，
  即 POSIX `rename(3)`，可原子覆盖），不可用时兜底回标准包；ssh2 在不支持该扩展的服务器上会**同步抛错**，
  因此同步/异步失败都应回退标准包（有单测）；
- `writeAtomic` 的覆盖发布再加**最后一道保险**：标准包与扩展都失败的服务器（个别非 OpenSSH 实现），
  回退到 POSIX `mv -f --`（同目录 `rename(2)`，仍为原子覆盖），与既有的 `chmod` / `ln -T` 壳命令
  工作区一致；
- 测试：新增 `tests/ssh/sftp-rename.test.ts`（扩展优先 / 同步抛错回退 / 异步失败回退 / 双失败报错），
  并给 `FakeEngine` 加了 `refuseOverwriteRename`（模拟 OpenSSH ≥ 7.9 拒绝覆盖）与 `mv -f` 处理器，
  在真实 `SshFileSystem` 上覆盖验证覆盖写成功、内容更新、无暂存残留。

### 跨平台修复：Linux / macOS 客户端的绑定会话

绑定 SSH 工作区后，会话 cwd 就是**本机**的锚点目录。此前两个远端后端判断「这是不是服务器路径」时只看「像不像 POSIX 绝对路径」，而这个判断只在 Windows 上侥幸成立：

- **fs**：`SshFileSystem.resolveRemoteCwd` 直接采用 POSIX 绝对 cwd，于是相对路径被解析成 `<锚点>/app.txt`，撞上根收敛并报 `workspace.ssh-outside-root`；
- **subprocess**：`resolveRemoteCwd` 用 `startsWith('/')` 做同源判断，`cd -- '<锚点>'` 被发到服务器——而该目录在服务器上并不存在。

Windows 客户端的锚点是 `C:\…`，两个判断都不成立、于是回落到远端根，长期掩盖了问题；Linux/macOS 下锚点本身就是绝对 POSIX 路径，**SSH 工作区实际上是坏的**（文件操作全部报 outside-root，命令 cd 到不存在的目录）。修法是把锚点↔远端根的映射放在唯一知道它的那一层：

- 新增 `src/switch/anchor-path.ts`（`translateAnchorPath` 单一实现），fs 与 subprocess 两个门面共用，从此两边的映射不可能各说各话；
- `switch-fs.ts` 在 `resolve` / `lstat` 转发远端后端时改写 `opts.cwd`；本地分支与真正的远端 cwd 原样透传；
- `switch-subprocess.ts` 新增 `remoteCwd`，仅在路由到远端 runtime 时改写 `spec.cwd`；客户端二进制（`pwsh` / `cmd`、走回代答档的 `rg`）仍使用本机锚点——它们在本机运行；
- `src/subprocess.ts` 导出 `genericRemoteCwdFor`，部署行与组装夹具共用同一条 ledger 答案；
- 新增 `tests/switch-anchor-cwd.test.ts`：用 **POSIX 形状的锚点**在 Windows 上复现 Linux 行为（修复前 2 条失败），覆盖 cwd 路由与「项目根遍历不得中断」。

### 修复：项目根遍历不再被中断

`dsh-agent-instructions` 从会话 cwd 向上逐级探测 `<dir>/.git`，只有 `FS_NOT_FOUND` 才算「继续往上」，任何其它错误都会终止整个 run。锚点之上的本机祖先目录（如 `/tmp`、`/`）在绑定会话里按设计路由到远端、落在 workspace root 之外；Linux/macOS 下它们是绝对 POSIX 路径，于是抛 `FS_IO_ERROR` 直接结束运行（Windows 下不是绝对路径，又一次掩盖）。现在 `resolve` 的**词法**越界检查回答 `FS_NOT_FOUND`（消息原文不变，仍写明 `is outside '<root>'`），符号链接穿越的**规范**检查仍保持 `FS_IO_ERROR`——那是拒绝，不是缺席。

### 兼容矩阵首次在 CI 上跑通

`.github/workflows/compat.yml` 此前从未在 GitHub 上执行过（工作流随本批提交首次推送）。**首次运行即在 Linux runner 上抓出了上面两处跨平台缺陷**；修复后 Node 22.19.0 与 Node 24 两条腿全绿，`Test complete suite`（含 vault 用例）、`Build`、`Verify publish shape` 也第一次被真实执行。

### 文档与隐私

- 双语 README 与包内 README（npm 页面所用）同步到本版：新增「主机命令守卫」「原生工具在绑定会话里的行为」，补齐客户端体验修复（远端地址显示、连接中指示、认证被拒重弹），并纠正包内 README 里「`glob` / `grep` 会被显式拒绝」的过时说明（0.2.5 起已由搜索桥接管）。
- 仓库内示例、测试夹具以及两条提交信息中的真实内网信息（主机别名、内网地址、账号名与 home 路径）全部替换为文档保留值（`login-node` / `192.0.2.10` / `alice` / `/data/home/alice`）；未发布的本地提交已重写历史，公开仓库的推送范围经检索确认零命中。

## v0.2.5 — 2026-09-15

### 兼容性与稳健性（P0）

- **依赖声明与真实契约对齐**：20 个 `@deepseek-ai/*` peer 不再使用无边界 `"*"`，限定为
  `>=0.1.5-rc.1 <0.1.6`（`dsh-client-runtime` 独立为 `>=0.1.1-rc.2 <0.1.2`，Schemastery `<4`）。
  新增 `src/runtime/compat-contract.ts` 列明实际使用的运行时导出与必需/可选/纯类型三级契约，
  测试逐个 import 校验。
- **矩阵先验证再声明**：新增 `compat/*.json` 版本集 + `scripts/compat/apply-set.mjs` +
  `.github/workflows/compat.yml`（Node 22.19/24 × 已验证组件线）。
  > **矩阵立刻纠出一个错误声明**：原打算支持 `>=0.1.5-alpha.1`，实测 `dsh-client-ui-slots@0.1.5-alpha.1`
  > **没有 `main` 槽位**，工作区面板无处挂载（typecheck 直接失败）。声明范围因此收窄到
  > `0.1.5-rc.1` 起，失败证据保留在 `compat/verified-incompatible-dsh-0.1.5-alpha.1.json`
  > 与 `compat/README.md`，避免以后又悄悄把范围写宽。
- **补齐 0.1.5 内核契约缺口**：`FileSystem` 在 rc 线新增抽象 `readByteRange`（typecheck 实测发现）。
  现已实现：`SwitchFileSystem` 解码 namespace 后委托 backend（旧 backend 无此方法时返回结构化
  `FS_IO_ERROR`，绝不误路由），`SshFileSystem` 通过 SFTP `createReadStream(start/end)` 只读取请求
  窗口；返回窗口内容、0 长度不占流租约，均有回归用例。
- **seam 失败不再拖垮宿主**：`fs`/`subprocess` 替换行不再硬 inject `workspaceCore`
  （fs 只硬依赖 `sandboxPolicy`）。`cordis.patch.yml` 已禁用部署自带的 `fs-sandbox`/`subprocess`，
  因此这两个入口必须永远挂载：工作区运行时缺失或未就绪时退回本地后端（本机读写与命令继续可用），
  管理锚点窗口继续 fail closed，`ssh_*` 运维能力独立存活。
- **可选集成降级**：`inject` 从 `['tools','systemPrompt']` 降为 `['tools']`，`settings`/`systemPrompt`/
  `webServer`/客户端 slot 改为运行时探测；缺失只少对应界面，不再影响插件加载。
- **降级可见**：新增 `runtime/health.ts` 与只读路由 `GET /api/dsh-ssh/health`（不拨号、不读凭据），
  报告 SSH 工具 / 工作区运行时 / 文件路由 / 命令路由四个功能面的 `ready|degraded|failed`；
  客户端工作区面板在存在非 ready 功能面时显示横幅（功能名/状态/原因 + 插件版本 + 已验证 DSH 范围）。
  > **并行加载竞态修复**：Cordis 会并行激活 `hardssh`、`hardssh-fs`、`hardssh-subprocess`。初版让三者都调用
  > `mountHardsshHealth()`，形成 check-then-provide 竞态，实际启动会因服务重复注册失败。现在只有主入口拥有
  > `provide('hardsshHealth', …)`；两个 seam 入口只通过 `bindHardsshHealthFeature()` 动态订阅服务，主入口晚到时
  > 回放最新状态，provider 卸载/HMR 时安全解绑、再次出现时重新回放。主入口在任何 store/engine/core 构造前
  > 先注册 health；optional service 也由动态 inject 跟踪，解决并行加载后一开始误报缺失、以后永不刷新的问题。
  > binder 捕获已绑定 provider（cleanup 不再二次读取已消失的 service）、复制待回放状态（调用方无法事后篡改），
  > 相同状态写入为 no-op（避免每次本地调用都刷新 `updatedAt`）。
- 新增 `tests/runtime/degraded-mode.test.ts`（挂载真实 `apply()`：无 core 时本地可用、锚点 fail closed、
  seam 入口不注册 provider、provider 先到/后到、未绑定时只回放最新状态、状态深拷贝、相同状态不产生时间戳抖动、
  optional service 晚到后自动刷新）与 `/health` 路由用例（200 快照 / 405 / 无注册表时 `{}` / 不触发任何 exec）。

### 路径规范化不再依赖 GNU 工具（P1-C）

- **规范路径改走 SFTP，不再 shell 出 `realpath -mz … | base64 -w0`**：旧实现要求远端有 GNU `realpath -m/-z`
  与 `base64 -w0`，在 BSD/macOS、BusyBox 容器以及 Windows OpenSSH 上直接不可用（每次 `resolve` 都失败）。
  现在 `SftpService.canonicalPath()` 用协议级 `sftp.realpath`（等价于服务端 `realpath(3)`），
  缺失叶子/中间目录时退化为「最近已存在祖先 + 未解析后缀」的逐级解析；带 `sftpOperationTimeoutMs` 超时，
  权限等**非「不存在」错误原样上抛**（不把 permission denied 当路径不存在），一路走到根都没有可解析祖先时
  **fail closed**，绝不凭空编造规范形式。
- **修掉一个由它引入的回归**：叶子缺失时后缀必须**包含叶子自身**。初版祖先遍历从 `dirname` 起步、后缀为空，
  于是写新文件 `a/new.txt` 会被规范化成已存在的父目录 `a`，落盘时报
  `cannot write "…/new.txt": not a regular file`。现有「写入并读回」「staging 失败」「提交后对账」等用例
  立刻照出这个问题，现已补齐，并用 `tests/ssh/canonical-path.test.ts` 永久锁死：存在路径、符号链接、
  单层/多层缺失叶子、未开启 `allowMissingLeaf`、无任何已存在祖先、permission、realpath 超时与 signal 透传。
- **外层路径先做词法拒绝再拨号**：绝对路径落在工作区根之外时，在发起 SFTP 之前就按词法拒绝，
  答复不再取决于该路径在远端是否存在，也省掉一次无意义的远端往返；**规范化后的包含性检查照旧执行**，
  符号链接逃逸仍由它拦截（`link-out` → `/etc/passwd` 用例保留）。工作区文件读写仍先规范化再判界，不放松。
- 删掉随旧协议失效的死代码（`base64` 规范路径解码器及其正则），测试用的假引擎改为按声明式符号链接表解析，
  不再模拟 `realpath -mz` 命令输出。

### 连接级远端能力探测（P1-B）

- 新增 `src/ssh/capabilities/service.ts` 与 `engine.capabilities(alias)`：一条**只读、短超时（4s）**的
  POSIX-sh 探测命令问清远端用户态到底能做什么——`rg` 是否可用及版本、`find`/`grep` 厂商，
  以及后端模板真正依赖的**参数**（`find -printf`/`-mmin`、`grep -Z`/`--exclude-dir`）。
  **不根据 `uname` 字符串猜参数支持**：每个参数都实际执行一次（`grep -Z -F --version` 这类
  「参数接受即退出 0」的写法，避免把「无命中」的退出码 1 误判成「不支持」）；
  `find / -maxdepth 0 …` 只 stat 根目录，不产生遍历与写入。
- **缓存按连接 generation 绑定**：`ConnectionPool.generation(alias)`（只读，`invalidate` 时自增）给结果打戳，
  主机配置变化即失效；空闲拨号回收**不**让缓存失效（远端还是同一台机器，避免每次空闲后重复探测）。
  并发调用共享同一次探测；探测失败/报告不可解析时返回 `unknown` 且**不缓存**，
  连接与调用方都不会因此失败，下次调用重新探测。
- 调用方中止只停止自己的等待，不会取消别人共享的探测（探测本身永不 reject）。
- 新增 `tests/ssh/remote-capabilities.test.ts`（16 例：GNU/BSD/BusyBox/Windows 分类、
  「厂商看着像 GNU 但参数探测说不行」、重复/超长值、命令无遍历且无写操作、
  同代复用、并发共享、超时/exec 失败降级且不缓存、探测期间换代丢弃旧结果、
  取消隔离与 `forget`/`dispose`）；`tests/ssh/connection-pool.test.ts` 增加 generation 契约用例。
- 探测命令已在真实 GNU/Linux（`sh -n` 语法检查 + 实际执行）上验证输出可解析。
  说明：P1-C 之后 `realpath`/`base64` 已不再是依赖，因此探测**不包含**这两个字段（无消费者不探测）；
  BSD/BusyBox 主机缺 `-printf`/`-Z` 时不做逐厂商 shell 模板，而是直接走 SFTP 兜底（见 P1-D）。

### 远端搜索后端阶梯与正则（P1-D）

- **三级阶梯**（按 P1-B 的实测能力选择，不看 `uname`）：内容检索 `rg` → POSIX `grep` 模板 → **SFTP 兜底**；
  文件名/glob 为 POSIX `find` 模板 → **SFTP 兜底**。SFTP 兜底完全不执行远端命令：
  用 `ls`/`lstat`/`stat`/`readFile` 遍历，**不进入符号链接目录**（`ls` 会跟随链接分类，
  所以下钻前用 `lstat` 复核），跳过 `.git`/`node_modules`，带 `maxDepth`/`maxEntries`/`maxHits`/
  `maxFiles`/单文件字节/总字节预算与并发上限，命中/预算触顶一律 `truncated: true`，
  超时或中止明确报错（绝不把没跑完的搜索当成「无命中」）。
- **修掉 glob 的语义 bug**：旧模板用 `find -path`，而 `*` 在 `-path` 里会跨过 `/`，
  于是 `**/*.ts` 反而**漏掉**根目录下的 `a.ts`。现在 shell 端只列候选路径，
  匹配由本地 `globToRegExp` 完成（`*` 不跨 `/`，`**` 跨目录且 `**/` 可匹配零层，
  支持 `?`、`[abc]`、`[!abc]`），SFTP 兜底用同一个匹配器，两级语义一致。
  带字面前缀的模式（`src/**/*.ts`）直接从该子目录开始搜，深度预算仍按工作区根计算。
- **正则内容检索**：新增 `syntax: 'fixed' | 'regex'`（默认 fixed，保持原契约）。
  `rg` 用 `--fixed-strings` 与否区分；GNU `grep` 用 `-F`/`-E`；
  两者都不可用时（BSD/BusyBox）**明确报错**而不是把正则当字面量搜。
  `remote_search` 工具与工作区 `workspace.search` 能力同步新增该可选参数。
- **rg 后端与 POSIX 模板语义对齐**：`--no-ignore --hidden` 加显式 `!.git`/`!node_modules`，
  使「搜远端代码」能看到 `.github` 等隐藏目录（rg 默认会跳过），并继续跳过 `.git`/`node_modules`；
  `--vimgrep` 输出统一归一化成 `path:line:content`（与 grep 后端同形）；退出码 1 = 无命中，≥2 = 失败。
- **字节上限真正生效**：状态包装器改为 `{ producer; 记录退出码 } | head -c CAP > out`，
  超量输出在管道处被截断，不再先把整个结果写进远端临时目录（旧的 `grep -r` / rg 大结果可能写满 `/tmp`）。
  `head` 提前关闭管道会让生产者收到 SIGPIPE（退出码 141，body 非空），
  这种「被字节上限截断」仍按 `truncated: true` 报告；临时目录仍由 trap 清理、由下次搜索按 10 分钟清理残留。
- 新增用例：`tests/remote/glob-match.test.ts`（匹配方言与字面前缀）、
  `tests/remote/sftp-search.test.ts`（遍历/跳过目录/不跟随符号链接/各项预算/二进制与不可读文件/中止与超时）、
  `tests/remote-search-ladder.test.ts`（rg 命令与退出码、SFTP 兜底不执行命令、正则拒绝、探测失败降级）；
  `tests/remote-search.test.ts` 与 provider/tool-ops 用例同步到新的记录格式。
  状态包装器已在真实 POSIX `sh` 上逐项验证（成功/无命中/失败+stderr/`find` 记录/字节截断/临时目录清理）。

### glob / grep 透明接管（P1-E）

- **先是兼容 spike，结论决定了做法**：
  - 原生行 id 是 **`tool-fs-search`**（由 `@deepseek-ai/dsh-base` bundle 挂载，插件名
    `@deepseek-ai/dsh-tool-fs-search`），不是 `dsh-tool-fs-search`；
  - 工具 schema：`glob { pattern, path? }`、`grep { pattern, path?, include? }`（**pattern 是正则**）；
  - 同名注册：`ToolRuntime.register` 在同一层重复注册会失败，scoped 注册虽能遮蔽 global 但绑定 agent scope，
    插件侧拿不到 —— 所以「替换工具」必须先禁用原生行，一旦我们的行加载失败，用户就彻底没有 glob/grep；
  - 执行方式：两个工具都用 `ctx.subprocess.spawn([本机 rg 绝对路径, '--no-config', …])`，cwd = 会话 cwd
    （在 SSH 会话里就是本地锚点目录），随后读 `handle.collected.stdout.readFrom(0)` 与 `done.exitCode`（0 有结果 / 1 无结果）；
  - **因此不替换工具行，改在已被本插件替换的 subprocess seam 上接管**：本地行为按构造不变，契约不匹配时退回原有行为。
- 新增 `src/remote/search-bridge.ts`：识别这次 spawn（「路径形态的 rg/ripgrep」，正是 seam 早已用来分类的判据），
  拆解 `--files` / `--json` argv（未知**裸** flag 一律拒绝——它可能吃掉下一个参数；未知 inline flag 容忍），
  并把搜索根限制在工作区根内（Windows 形态路径给出可操作报错，而不是变成「找不到」）：
  - **宿主机有 ripgrep**（P1-B 探测）：argv[0] 换成 `rg`、其余原样转发到服务器执行，原生格式化拿到真 rg 输出
    （排序、cap、`--glob` 语义全部保持）；
  - **宿主机没有**：由 P1-D 阶梯回答，并投影回 rg 自己的输出形状 —— `--files` 只列**文件**（新增 `filesOnly`），
    grep 生成 `rg --json` 的 `match` 记录（官方解析器只消费 `path.text` / `line_number` / `lines.text`），
    `--glob` include 按 rg 语义本地过滤，无结果时退出码 1；
  - 输出仍走同一个 `SshOutputCollector`（maxBytes/spill 语义不变）并经过会话凭据脱敏。
- seam 路由：`SwitchSubprocessRuntime` 不再对客户端 rg 抛错，而是把这次 spawn 交给世界运行时（由桥回答）；
  裸 `rg` 与其它命令路由不变。桥无法识别的 argv 仍抛原来那条可操作错误（指向 `remote_search`），
  于是上游模板变化只会退回「显式拒绝」，绝不会变成静默错答。
- 测试：新增 `tests/remote/search-bridge.test.ts`（10 例：两种 argv 识别与拒绝、根限制、
  转发保持同一 argv、代答档的 `--files` 与 `--json` 形状、include 过滤、脱敏、退出码）；
  `tests/switch.test.ts` 的「拒绝」用例改为「路由」断言；`remoteGuidance` 与 `tests/workspace-guidance.test.ts` 同步。
- **残余边界（诚实说明）**：代答档受 P1-D 上限约束（glob 200 命中、grep 200 行 / 200KB），
  比原生 rg 的 250 行 / 20MB 更紧；`--sort=modified` 的文件名排序只在转发档保留；
  宿主机既无 rg 也无 GNU grep 时，正则内容检索明确报错（不会把正则当字面量搜）。

### 每主机命令守卫（可选，默认不拦截）

面向「登录节点禁止直接计算」这类主机策略：**默认什么都不拦**，只有显式给某台主机配了 `commandPolicy` 才生效。

- **配置在主机条目里**（`~/.dsh/dsh-ssh.json` 的单台主机对象，也可在「新建/编辑服务器」对话框里填）：
  - `deny`：每行一个**正则**，对整条命令文本做匹配（命令位置锚定，因此 `srun -p gpu python x.py` 这类提交命令不会被误伤）；
  - `denyCommands`：**命令名**清单（`python` / `Rscript` / `make` …），匹配前会先「解包」——跳过前置 `FOO=bar` 赋值、剥掉包装词（`sudo` / `env` / `time` / `nohup` / `bash -c "…"` 等及其带值参数）、去掉路径前缀取 basename。**这正是纯正则看不见的包装形式**（`bash -c 'python x.py'`、`sudo python3 …`、`/usr/bin/python3 …`）；
  - `allowCommands`：`denyCommands` 的**例外**（豁免优先于禁止）；
  - `hint`：命中时附在报错里的可操作提示（例如「请用 srun/sbatch 提交到计算节点」）。
- **两层执行，语义一致**：工具层 `ctx.tools.guard()` 覆盖 `ssh_exec` / `ssh_cluster` / `bash`（按会话 cwd 或显式 alias 定位主机）；seam 层在 `SshSubprocessRuntime.spawn()` 对 `argv[0]` basename 与拼接后的整行各查一次，覆盖任何经 `ctx.subprocess` 直连的插件。搜索桥自身的转发显式豁免（工具层已把关，且搜索 pattern 不是命令）。
- **拒绝文案可读**：`dsh-hardssh: 已阻止在 <alias> 上执行该命令（命中该主机的禁止规则 /<re>/ 或 禁止命令 "<name>"）。` + 该主机的 `hint`。
- **配置校验**：非法正则、非空校验、长度与条数上限都在写入时报可读错误；`deny`/`denyCommands` 由 `denyReason`/`CompiledCommandPolicy` 统一编译，`isEmpty` 两个机制都判空。
- 提供 `LOGIN_NODE_PRESET`（登录节点预设：python 族 / R / matlab / julia / perl + `pip|conda install` 正则 + Slurm 提示），可直接复制进主机策略。
- **诚实边界**：这是**护栏而非沙箱**——`$(…)`、base64、脚本内部再调用计算命令等都能绕过；真正的硬约束要在服务器侧（Slurm 限额、`pam_slurm_adopt`、PATH shim）。`bash` 本身**不放进** `denyCommands`：它被当作包装词剥壳（这正是能抓 `bash -c python` 的原因），若把它列为禁止命令名，seam 层会连 bash 工具自身的 spawn 一起拦掉。用例：`tests/ssh/command-policy.test.ts`、`tests/ssh/store.test.ts`、`tests/client/host-form-dialog.test.tsx`。

### 客户端体验修复

- **工作区文件面板显示远端地址**：原生 `dsh-client-ui-sidebar-files` 把面板根锚在 session header cwd（SSH 工作区即本地 anchor），内容经 fs seam 已是远端、但地址/面包屑/悬停仍是 anchor。新增 `src/client/workspace-files-path.ts`（纯函数 `remapAnchorToRemote` + MutationObserver 自愈），把面板 header 的 `title` 与可见文本重写为远端根；打开资源仍走 session 锚点 → seam 解析远端，路由不变。
- **连接中指示**：`connectHost` 新增 `subscribeConnectState`，连接期间左侧 SSH 工作区徽章渲染旋转指示器（`@keyframes dsh-hardssh-spin`），状态翻转原地替换。
- **密码错误/认证拒绝立即重弹并给出原因**：凭据已输入后服务器仍拒绝时，重新打开密码对话框并携带具体 SSH 错误（此前会落到非交互失败对话框）；首次弹窗不带陈旧原因，仅重试时携带。用例：`tests/client/connect-host.test.tsx`。
- **堵死「空 HOME」**：`serializeEnvironment` 不再允许显式 `undefined` 删除登录关键变量（HOME/USER/LOGNAME/SHELL/PATH/PWD/TERM/LANG/TZ）——Windows 调用方展开自身环境时 HOME 恰为 `undefined`，会把远端扫描到的 HOME 抹掉，导致 `~/.ssh` 退化成 `/.ssh`；`readScrubbedRemoteEnvironment` 在 dump 无 HOME 时用 `getent passwd "$(id -un)"` 兜底一次（同 TTL 缓存）。
- **搜索失败不再退化成不透明错误**：搜索桥在 spawn 之后的任何失败改为以 `exitCode=2` settle 并把原因写进 stderr（中止由调用方报 `SEARCH_ABORTED`），原生 `grep` 的报错因此能显示例如 `grep: Unmatched (`，而不是笼统的 `ripgrep provider failure`。

### 修复

- **点击「添加工作区」→「本地工作区…」没有任何反应**（控制台：`Uncaught TypeError: ctx.workspaces.pickDirectory is not a function`）。0.1.5 内核把本机目录选择器服务从 `workspaces` 改名到 **`uiWorkspace`**（`dsh-client-ui-workspace` 中 `super(ctx, 'uiWorkspace')`，构造函数 `new UiWorkspaceService(ctx, ctx.remote.directoryPicker, …)`），插件仍在调用旧名，于是调用在点击处理器里**同步抛错**：浏览器吞掉异常，流程卡在等待状态又没有任何内容 → 用户只看到一个**空的白色窄条**。
  - 修法一：`pickDirectory` 改为**按名解析**（先 `uiWorkspace`，回退 `workspaces`），两者都没有时抛出可读错误，而不是 `TypeError`。
  - 修法二：`pickLocal` 用 `Promise.resolve().then(...)` 包住调用，把**同步抛错转成拒绝**，走与异步失败相同的可见错误路径；内核 owner 的 `onError` 会弹出文件夹错误对话框，没有该回调时错误显示在菜单内，绝不再静默。
  - 修法三：补上 `picking-local` 状态的渲染（等待提示 + 取消按钮），从根上消除「空白色条」这一现象。
  - 顺带：`inject` 去掉已失效的 `workspaces` 硬依赖（不再因旧服务名存在与否影响整个客户端半边激活）；触发按钮的锚点匹配扩充到「添加工作区 / 添加本地工作区 / 新建工作区 / Add (local) workspace / New workspace」。
  - 回归用例（`tests/client/directory-flow.test.tsx`）：等待态必须有可见内容；**同步抛错**必须落到 `onError` 且菜单重新就绪；owner 没有 `onError` 时错误留在下拉框内；`null` 结果按取消处理。
- **把盘符根目录（如 `C:\`）建成工作区后，「＋」无法创建会话**：报 `gateway/internal: failed to create session … failed to ensure project directory "C:\": EPERM: operation not permitted, mkdir 'C:\'`。根因在**内核侧**：会话创建无条件执行 `mkdir(cwd, { recursive: true })` 并把任何失败当作致命错误（`dsh-api-session-controller` 的 `createOrAdopt`）；Windows 上 `recursive: true` 会吞掉 `EEXIST`，但**盘符根目录返回 `EPERM`**，于是这样的工作区建得出来、永远打不开会话。内核直接调用 `node:fs`，文件系统 seam 无法拦截。
  - 修法：本地分支在交给宿主**之前**校验挑选结果（新增 `src/client/local-workspace-path.ts`，纯函数）：拒绝盘符根（`C:\` / `C:`）、UNC 共享根（`\\server\share` / `//server/share`）与 POSIX 根 `/`，拒绝相对路径与空值，并只做「去尾部多余分隔符」的规范化（不改写大小写与内部结构）。拒绝时给出可操作提示，例如「请改选子目录，例如 C:\projects」。
  - 回归用例：`tests/client/local-workspace-path.test.ts`（根/UNC/相对/空值/规范化）+ 目录流两条（拒绝根目录且不调用 `onPicked`；`C:\projects\` 去尾部分隔符后交给宿主）。
- **主机编辑对话框支持命令守卫（commandPolicy）**：在「新建/编辑服务器」表单里新增「禁止命令（每行一个正则）」多行输入与「提示信息（可选）」；保存时把非空行解析为 `deny[]`（`#` 行与空行忽略，由引擎在匹配时跳过），**表单即真值**——清空文本框保存即移除该主机的拦截（默认不拦截）。编辑态从主机 summary 预填。样式沿用表单既有约定（新增 `.textarea`），文案 zh/en 双语。回归用例：`tests/client/host-form-dialog.test.tsx`（预填 / 解析保存 / 清空即清除）。

## v0.2.4 — 2026-09-13

> 已发布 npm：`@tiphareth/dsh-hardssh@0.2.4`（dist-tag `latest`）；Awesome DSH Plugin 目录已同步显示 0.2.4，并使用不锁版本的 npm 安装命令。

### 修复

- **原生右侧栏「工作区文件」把本地根误判为工作区外**：在本地 session 中打开与 `session.cwd` 完全相同的目录时，`dsh-api-workspace-files.list()` 最终调用 `ctx.fs.contains(root, target)`，此前返回 `false` 并显示「这个目录在工作区之外」。精确集成测试证明两次 `resolve()` 的 `targetKey` 与 `displayPath` 都逐字相同，且直接调用构造出的 facade 时 `contains()` 为 `true`；失败只发生在原生服务使用 Cordis 暴露的 `ctx.fs` 代理后，因此不是路径分隔符、`.dsh` 特例、localRoots 分类或 HardSSH 源码位置导致。
- **明确归因：把 backend 对象引用误当成 world 身份**。`contains()` 原先要求 `p.world.backend === c.world.backend`；Cordis 服务代理对同一后端的两次读取可以产生不同包装对象，导致同一 local target 被误判为跨世界。现在改用 target key 已携带的稳定 namespace 比较：空 namespace = 本地世界，`wfs://<workspace-id>/`（兼容旧 `ssh:<id>:`）= 一个明确工作区。不同 namespace 仍严格返回 `false`，安全边界不放宽；同 namespace 才交给对应 backend 做真实路径包含判断。该修复**不读取或猜测任何路径字符**。
- 新增对官方 `@deepseek-ai/dsh-api-workspace-files@0.1.5-rc.1` 的真实集成测试：① 本地基础设施根作为 root/path 同值时可列目录；② `ctx.fs` 代理下两个相同 target 能 containment；③ localRoots 内的已注册 SSH 锚点仍列出远端目录；④ 本地与 SSH target 双向 containment 仍为 `false`。原实现稳定复现失败，修复后两组通过。

## v0.2.3 — 2026-09-11

### 修复

- **SSH 工作区会话里每一轮运行都失败**：报错 `fs-ssh: '…\.dsh\ssh-workspaces\.git' is inside the workspace anchor root but no registered workspace owns it (fail closed)`。根因不在插件自身的调用，而在**探测协议**：harness 每次运行开始都要确定「项目根」，从会话 cwd 逐级向上探测 `<dir>/.git`（`dsh-agent-instructions.findProjectRoot` → `existsAsMarker`，`dsh-skill-filesystem` 同理）。SSH 工作区会话的 cwd 就是工作区锚点目录，于是第一层 `<锚点>/.git` 正确路由到远端，**再上一层 `<锚点根>/.git`** 落在锚点窗口内、不属于任何工作区——此前抛的是**没有错误码的普通 `Error`**，而调用方只把 `FS_NOT_FOUND` 视为「不存在，继续向上」，其它错误**直接中止整轮运行**。
  现在：该路径**仍然不会**被交给本地后端（锚点窗口依旧不可读写，fail closed 的隔离性不变），只是答复改成带 `code: 'FS_NOT_FOUND'` 的 `FsError`、消息原文保留，探测于是把它当作「不存在」继续向上，运行不再中断。
- **两处派发刻意不对称**（已写进注释）：只有「按路径派发」的 `worldForAnchorPath` 改成 not-found；「按 cwd 派发」的 `worldFor` 保持原样的显式失败——cwd 是会话自身的身份、不是被探测的路径，工作区被删除后仍应大声报错，而不是让每条相对路径都退化成「not found」。
- 回归用例：在 seam 上复刻 harness 的向上探测循环（resolve + stat，只有 `FS_NOT_FOUND` 表示「继续走」），断言 `<锚点根>/.git` 返回 not-found、循环能越过锚点根并正常收尾；同时断言工作区自己的路径仍路由到远端、锚点根之外的路径仍走本地。

## v0.2.2 — 2026-09-11

> 0.2.1 从未发布：该批次的修复与本轮对抗式复核的修正合并为本版本。已在真实 Linux 服务器上做过端到端验证。
> 已发布 npm：`@tiphareth/dsh-hardssh@0.2.2`（dist-tag `latest`）。

与上游 DSH 内核对比复核后的缺陷修复批次。以下每条都先在源码中回读确认，再修复并补回归用例；**随后又经过一轮对抗式复核，其中 5 条声明被证明不成立或只做了一半**，涉及条目已按复核结论重写（正文只描述最终实现）。

### 修复（高）

- **`write` / `edit` 的沙箱升级入口被静默关闭（全量会话，含纯本地）**：`SwitchFileSystem.sandboxMode` 曾无条件返回 `undefined`（HSSH-19 的「保守」修复），而 `dsh-tool-fs` 在 `apply()` 时**只读一次**该能力事实，据此决定是否注册 `sandbox_permissions` / `justification` 两个参数（`lib/index.js:1151-1152`、`:610`/`:764`，并在 `:1192` 明确拒绝该参数）。结果是「被拒 → 一次性升级重试」这条唯一出路对所有会话消失。现改为**委托本地后端的真实模式**；远端世界没有本地沙箱语义，其升级策略在门面处**显式丢弃**（而不是被远端后端 4 参数签名静默吞掉）。
- **cutover marker 与账本存在性脱钩 → 静默且永久的数据丢失窗口**：marker 原先只做形状校验、从不与账本比对，而 `WorkspaceLedger` 把 `ENOENT` 当空数组，于是删除 `~/.dsh/workspaces/index.v1.json`（或被任何清理脚本删除）后，启动既不会重导也不会报错，全部工作区**静默消失**。现在门禁是「marker 存在 + `marker.recordCount > 0` + 账本**缺失或不可解析**」即判定数据丢失，按 `.last-good` → 最新 `.backup-*` → legacy 重导**依次恢复**，并且**每个候选都必须读回后满足 marker 记录的 id 集合**——满足不了的来源一律拒绝，不会静默恢复出更小的工作区集合；legacy 层以**不带 reportPath** 的方式重导（绝不改写 marker，因此空 legacy 无法把 marker 降级成 `recordCount: 0` 而**永久关闭**门禁）；全部候选都不可用时**拒绝启动**（core not ready，seam 对锚点路径 fail closed），并留下 `recovery-report.json` 作为可见凭据。每次保存都会滚动维护一份 `.last-good` 恢复副本（首次提交种子化，此后保存先前已提交内容）。回归用例：空 legacy 必须拒绝启动且 marker 不变、`.last-good` 记录不全时拒绝、损坏账本可从 `.last-good` 恢复、显式空账本仍具权威。
- **agent 提示词与实现矛盾**：远端会话提示词曾称「glob / grep / pwsh 在本工作区不可用（已被自动拦截）」（该 guard 早已删除、路由改由 seam 承担），README 又声称「所有标准工具都自动远端执行」——两句都不对。真实情况是：`dsh-tool-fs-search` 用**已解析的本机 ripgrep 绝对路径** `ctx.subprocess.spawn`，并不经过 `ctx.fs`，于是 Windows 上该路径被判为客户端原生、在本地空锚点目录里搜索（静默返回「无匹配」），POSIX 上被判为远端、把本机路径发到服务器（必然 ENOENT）。现在行为与文档一致：glob / grep 用本机打包的 ripgrep，看不到服务器内容，在 SSH 会话里被**显式拒绝并指向 `remote_search`**（裸 `rg` 仍作为普通服务器命令走远端）；`pwsh` 等客户端原生二进制本机执行；README 的「所有标准工具都自动远端执行」已改正。

### 修复（中）

- **并发破坏面过大**：原来任一操作 abort 会 `markBroken` + `client.end()` 掐掉**整条共享连接**，同 alias 上并行的 exec / SFTP / tunnel 全部陪葬。现在 abort 只取消**该操作自己**的请求（`exec` 通过新增的 `OperationControl.signal` 关闭自己的 channel），并判定 `signal.aborted` 而不是 `error.name`（调用方会用 `abort(new Error('cancel'))` 这类 reason）；租约的释放由 `holdLeaseUntilSettled()` 绑定到**操作结束**，否则 `holdsOnlyLease()` 会在请求仍在飞时报「没有其他使用者」，让另一个会话的 abort 仍能掐断它。SFTP 侧不再无条件 `sftp.end()`：共享子系统在仍有在飞请求时只标记 suspect，待其**排空后**统一经 `retireSharedSubsystem()` 轮换（writeFile 停滞、recursive rm 超时、fastPut/fastGet 停滞四处都走它）；`inFlight` 由 `enter()`/`leave()` 覆盖传输与 rm/writeFile（原先只统计 `withSftpTimeout` 调用者，轮换仍可能掐掉并发传输）；exec 超时后增加宽限观察，未 ack 的通道计入半开计数，累计到阈值（4，低于 `MaxSessions` 10）即 **drain**（不再 force），迟到的 ack 会**递减**计数，慢对端不会累积到退休；`invalidate` 即使 alias 无活跃传输也会通知退休，该类 alias 的会话密码不再**永不清理**。
- **脱敏缺口**：PTY 输出、终端 exit 错误、`test()` 失败消息此前不经过 leak guard。现在终端 WebSocket 路由是统一脱敏出口（已知密文精确替换，best-effort），`test()` 错误也走 `redact()`；远程 `workspace.process` / `workspace.terminal` 的**流式** stdout/stderr（此前完全绕过）、上传失败的 NDJSON 错误帧、以及 `ssh_*` 工具的失败信封（`captureToolResult` 现在经 `engine.redact`）同样补齐，并对缺少 redactor 的引擎替身保持容错。
- **凭据面**：vault 曾位于 `~/.dsh/dsh-ssh-vault.json` —— **恰好是 fs seam 声明的本地根**，绑定远端会话的 agent 可读到密文；配合 `DSH_CREDENTIAL_PASSWORD` 自动解锁即可离线还原。现在：vault 迁至 `~/.dsh/ssh-secrets/`（启动时自动搬移旧文件），注释与文档如实说明「**位置不是保护，显式拒绝才是**」（新路径同样在 `~/.dsh` 之内）；`SwitchFileSystem.deniedRoots` 拒绝 vault 目录与新旧单文件路径，覆盖 `resolve`/`lstat` 的本地分支**以及** `decode()` 这一所有 target 派发的唯一入口（本地后端按 canonical 路径作 key，故指向 vault 的符号链接同样被拒，`stat`/`readText`/`writeText` 不再有绕过路径）；`DSH_CREDENTIAL_PASSWORD` 自动解锁改为**显式 opt-in**（新增配置 `vaultAutoUnlock: off|env`，默认 `off`）。残余风险也写进文档：以同一用户在本机运行的命令（如客户端 `pwsh`）仍能读到该文件，真正的保护是加密 + 默认关闭的环境变量自动解锁。
- **会话密码实为进程级**：`clearSessionSecrets` 只在进程退出时调用，连接池 30 分钟空闲回收并**不清理**。现在连接池退休传输时通过 `onRetire` 回调丢弃该 alias 的会话密码与对应脱敏材料（按剩余密钥重建，避免影响其他 alias），与文档一致。轮换密码时**保留**旧值的脱敏（用旧凭据建立的连接可能仍在回显它），直到该连接退休才释放。
- **`remote_search` 假成功**：命令曾以 `find ... 2>/dev/null | head -c` 结尾，退出码取的是 `head`，根目录不存在/无权限时返回「成功、无匹配」，恰好超时也会复活同样的假成功。现在生产者写入 `mktemp -d` 出来的临时目录、退出码与 stderr 经 NUL 分隔的 trailer 回传：**空 body 且无 trailer 一律失败**，空结果 + 非零退出码 = 失败（grep 的 exit 1 仍表示无匹配，exit 2 报错）；临时目录用 `trap` 清理，并额外使用**每用户固定 scratch 根**、每次搜索修剪超过 10 分钟残留——因为 `trap` 覆盖不了 SIGKILL，而 exec 超时正是以 KILL 结束命令。
- **深色主题对话框黑底黑字**：5 个对话框硬编码 `color: #000000` 配主题背景 token，改为 `var(--dsw-alias-label-primary, …)`（管理面板同样处理）。

### 修复（低）

- `/api/dsh-ssh/ls` 补齐与 workspace 路由同规格的路径校验（拒绝 NUL / 反斜杠 / 非 POSIX 绝对路径）。
- `/exec`、`/test`、`/ls`、`/cluster` 接入 `AbortSignal`：客户端断开即中止远端命令，不再跑满预算。
- `connect-host` 不再把 `listHosts()` 失败缓存成空 Map（此前一次失败即永久失去登录名提示）。
- 工作区面板的连接状态读取失败不再静默降级为「状态未知」，改为显示可见错误横幅。
- 删除死代码：`HostsTab.tsx`（236 行，仅类型 re-export）、`LocalBackend`（168 行，仅测试在用）及其用例、`BaseWorkspaceRouter`、`globalWorkspaceRegistry`、`mustRefuseUnreadyRouting`（其 B-01 语义改在**生产 seam** 上断言）、`WorkspaceRuntimeMode` 的 `'legacy'` 分支，以及 `backend.ts` 中随之失效的搜索常量与 helper。
- **host 侧 anchor 比较**：`src/ledger.ts` 与 `src/base/ledger.ts` 曾各有一份且 Windows/UNC 根处理已分歧，现 `src/ledger.ts` 改为 re-export `base/ledger.ts` 的实现，保留 Windows 混合分隔符行为用例。全仓仍有两处无法共享的成员判定：`switch/subprocess` 的 `isUnder` 与客户端 `session-connect-gate.ts` 各一份——客户端那份**不能**共享，因为 `base/ledger.ts` 依赖 `node:fs`，进不了浏览器产物；两处各自注明原因，不声称全仓「单一实现」。
- 仓库卫生：内部审查报告、迁移计划、验证日志等加入 `.gitignore`（部分此前已被忽略），过期报告顶部加「已过期 + 已修项」标注。
- **构建产物卫生**：`lib/` 此前会累积陈旧产物——hash 变化后不再被引用的旧 chunk，以及**已删除模块**的 `.d.ts`（`tsc -b` 从不删除它们）——而 `files` 白名单（`lib/*.js`、`lib/types/**/*.d.ts`）会把它们一起发布。新增 `scripts/clean-build.mjs` 并在 `build` 前执行：清空 `lib/`（含 tsc build info，避免增量构建跳过输出）。清理后 `lib/` 只剩被引用的 9 个 JS 文件与当前模块的声明。

### 内部

- 新增 `SshEngine.noteLeakedChannel()` / `noteChannelClosed()`、`ClientLease.holdsOnlyLease()`、`holdLeaseUntilSettled()`、`ConnectionPoolOptions.onRetire`、`Vault` 的 `allowEnvUnlock`、`inspectGenericLedger()`、`recoverGenericLedger()`（含 marker 对账）、`migrateLegacyVault()`、`SwitchSubprocessRuntime` 的客户端搜索工具拒绝、`SwitchFileSystem.assertNotDenied()`。
- 测试：新增/改写 60+ 条用例（沙箱模式委托与远端策略丢弃、账本缺失/损坏恢复与**空 legacy 必须拒绝**、marker 不被降级、候选须满足 marker id 集合、提示词与真实行为一致、search 真实退出码与 trailer 缺失、vault 迁移与自动解锁 opt-in、deniedRoots 全路径覆盖与远端同名路径不误伤、池退休通知（含无活跃传输的 alias）、租约随操作结束才释放、abort 隔离、共享 SFTP 通道在传输停滞/超时时不被掐断、终端与流式通道脱敏、密码轮换后旧值仍脱敏、`/ls` 校验与客户端断开中止、面板错误态、host HTTP 助手的 loopback/体积上限拒绝组合、本地传输路径的越界拒绝与符号链接逃逸）。全量 **51 个测试文件 / 499 通过 / 3 跳过**。
- **测试时间**：默认 `pnpm test` 排除 `tests/ssh/vault.test.ts`（15 例，scrypt 派生是故意慢的，单文件 ~21s，占全量 25s 的 84%）→ **50 文件 / 484 通过 / 3 跳过，约 12s**；需要全量或单独跑 vault 时用 `pnpm test:all` / `pnpm test:vault`。
- **复核机制**：本批次的所有「已修复」声明都在复核中被逐条回读，其中 5 条被证明**不成立或只做了一半**（账本门禁可被空 legacy 绕过、glob/grep 远端语义、vault 位置与拒绝覆盖面、并发整改只改了被点名的一处、`.last-good` 注释与断言自相矛盾）。上述条目均已按复核结论重写：正文只描述最终实现，返工过程不再逐条标注。

### 真机验证（真实 Linux 服务器，2026-09-11）

在一台真实的 Linux 服务器（CentOS 7 / 64 核，密码认证、`secretStorage: none`）上做了端到端验证：

- **服务器事实**：`rg = NONE`（服务器上**没有 ripgrep**），`find` / `grep` / `mktemp` 齐备。这从外部证实了 glob/grep 的能力边界：即使把 argv 改写成远端 `rg` 也无从执行，`remote_search`（走 `find`/`grep`）是唯一可行路径。
- **`remote_search` 包装命令（真机执行同一命令形状）**：
  - 正常根 → `code=0`、body 为 NUL 分隔记录、stderr 为空；
  - **不存在的根 → `code=1` + 74 字节 stderr**（旧实现此处返回「成功、无匹配」，即用户报告的假成功）；
  - scratch 根 `-mmin +10` 修剪：伪造的陈旧目录被清除、新目录保留；
  - `trap` 清理：shell 退出后该次运行的 `run.XXXXXX` 目录已消失。
  - **顺带发现并修掉一个残余问题**：早期版本在服务端留下了一个真实残留目录（内含 `out`/`err`，属本用户）。原因是 `trap` **无法覆盖 SIGKILL**，而 exec 超时正是以 KILL 结束命令。wrapper 因此改为写入**每用户固定 scratch 根**并由每次搜索修剪超过 10 分钟的目录，`/tmp` 不再被逐个污染。
- **0.2.2 路由行为（独立 3099 实例，与运行中的 3080 隔离）**：
  - `/connections` → `{connected:[]}`（只读、不拨号）；
  - `/ls` 相对路径与反斜杠路径 → **400 且在任何凭据/连接动作之前**（本批次新增校验）；
  - `/ls` 合法路径 → 500 带类型化 `code: NEEDS_PASSWORD` + `secret`（透传链路完好）；
  - `/test` → 200 `{ok:false, code:'NEEDS_PASSWORD', secret:'password'}`（交互式门禁完好）；
  - 未知 alias → 明确报错。
  - 该实例能正常启动也说明**新的账本门禁在真实 `~/.dsh/workspaces` 上正确放行**（未生成 `recovery-report.json`）。
- **顺带修正的文案**：真机返回的 `NEEDS_PASSWORD` 消息仍写「本会话内复用」，与 0.2.2 的「连接存活期」语义不符；`manager.ts` 的该消息、`store.ts` 与 `index.ts` 的注释一并改正。

### 重启后的真机回归与修复

- **真机新发现并修复（我引入的回归）：本地会话的 glob/grep 被我上一轮的拒绝逻辑打断。** 重启后 `glob`/`grep` 对**任何**路径都报 `ripgrep launch failed`（连 `C:\ProgramData` 也是）。逐层隔离（先排除路由拒绝 → 再确认 `@vscode/ripgrep` 在各候选根都能解析 → 用 DSH 自己的 local runtime 直接 spawn rg 成功 → 最后给构建产物插桩）后定位到根因：
  `SwitchSubprocessRuntime.effectiveRuntime` 用**对象身份**判断「是否本地」——`runtime === this.deps.local`——而从容器取到的服务实例与 `deps.local` **并非同一对象**（插桩输出：两者 `constructor.name` 都是 `LocalSubprocessRuntime`，但 `===` 为 `false`）。于是本地会话也走进「远端」分支，命中我为 glob/grep 新增的拒绝逻辑，**所有会话的 glob/grep 全部失效**。
  **修法**：不再比较身份，改由**路由答案本身**表达本地——`SwitchSubprocessDeps.worldFor` 返回类型改为 `SubprocessRuntime | undefined`（`undefined` = 本地），`src/subprocess.ts` 对应返回 `undefined`，facade 直接据此分流（与 fs facade 用 `namespace === ''` 表达本地同一思路）。隔离复现：修复前抛拒绝错误；修复后 `exitCode 0` 且能读到 ripgrep 输出。测试接线同步更新，并在拒绝用例中写明这条回归。
  审计结论：全仓已无其它「按身份比较服务实例」的判断。
- **修复后的真机验证**（同一台服务器）：
  - `exec`：stdout/stderr 分离、`exit 7` 原样透传；`timeoutMs=2000` 的 `sleep 30` → 报超时，随后连接**仍可用**（未被污染）。
  - **上传/下载字节完全一致**：`SKILLS.md` 7468 字节上传后远端 `md5`/`sha256` 与本地相同；下载回来后 `sha256` 仍相同（SFTP 写入与 fastGet 均正常）。
  - **隧道可用**：`127.0.0.1:57327 → 服务器:22` 本地监听成功，经隧道完成 TCP 握手并读到远端 `SSH-2.0-OpenSSH_7.4`；停止后本地端口释放。
  - `ssh_cluster`：限定单主机 → `ok`；`aliases=[<主机>,'does-not-exist']` → **整批拒绝且未执行任何命令**（未知 alias 的整批保护有效）。
  - 远端探针目录、临时文件与所有测试进程均已清理（`leftover_sleeps=0`、scratch 根不存在）。
- **第二次重启后：服务端预算包装实测通过（本条此前标为「仍未验证」）**
  - 包装确实下发：远端命令的父进程实测为 `timeout -k 2 3 /bin/bash -c …`；
  - `timeoutMs=2000` 的 `sleep 987654`：客户端 2s 超时后不再等待，服务端 3s 预算到期即清理 —— 等待 7s 后实测 **`orphans=0`**（修复前该 `sleep` 会一直存活到自然结束）；
  - 普通命令语义无副作用：stdout / stderr 分离、多语句与内嵌引号（`it's`）原样、`pwd` 正确、**`exit 7` 原样透传**；
  - `ssh_cluster` 的每主机命令同样经过包装（`exit 3` 按失败上报、`exit 0` 正常返回）；
  - 服务器已清理干净：探针目录、search scratch 根、`/tmp` 探针文件与全部测试进程（`leftover_sleeps=0`）。

## v0.2.0 — 2026-09-11

SSH 运维操作台改为**会话绑定**，修复启动批量连接与连接失败无提示，并在工作区管理面板加入服务器连接状态。

### 新增

- **右侧栏 SSH 操作台跟随当前会话**：操作目标由当前会话 `cwd` → 最长匹配的 SSH 工作区锚点解析得到，终端 / 传输 / 隧道 / 命令四个子页强制使用该工作区的 `alias` 与 `remoteRoot`。**移除全部服务器下拉框**——不再可能在同一面板里误操作到别的主机。
  - 传输页以工作区 `remoteRoot` 初始化远程路径与目录浏览器。
  - 隧道页只列出 / 停止 / 新建当前服务器的隧道（`stopAll` 与列表都按 alias 过滤）。
  - 命令页只对当前服务器执行（跨主机并发仍通过 `ssh_cluster` Agent 工具）。
  - 操作台顶部显示「跟随当前会话：{alias} · {remoteRoot}」。
- **本地会话模糊蒙版**：当前会话属于本地工作区时，操作台不挂载任何操作组件，渲染模糊的禁用占位并提示「SSH 操作台仅适用于 SSH 工作区会话」；SSH 会话下则随会话切换自动换绑并重置子页状态。
- **工作区管理面板的服务器连接徽章**：左侧「SSH 工作区」面板按服务器分组列出**全部**主机，每行显示「已连接 / 未连接」徽章（绿色圆点 = 连接池有活跃传输）。每 3 秒刷新一次，只读 `/api/dsh-ssh/connections`，**打开面板不会拨号**。
- **连接失败对话框**：非交互连接失败（网络不可达、认证失败、主机密钥异常、重试耗尽）弹出「无法连接服务器 {alias}」对话框并显示具体原因；同一 alias 只保留一个对话框。用户主动取消密码框 / 指纹确认仍不算失败。

### 修复

- **启动时批量连接所有服务器**：连接闸门在会话列表 `phase === 'pending'`（初始空列表，尚未拉到宿主机列表）时就完成了一次「采纳」，导致首个成功的列表拉取把**每一个历史会话**都当成新建会话，逐台探测其服务器。现在闸门在 `phase === 'ready'` 之前不建立基准；启动/刷新只探测**被恢复的当前会话**所属服务器，历史会话不再被扫描，本地会话不触发任何连接。
- **连接失败没有任何提示**：`connectHost` 此前对非交互失败只写 `console.warn`，GUI 上完全静默。现在统一经可见对话框上报。

### 内部

- 新增 `src/client/ssh/session-target.ts`：`Session → SSH target` 的可订阅数据源（`useSyncExternalStore` 友好，快照按 key 缓存保持引用稳定），基于公开的 `ctx.sessions.list` 与 `WorkspaceManager`，不引入第二份工作区句柄。
- `makeAnchorAliasResolver` 泛化为 `makeAnchorWorkspaceResolver<T>`，别名解析改为它的薄封装（最长锚点匹配、Windows 路径大小写折叠保持不变）。
- 新增 `ConnectionErrorDialog`；`SessionGateList` 增加 `phase()`。
- 测试：新增 `session-ssh-target`、`session-operations-panel`、`connect-host-feedback`、`workspace-panel-connections` 四组用例；`session-connect-gate` 增补「pending → ready 只探测当前 SSH 会话」回归。全量 47 个测试文件、428 通过 / 3 跳过。

### 文档

- README（中/英）重写：声明已适配最新版 DSH `0.1.5`；突出「对插件零改动的远端能力」「一套通用底座适配所有插件」「会话即服务器」「安全默认值」等优势；移除历史开发线叙述与限制性说明。
- 新增 [`packages/dsh-hardssh/SKILLS.md`](./packages/dsh-hardssh/SKILLS.md)：写给 agent 的插件适配手册（判定命令 → 接口对照表 → 可照抄代码 → 自检清单 → 禁止事项）；README 中给出「让 agent 直接读取 skills 完成适配」的指引。

## v0.2.0 一并包含（此前记录为未发布）

代码审查整改（C-02 / C-04 / A-05 / B-14 客户端侧 / D-05 / D-08）：让文档与实现一致，并收敛重复的传输层。

- **界面入口迁移到标准插件扩展点（适配 dsh 0.1.5 新 GUI）**：旧版的两处界面靠 DOM 注入（`[data-pane="sidebar"]` 插入入口行、`[data-pane="conversation"]` 塞入面板 + CSS 藏显），而 0.1.5 的 AppFrame 只输出 `data-sidebar-collapsed` / `data-rightbar-*` / `data-dragging`，`data-pane` 已不存在——两处界面在新内核上**静默失效**。现已全部改为公开槽位注册：
  - **SSH 工作区管理 → 左侧全局入口 + 中央面板**：`sidebar.panellist` 注册入口行（其 `id` 同时是 `main` 槽的 key），`main` 注册面板正文。行的按钮、标签与选中高亮由侧栏 shell 渲染；选中即切换中央列，切回会话即关闭面板。会话头部的「SSH 工作区」按钮与其下拉浮层**已删除**（功能并入该面板）。
  - **SSH 运维 → 右侧栏 page 类型 Tab**：`ctx.sidebarRightTabs.register({ id, kind, title, guide })` 注册类型，`sidebar.right.pane.tab` 注册正文，`sidebar.right.pane.tab.title` 注册标签文字。不声明 `patterns`（page 类型），只按 kind 打开，入口是右侧栏标签条的「+」与引导页——插件不强制展开右侧栏。Tab 实例按会话作用域，因此不自动打开。
  - 内部子标签由五个收敛为四个（**终端 / 传输 / 隧道 / 集群**）：主机 CRUD 归入左侧全局面板，不再在右侧重复。
  - **删除的 DOM 注入层**：`src/client/ssh/mount.tsx`、`src/client/ssh/sidebar-entry.ts`、`src/client/ssh/panel/controller.ts`、`src/client/manager-button.tsx`；`panel.module.css` 移除会话栏接管与入口行规则。
  - **顺带清理的两个同类死代码**：`workspace-badges.ts`（侧栏工作区行的远端徽章与悬停路径改写）与 `workspace-gate.ts`（点击工作区行前的连接门）同样依赖 `[class*="projectRow"]` 这类**非契约的选择器**，在新内核上无法可靠修复（内核不提供行装饰槽位，工作区列表 DOM 也无稳定属性）。徽章整块删除；连接门中仍被目录流使用的 `connectHost`（探测 + 主机指纹 TOFU / 会话密码弹窗）提取为 `src/client/connect-host.ts` 保留，非交互失败只写 console。路由安全本身由 host 侧按 cwd 判定，不受影响。
  - **接口包基线对齐**：`@deepseek-ai/dsh-client-ui-{slots,layout,sidebar,sidebar-right,workspace,conversation,settings}` 由 `0.1.2-alpha.3` 升到 `0.1.5-rc.1`（新槽位/新服务的类型只在这些版本里存在）。客户端对这些包全部是 type-only import，因此这次升级只影响编译期，浏览器产物运行时不加载它们。

- **代码审查缺陷修复（HSSH-01～21）**：按逐条裁决修复审查报告确认的问题。
  - **数据与删除边界**：迁移完成状态改为**原子持久化的 cutover marker**，不再靠「generic 中是否有 SSH 记录 / 内容是否相同」猜测（HSSH-01）；SSH 专用 CRUD 在 mutation 前校验 `provider.id === 'ssh'`，不再能改名/删除其他 provider 的工作区（HSSH-02）；删除工作区改为**先注销宿主 sidebar、再删台账**，注销失败时原 `id`/`anchor` 完整保留，不再生成新身份的「假回滚」（HSSH-03）。
  - **远端破坏面**：`rm` 在同一 SFTP 会话内先 lstat 叶子（symlink 只 unlink 链接），仅对递归目录做 canonical 化并在任何 `readdir`/`unlink` 之前拒绝等价于根目录的路径（`/`、`/.`、`/tmp/..`）（HSSH-05）。
  - **资源与并发**：WebSocket 终端帧严格运行时校验，非法帧只关闭该 socket 且整个回调是 no-throw 边界（HSSH-06）；Vault 的 `unlock`/`rekey`/`store`/`remove` 在单实例内统一串行，消除并发首次解锁与 KDF 窗口内的凭据丢失（HSSH-07）；sidebar 连接门精确移除已注册的 capture handler，重挂不再残留旧 alias 闭包（HSSH-08）；隧道正常短连接的 socket 从登记表移除，传输失败时立即幂等释放 lease（HSSH-09 / HSSH-10）；`invalidate(drain)` 允许旧 draining generation 与新 active generation 并存，配置更新不再必然失败（HSSH-20）。
  - **会话与传输**：显式 `aliases` 批量执行前整批拒绝未知 alias，不再静默丢弃（HSSH-12）；SFTP 读写在有进展时重置真正的 idle deadline，移除整文件绝对时限（HSSH-14）；传输贯通 `AbortSignal`（客户端 → 路由 → engine），上传改为「远端 partial → commit frame → rename」并在提交点后区分 `RESULT_UNKNOWN`，断开连接/组件卸载都会中止远端工作并清理 staging（HSSH-11）；终端在未成功移交 handle 的任何失败路径上关闭独占会话，`workspace root` 校验前移到打开 shell 之前（HSSH-15）；终端 ready 前输入做有界缓冲、resize 只保留最新，客户端 finalize 幂等保证 `onExit` 只回调一次（HSSH-17）。
  - **客户端时序**：目录流（宿主列表 / 目录浏览 / 目录选择 / 创建）与工作区管理器各数据源改为「只有最新请求可提交」，浏览期间禁用所有会改变路径的入口（HSSH-16）。
  - **语义与可移植性**：`SwitchFileSystem.sandboxMode` 保守返回 `undefined`，不再把本地沙箱模式当成所有 world 的默认值（HSSH-19）；真实 sshd 集成用例改为 capability skip，`~` 展开与 0600 权限断言按平台处理，Windows 上不再出现虚假红灯（HSSH-21）。
  - **未采纳**：`proxyJump` 递归展开（HSSH-13）——现有协议把 `proxyJump` 定义为目标自带的有序扁平链，递归展开会改变既有配置语义，属功能扩张而非缺陷修复。
- **已知缺口（本次未修复，单独开卡）**：generic 路径的 `workspace.process`（`SshSubprocessRuntime`）对 `spec.cwd` 不做 root 收敛——`remote-process.ts` 的 `resolveRemoteCwd()` 对任何 `/` 开头的 cwd 直接返回，`remote-subprocess.ts` 的 `spawn()` 也不再校验。这是既有行为（被删除的 `SshWorkspaceProcess.exec()` 曾有 canonical 收敛，但在生产装配中从未被使用），不是本次整改引入的回归；文档未把它描述为受 root 约束。

- **运行时收缩收尾（HSSH-04 / HSSH-18 / HSSH-22）**：删除全部已无生产调用者的兼容层，工作区运行时只保留唯一一套 generic 实现。
  - **删除的文件**：`src/remote-runner.ts`（`RemoteWorkspaceRunner` 兼容桥）、`src/seam-state.ts`（`WorkspaceSeamState`）。
  - **删除的类/接口**：`SshWorkspaceLedger`（旧 SSH 台账类；`src/ledger.ts` 只保留 `anchorRoot` / `anchorPathFor` / `ledgerPath` / `defaultTitle` / `normalizeRemoteRoot` / `normalizeAnchorPath` / `isPathUnderAnchor` / `mustRefuseUnreadyRouting` 等仍被使用的路径 helper）、`RemoteBackend`、`LedgerWorkspaceFileService`、`WorkspaceBackend`、`WorkspaceFileService`、`WorkspaceFileContext`、`SshWorkspaceFileSystem` / `SshWorkspaceProcess`（无 cordis context 的降级实现）、`WorkspaceCore.fromSshRecord` / `sshRecordToWorkspaceRecord` / `export type { SshWorkspaceLedger }`。
  - **收紧的签名**：`createSshWorkspaceProvider(engine, context)` 与 `registerBuiltinProviders(registry, deps, context)` 的 `context` 改为**必需**；`workspace.fs` / `workspace.process` 一律交付正式 DSH `SshFileSystem` / `SshSubprocessRuntime`（不再有第二套降级实现）。
  - **不再有 `runtimeMode`**：删除 `runtimeMode` 配置项与 `DSH_HARDSSH_RUNTIME_MODE` 环境变量以及 legacy 装配分支。generic 运行时是唯一实现。
  - **永久 cutover marker（HSSH-01）**：`bootstrapGenericWorkspaceCore` + migration report 保留。运行时只在**无有效 marker** 时做一次 legacy→generic 导入；导入成功后启动绝不再读冻结的 legacy 源、绝不按内容猜测、绝不重新 merge。
  - **回滚改为独立离线工具**：generic→legacy 的应急导出是独立脚本 `scripts/export-legacy-workspaces.mjs`（`pnpm workspace:export-legacy` / bin `dsh-hardssh-export-legacy`），不在插件进程内、不参与运行时装配、需显式 `--apply` 且留备份。
  - **测试覆盖不丢**：被删类的断言迁移到正式路径——runner 用例改为 `WorkspaceCore.openByAnchor()` + `workspace.fs` capability 集成用例；`RemoteBackend` / `SshWorkspaceLedger` / `WorkspaceSeamState` 的用例迁移到 generic router/seam（含「已删除工作区后 cwd 与陈旧 namespace 一律 fail closed」与 unready 锚点门禁）；lexical/canonical confinement 断言迁移到使用正式 `Context` 的 `SshFileSystem` / `SshSubprocessRuntime`。
- **配置单一来源（C-04）**：`secretStorage` 以插件配置为唯一来源——Vault 与主机存储按它在插件加载时构造一次。`dsh-ssh` 设置命名空间的同名项**不会**切换存储模式（其值被忽略）；两者不一致时，插件在启动及每次设置变更后打印明确警告，指出请求值、当前实际运行的模式，并说明应改插件配置后重载插件（重启 `dsh web`），不再静默假装已生效。
- **客户端传输层统一（A-05 / B-14 客户端侧）**：客户端只保留一套 HTTP 传输层（`src/client-http.ts` 的 `HttpApiError` + `readJson`），工作区客户端与 SSH 客户端共用；`SshApiError` 是同一个类的别名（既有 `instanceof` 判断继续有效），`WorkspaceApiError` 为其子类。错误对象始终携带 HTTP 状态与解析后的响应体：`code` / `secret` / `hostKeyFingerprint` / `hostKeyMismatch` / `remaining` / `retryAfterMs`。上传/下载此前自拼错误字符串、丢弃结构化字段的问题一并修复：这两条路径的失败现在抛出同形状的类型化错误，认证 / TOFU 失败可以触发 GUI 交互弹窗；非 JSON（如网关 HTML）错误体不再把原文当作消息。
- **公共底座入口（C-02）**：新增真实构建入口 `src/base/index.ts` → `lib/base/index.js`，并在 `package.json` exports 中提供 `./base`（`./workspace` 保留为类型面）。README 不再把底座描述为“已可稳定复用”。
- **文档对齐实现（D-05 / D-08）**：README（中文/英文）新增「当前状态」说明——通用 WorkspaceCore/台账是**唯一**的工作区运行时，旧 SSH 台账仅在首次启动、尚无 cutover marker 时作为一次性导入来源（不存在 `runtimeMode` / `DSH_HARDSSH_RUNTIME_MODE` / legacy 回退路径，回滚用独立离线导出脚本）；`workspace.fs` 的 version 检查是 **best-effort**（进程内按 target 写锁 + 版本比较，同进程串行化并拒绝陈旧版本，**不是远端原子 CAS**，跨进程/跨机器并发写无法原子仲裁）；通用底座 API 标记为**实验性**。`enabled` 改为描述其真实作用（只控制本插件挂载的 SSH 工作区路由、`remote_*` 工具与提示段落），不再称为“插件总开关”。

## v0.1.3 — 2026-09-04

市场收录修复：npm `repository` 字段补上 monorepo 子包映射（`directory: packages/dsh-hardssh`、
url 按 npm 规范写作 `git+https://…`），使 npm 映射探测能把发布包指回被收录的仓库子路径，
站点不再回退到会启动失败的 github 源码安装。功能与 v0.1.2-alpha 一致。

## v0.1.2-alpha — 2026-09-02（开发线）

面向市场发布准备：npm 仓库关联（`repository`/`homepage`）补全；peer 依赖放宽为全版本
dsh 内核兼容（`@deepseek-ai/dsh-*` → `*`）。功能与 v0.1.2 一致，另含：
README 界面预览与「实现原理（seam 替换）」说明、连接门弹窗可重复唤起修复、
工作区悬停显示远端目录、dsh 原生风格 UI。

## v0.1.2 — 2026-09-02

从 `dsh-sshworkspaces` 元项目拆分为独立插件后的首个版本，适配最新版Deepseek Harness（0.1.2-alpha.3）。

- **拆分独立**：包名 `@tiphareth/dsh-hardssh`，独立 pnpm workspace，独立 `typecheck` / `build` / `test`。
- **更通用的底座**：抽象出通用工作区底座（WorkspaceLedger / WorkspaceProvider / Registry / Router / WFS 切换）。**事后更正**：本条发布时只代表抽象层已就位——生产路由当时仍由旧 SSH 台账承担；通用台账接管生产路由与公共 `./base` 入口见「未发布」一节。**再更正（收尾）**：通用台账现在、且是唯一的工作区运行时，旧 SSH 台账类与其回退装配（`SshWorkspaceLedger` / `WorkspaceSeamState` / `runtimeMode` / compat runner）已全部删除。
- **新增安全措施**：
  - VSCode Remote-SSH 式凭据策略（`secretStorage`：默认 `none` 密码不落盘，可选 `vault` 加密存储）；
  - 会话级密码表（连接 / 浏览目录时弹窗输入一次，会话内复用，进程退出即清空）；
  - 主机密钥 TOFU + 指纹确认框（防中间人）。
- **UI 优化**：SSH 面板与工作区管理器（主机增删改查、连接状态徽章、点击连接门、远端目录悬停提示、DeepSeek 风格视觉、弹窗自适应高度）。
