# dsh-hardssh

[![version](https://img.shields.io/badge/version-0.3.0--alpha-4D6BFE)](CHANGELOG.md)
[![dsh](https://img.shields.io/badge/dsh-0.4.0--rc.2-7a3ef3)](https://github.com/deepseek-ai/deepseek-harness)
[![license](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

**中文** · [English](./README.en.md)

**【DeepSeek Harness (DSH) 的 SSH 工作区 + SSH 运维插件】** · 已适配 DSH **0.4.0-rc.2**（`>=0.4.0-rc.2`，Cordis 4.3），**含官方桌面版（Electron）**

把服务器上的任意目录变成 **SSH 工作区**：绑定后，该会话里的文件读写与命令执行**透明地运行在远端主机**，
你和 agent 都像在操作本机一样工作——同时提供完整的 SSH 运维面板（终端、传输、隧道、命令）。

<!-- TODO(human): 替换为脱敏后的 0.4.0 UI 截图（旧截图含真实别名/旧版界面，已从仓库移除）。 -->

## 核心优势

### 1. 对插件是「零改动」的远端能力

这是本插件与其他 SSH 方案最本质的区别：**不修改官方内核，只替换 DSH 的服务 seam。**

`cordis.patch.yml` 把部署自带的 `fs-sandbox` / `subprocess` 两行禁用，改由本插件提供路由门面。
因此**任何通过标准 `ctx.fs` / `ctx.subprocess` 接口工作的插件**，在 SSH 工作区会话里都自动运行在远端主机上——
不需要该插件写一行 SSH 代码，也不需要它知道远端的存在。

> 换句话说：**你已有的插件生态，开箱即可在服务器上跑。**

**`glob` / `grep` 也包含在内——通过「工作区搜索桥」。** 官方 `dsh-tool-fs-search` 会用本机绝对路径 spawn 打包的
ripgrep，本机工具读不到服务器上的工作区。现在这条 spawn 不再被拒绝（0.2.5 之前的行为），而是由 subprocess seam 交给
绑定的主机来回答：宿主机有 ripgrep 就**在服务器上执行同一条 argv**；没有则由搜索阶梯代答，并把结果投影回 ripgrep 自己的
输出形状（`--files` 列表 / `rg --json` 匹配记录），原生工具层原样格式化。路径是工作区根下的 POSIX 路径，`path` 参数超出
工作区根会被拒绝。需要正则语法与显式预算、或宿主机没有可用正则引擎时，仍用 `remote_search`。同理，`pwsh` / `powershell` / `cmd`
是客户端原生二进制，在本机执行。远端文件读写与命令执行（`read` / `write` / `edit` / `bash`）走的是已替换的 seam，**在远端生效**。

### 2. 通用工作区底座：单账本 + 共享 world pool

工作区能力没有焊死在 SSH 上。当前实现收敛为：

```
WorkspaceLedger（唯一持久化账本）
              + WorkspaceWorldPool（SSH fs/subprocess/search world 缓存，host 内部）
              + ctx.workspaceRuntime（公开 WorkspaceRuntimeService / WorkspaceTarget）
              + ctx.fs / ctx.subprocess（切换门面）
```

- **SSH 是当前内置的远端 backend**；本地工作区不写入账本，直接由 `WorkspaceTarget` 包装本地 `SandboxedFileSystem` / `LocalSubprocessRuntime`。
- **唯一运行时**：seam 路由、工作区 CRUD、`remote_*` 工具、主机删除守卫和 `ctx.workspaceRuntime` 全部共享同一个账本与 world pool。
- **公共 SDK**：第三方插件使用 `@tiphareth/dsh-hardssh/runtime` 的 `WorkspaceRuntimeService` / `WorkspaceTarget` / `WorkspaceEntry`；旧的 `./workspace`、`./base`、`ctx.workspaceCore` 和 `WorkspaceProvider` 已移除。自定义后端可通过 `registerBackend()` 接入 `RuntimeBackend`。
- **迁移提示**：仍在使用 `ctx.workspaceCore` / `@tiphareth/dsh-hardssh/workspace` 的下游插件（如 `dsh-workbench`）需迁移到 `ctx.workspaceRuntime` / `@tiphareth/dsh-hardssh/runtime`。

### 3. 少数插件只需改几处接口——有给 agent 的适配手册

绝大多数插件走 seam 就是零改动。**少数自带文件/进程抽象、或自建「本地/远端」状态的插件**，
只需要把对应接口换成通用底座里的等价物，典型就是这几处：

| 插件里现在的东西 | 换成 |
|---|---|
| 直接 `node:fs` / `node:child_process` | `ctx.fs`（DSH FileSystem）/ `ctx.subprocess`（SubprocessRuntime） |
| 自建的 path→远端映射、「remote 模式」布尔量 | `ctx.workspaceRuntime.matchAnchor()` / `resolveTarget()` |
| 自建的 workspace 句柄类型 | `WorkspaceRuntimeService` / `WorkspaceTarget` / `WorkspaceEntry`（`@tiphareth/dsh-hardssh/runtime`） |
| 自建的文件/进程适配器 | `target.fsPromises()` / `target.childProcess()` / `target.transfer.stageToLocalTemp()` / `target.network.forwardPort()` |
| 客户端自建的 local/remote 全局开关 | `ctx.sessions.list`（`current` + `byId[id].cwd`）+ 工作区快照的最长锚点匹配 |

**让 agent 直接读 [packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md) 即可完成适配**：
那是一份写给 agent 的执行手册，包含判定命令、接口对照表、可照抄的代码片段与自检清单。

### 4. 会话即服务器：操作台不会指错机器

右侧栏 SSH 操作台的目标**强制取自当前会话所在的 SSH 工作区**，没有服务器下拉框：

- 切到哪个 SSH 会话，终端 / 传输 / 隧道 / 命令就打向哪台服务器；
- 本地工作区会话下，操作台以模糊蒙版禁用并说明原因，而不是让你误操作到本机；
- 启动/刷新**只连接当前会话的服务器**，历史会话不会被扫一遍；
- 连接失败会弹出明确的错误对话框（用户主动取消密码/指纹输入不算失败）。

### 5. 安全默认值（VSCode Remote-SSH 式）

- 密码 / 密钥口令默认**不落盘**（`secretStorage: none`），首次连接输入一次、**在本次运行（进程）内复用**：空闲不再回收连接，睡眠/网络抖动导致的断线会静默重连；只有进程退出、认证被拒或主机配置变更后才需要重新输入；
- 需要无人值守时可显式启用 `vault`（AES-256-GCM + scrypt）加密存储；
- 点「连接」后工作区徽章显示**连接中**指示；密码错误 / 认证拒绝 / 断联会**立即重开密码框并显示具体 SSH 原因**（不是笼统的失败提示）；
- 主机密钥 TOFU：首次连接弹指纹确认，密钥变更立即告警；
- 远端路径强收敛：`WorkspaceTarget.fs` 负责 root 约束，相对路径禁止 `..`，符号链接逃逸 fail closed；
- **可选的每主机命令守卫**：给某台主机配一组「禁止命令」，agent 尝试执行时会被拦下并给出你写的提示（例如「登录节点禁止计算，请用 srun/sbatch 提交」）。默认**不拦截**任何主机，详见下文「[主机命令守卫](#主机命令守卫可选)」。

## 特性

- **SSH 工作区**：任意 `user@host` 的目录即可成为工作区。绑定的会话透明远端路由；侧边栏工作区带服务器标识（已连接 / 未连接，悬停显示远端目录）。
- **SSH 运维（跟随会话）**：Web 终端（xterm + WebSocket PTY）、SFTP 上传下载、本地端口转发（访问内网数据库/服务）、当前服务器的远端命令。
- **主机管理**：左侧「SSH 工作区」面板按服务器分组列出全部主机与工作区，带已连接 / 未连接徽章，支持增删改查；`~/.ssh/config` 会被**实时读取**（`Host` / `HostName` / `Port` / `User` / `IdentityFile` / `ProxyJump`），**无需导入**，插件从不改写该文件（同名主机以插件存储的编辑为准）。
- **密钥优先认证**：连接顺序固定为 **key → agent → password**。显式 `IdentityFile` 优先，其次自动尝试 `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa` / `id_dsa`，再走 agent（`SSH_AUTH_SOCK`，Windows 上还支持 OpenSSH 的命名管道 `\\.\pipe\openssh-ssh-agent`），以上都不可用时才询问密码——**有可用 key 就不会弹密码**。
- **命令守卫（按主机可选）**：每台主机可配置「禁止命令」（正则 + 命令名，自动解包 `bash -c` / `sudo` / 绝对路径），agent 在 `ssh_exec` / `ssh_cluster` / `bash` 里尝试执行时被拦下并显示你写的提示；也可在编辑服务器的对话框里直接填。默认不拦截。
- **远端地址显示**：SSH 工作区的「工作区文件」面板、侧边栏工作区行的**原生悬停卡片**都显示**远端真实路径**（本地锚点目录只是路由占位，不暴露给用户；悬停卡片是改写原生内容，不会额外叠加第二个提示）。
- **Agent 工具**：`ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download` / `ssh_tunnel` / `ssh_cluster`，以及远端工作区工具 `remote_status` / `remote_ls` / `remote_search`（远端检索：正则语法、显式预算，以及宿主机没有可用正则引擎时的明确报错；`glob` / `grep` 已能直接查远端，见上文）。
- **多主机**：任意数量主机（`host` / `port` / `user` + 私钥、密码或 `SSH_AUTH_SOCK` agent），密码免提交、连接时输入；跨主机并发命令用 `ssh_cluster`。
- **不修改官方内核**：只作为普通插件挂载（目录流、左侧全局入口行、右侧栏 Tab），`dsh-workspace` 内核原样工作。

## 安装

当前版本 **`0.3.0-alpha`**（预发布；稳定版 dist-tag 以 npm 为准）：

```sh
# 安装本版（0.3.0-alpha 是预发布，必须显式指定版本）
dsh plugin --profile web add @tiphareth/dsh-hardssh@0.3.0-alpha
```

开发/迭代用本机源码或本地 tarball：

```sh
# 源码链接（改码后重建 lib/ 并重启 dsh 即生效，无需重新打包）
dsh plugin --profile web add link:</path/to/dsh-hardssh>/packages/dsh-hardssh

# 或先打包，再安装 tarball
pnpm --filter @tiphareth/dsh-hardssh pack --pack-destination dist
dsh plugin --profile web add </path/to/dsh-hardssh>/dist/tiphareth-dsh-hardssh-0.3.0-alpha.tgz
```

手工方式：把包加入 profile 的 `dependencies`（`file:...` 指向 tarball）与
`dsh.profile.bundles` 列表，重启 `dsh` 生效。

### 桌面版（Electron）dsh

官方桌面版**可以正常加载本插件**（0.4.0-rc.2 实测：插件激活、`/api/dsh-ssh/*` 与 `/api/dsh-hardssh/*` 路由、工作区注册进官方 `ctx.workspace` 均正常）。但它的 profile 有两条特殊规则，装法与其他版本不同：

1. **普通 CLI 不能管理桌面版的 `desktop` profile**——`dsh plugin --profile desktop …` 会被直接拒绝：
   ```
   error: profile "desktop" is managed exclusively by the Electron application
   ```
   这是写死的名字判断。真正有权管理它的是**桌面版自带的 CLI**（以 `manageDesktopProfile: true` 运行，并用应用内置的 Node/pnpm）。两种调用方式：
   - 菜单栏 →「Manage dsh command」把自带命令装到 PATH，然后正常 `dsh plugin --profile desktop …`；
   - 或直接调用应用里的那份：`<安装目录>\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add link:<repo>/packages/dsh-hardssh`。

2. **不要在应用运行中"启用"插件**——桌面版插件管理器的启用走**进程内热重载**，而 DSH 当前存在一个已知的重载缺陷（被替换的旧代际没有 dispose，进程级注册表里仍留着上一代的注册），会以
   `session-controller … file-upload: Agent resolver is already registered` 失败并回滚，表现为「启用失败」、随后新建会话报 `active Service "sessionController" is unavailable`。
   **正确做法：完全退出桌面版 → 安装（改 `package.json` 的 `dependencies` 与 `dsh.profile.bundles`，在 profile 目录跑 `pnpm install`，或用上面那条自带 CLI 命令）→ 再启动。**冷启动应用补丁是正常的路径。
   一旦插件名已经在 `dsh.profile.bundles` 里，之后在应用内停用/启用会走「需要重启」分支，不会再触发这个问题。

> **新手最容易踩的一步：安装 ≠ 启用。** 插件管理器安装时只写 profile 的 `dependencies`，**不会**写 `dsh.profile.bundles`；关闭对话框且没有点「立即启用」时，插件处于「已安装、未启用」——界面没有 SSH 入口、`ssh_*` / `remote_*` 工具也不存在。由于上面的热重载缺陷，推荐路径仍是：完全退出应用 → 在 profile 的 `package.json` 里把 `@tiphareth/dsh-hardssh` 加入 `dsh.profile.bundles`（并确认 `dependencies` 已有它）→ 启动。装完可看侧边栏有没有 SSH 入口，或请求 `GET /api/dsh-ssh/health` 确认。

> 已知边界：桌面版自带 dsh 的版本号即应用内置的核心版本（本次实测 `0.4.0-rc.2`，以应用发布为准）；插件声明 `>=0.4.0-rc.2`，旧 0.1.x/0.2.x 线不再支持。

NPM 包页面：https://www.npmjs.com/package/@tiphareth/dsh-hardssh

> seam 替换机制见上文「核心优势 1」：它把「内核版本适配」压缩成很薄的一层，但**并不是零**——
> 插件仍静态依赖 DSH 的公共契约，因此声明了明确的支持区间，见下表。

## 兼容性

| 插件版本 | 已验证 DSH | Node | 远端主机 |
|---|---|---|---|
| `0.3.0-alpha`（当前） | **`0.4.0-rc.2`（桌面版 Electron 实测；`>=0.4.0-rc.2`，Cordis 4.3）** | `^22.19.0 \|\| >=24.0.0` | POSIX（GNU 工具链实测：CentOS/RHEL；BSD/BusyBox 缺 GNU 参数时自动退回 SFTP，功能受限但可用） |
| `0.2.x`（历史版本） | 旧 0.1.x/0.2.x 线已不受 `0.3.0-alpha` 支持；历史兼容集与实测记录保留在 `compat/` | — | — |

> `0.3.0-alpha` 起只面向 DSH 0.4 线：`0.4.0-rc.2` 是当前已验证运行时（Cordis 4.3 的 `Context.root` symbol、FileSystem 的 6 个新方法、`SettingsForms`、显式 route auth、两个新的 directoryFlow 槽位）；旧 `0.1.x`/`0.2.x` 兼容集仅作为历史记录保留，见 `compat/README.md`。

- **内核侧契约**：插件实际使用的运行时导出（`FileSystem`/`FsError`/`SubprocessRuntime`/`SandboxedFileSystem`/`defineTool` 等）都由 `src/runtime/compat-contract.ts` 列明，并在测试里逐个 import 校验；`peerDependencies` 不再使用无边界 `"*"`。
- **可选集成**：`settings` / `systemPrompt` / `webServer` / 客户端 slot 缺失时**降级而不是失败**——插件照常加载，只是少了对应界面。
- **可见状态**：`GET /api/dsh-ssh/health` 返回各功能面（SSH 工具、工作区运行时、文件路由、命令路由）的 `ready/degraded/failed`；非 ready 时工作区面板顶部会显示横幅说明原因。
- **seam 失败不会拖垮宿主**：工作区运行时初始化失败时，替换行仍挂载本地后端（本机读写与命令继续可用），管理锚点窗口继续 fail closed；`ssh_*` 运维能力独立存活。
- **远端路径规范化不依赖 GNU 工具**：远端 `SshFileSystem` 的路径解析改走协议级 SFTP `realpath`（缺失叶子按「最近已存在祖先 + 后缀」逐级解析），不再执行 `realpath -mz … | base64 -w0`，BSD/macOS、BusyBox 主机不会仅因缺少 GNU `realpath -m/-z` 就整条路径解析失败。
- **远端搜索按实测能力分三级**：连接建立后探测一次该主机能用什么（`rg`、`find -printf`/`-mmin`、`grep -Z`/`--exclude-dir`、`mktemp`，**不猜 `uname`**），内容检索走 `rg` → POSIX `grep` → **SFTP 遍历**兜底，文件名/glob 走 POSIX `find` → SFTP 兜底；SFTP 兜底不执行任何远端命令，带深度/条数/字节预算并跳过 `.git`、`node_modules` 与符号链接目录。`remote_search` 支持 `syntax="fixed"`（默认）或 `"regex"`，正则需要主机有 `rg` 或 GNU `grep`，否则明确报错。

## 快速开始

1. **添加主机**：`~/.ssh/config` 里已有的主机会**自动出现在列表里**，无需导入；也可以在左侧「SSH 工作区」面板 → 新建服务器，填别名/主机/端口/用户名——**密码可留空**（有 key/agent 时直接直连，否则首次使用时再输入密码）。
2. **添加 SSH 工作区**：侧边栏「添加工作区」→ SSH 工作区 → 选服务器 → 浏览远端目录（首次会自动弹出连接：未信任则先确认主机指纹；有可用 key 时不询问密码）→ 命名创建。
3. **开始操作**：在这个工作区的会话里读写文件、运行命令即是远端执行；左侧面板出现远端目录标识与连接徽章。
4. **SSH 运维**：切到该 SSH 工作区的会话，右侧栏标签条「+」→ SSH（或右侧栏引导页入口）打开操作台——终端 / 传输 / 隧道 / 命令都自动作用于**当前会话所在的服务器**。

## 配置

| Key | Type | Default | 含义 |
| --- | --- | --- | --- |
| `announceToAgent` | boolean | `true` | 是否向 agent 注入 SSH 系统提示与工具引导 |
| `enabled` | boolean | `true` | **SSH 工作区界面开关**（不是插件总开关）。只控制本插件挂载的 SSH 工作区界面与工具：`/api/dsh-hardssh` 工作区 CRUD 路由、`remote_*` 工作区工具、工作区提示段落。SSH 运维能力（主机管理、`ssh_*` 工具、`/api/dsh-ssh`、Web 终端）由 `dsh-ssh` 设置命名空间的 `enabled` 单独控制；共享 engine/主机存储、fs/subprocess 路由 seam 与连接池不受它影响。 |
| `secretStorage` | enum | `none` | 凭据策略：`none` = 密码不落盘、连接时输入（VSCode Remote-SSH 式）；`vault` = 加密存储（供无人值守 agent）。**唯一来源是这里的插件配置**：Vault 与主机存储在插件加载时按它构造一次，因此改动后需重载插件/重启 `dsh web` 才生效。 |
| `vaultAutoUnlock` | enum | `off` | 是否允许 Vault 在插件加载时用 `DSH_CREDENTIAL_PASSWORD` 环境变量**自动解锁**：`off`（默认，需手动输入主密码）或 `env`（无人值守场景显式开启）。该变量对同用户的任何进程可见，因此默认关闭。仅 `secretStorage: vault` 时相关。 |
| `connectTimeoutMs` | number | `30000` | SSH 握手/连接阶段的总预算（毫秒）。首次连接远端（DNS + TCP + KEX + 认证 + ProxyJump）很容易超过旧的 15s，表现为「首次连接超时」；调大可适配慢链路。范围钳制在 5s–10min。 |
| `probeTimeoutMs` | number | `20000` | 连通性探针（`true`）预算（毫秒）：GUI 的连接闸门与 `POST /api/dsh-ssh/test` 用它。高延迟主机上这一步决定工作区是否可用。范围钳制在 5s–10min。 |
| `idleTimeoutMs` | number | `0` | 连接空闲多久后回收（毫秒）。**`0` = 永不回收（默认）**：keepalive 每 15s 维持链路，而回收连接会丢弃内存里的会话密码，导致久不操作后的下一次运行报 `NeedsPasswordError`（还会吞掉当时发出的消息）。设为正值时钳制在 1min–24h；非正数/`NaN` 一律按“永不”处理。 |
| `sftpOpenTimeoutMs` | number | `30000` | 打开一条 SFTP 子系统通道的预算（毫秒）。繁忙的实验室 / NFS/GPFS 主机启动 `sftp-server` 可能超过旧的 15s，报 `SFTP subsystem open timed out after 15000ms` 并让整轮运行失败；现在默认 30s，可按主机调大（钳制 5s–120s）。读操作本来就允许一次重放。 |

示例（`cordis.patch.yml`）：

```yaml
- id: hardssh
  name: dsh-hardssh
  config:
    secretStorage: none   # 或 vault
```

## 主机命令守卫（可选）

**用途**：某些服务器不允许直接跑重活（典型是 Slurm 集群的**登录节点**：只能提交作业，不能就地计算）。给这台主机配一组「禁止命令」后，agent/工具尝试执行会被**拦下并显示你写的提示**，把它引导到正确的提交方式。

**默认不拦截**：没配 `commandPolicy` 的主机行为完全不变。

### 在哪里配

两种等价方式（都写入 `~/.dsh/dsh-ssh.json` 的该主机条目）：

1. **GUI**：左侧「SSH 工作区」→ 该主机行的 ⚙（编辑服务器）→ 三个输入框：
   - 「禁止命令（每行一个正则）」
   - 「禁止命令名称（每行一个，自动解包）」
   - 「豁免命令名称（可选）」+「提示信息（可选）」
   保存即生效（**表单即真值**：清空即移除该主机的拦截）。
2. **直接编辑配置**：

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
    "hint": "本服务器为 slurm 集群的登录节点，不可进行运算；请用 srun/sbatch 提交到计算节点。"
  }
}
```

### 两种规则怎么选

| 字段 | 判定方式 | 能抓到的典型形态 |
|---|---|---|
| `deny`（正则） | 对**整条命令文本**匹配（命令位置锚定） | `python x.py`、`cd /a && python x.py`、`/usr/bin/python3 …` |
| `denyCommands`（命令名） | 先**解包**再比对名字：跳过前置 `FOO=bar`、剥掉包装词（`sudo` / `env` / `time` / `nohup` / `bash -c "…"` 等）、去路径取 basename | `bash -c 'python x.py'`、`sudo -u me python3 …`、`nohup /usr/bin/python3 x.py` |
| `allowCommands` | 上述名字的**例外**（豁免优先） | 某个你允许偶发内联运行的命令名 |

两者可同时用；`srun -p gpu python train.py`、`sbatch run.sh`、`squeue` 这类提交/查询命令**不会被误伤**（`srun`/`sbatch` 不在禁止名单里，且正则锚定命令位置）。

### 拦截发生在哪

- **工具层**：`ssh_exec` / `ssh_cluster` / `bash`——按主机别名或会话所在工作区定位该主机策略；
- **seam 层**：任何经 `ctx.subprocess` 的远端 spawn（含第三方插件直连）对 `argv[0]` 与整行各查一次。

命中时报错形如：

```text
dsh-hardssh: 已阻止在 login-node 上执行该命令（命中该主机的禁止规则 /…/ 或 禁止命令 "python"）。
本服务器为 slurm 集群的登录节点，不可进行运算；请用 srun/sbatch 提交到计算节点。
```

### 诚实边界

这是**护栏（guardrail），不是沙箱**：`$(…)`、base64 解出再跑、脚本内部稍后调用计算命令，都能绕过。它的价值是**防止误用 + 把 agent 引导到提交路径**；真正的硬约束应放在服务器侧（Slurm 分区限额、`pam_slurm_adopt`、PATH 里的 shim）。
另外 `bash` 本身不建议放进 `denyCommands`：它会被当作**包装词**剥壳（这正是能抓到 `bash -c python` 的原因），把它列为禁止名会连 `bash` 工具自身的每个 spawn 一起拦掉。

## 数据位置

- 主机配置：`~/.dsh/dsh-ssh.json`（含每主机的 `commandPolicy` 命令守卫，见上文）
- 通用工作区台账：`~/.dsh/workspaces/index.v1.json`
- 工作区锚点目录：`~/.dsh/workspaces/anchors`
- 主机密钥信任：`~/.dsh/ssh-known-hosts.json`
- `vault` 模式的加密凭据：`~/.dsh/ssh-secrets/dsh-ssh-vault.json`（位于 `~/.dsh` 内，但被 fs seam 在所有派发路径上拒绝访问）
- 终端诊断日志（默认关闭）：设置 `DSH_HARDSSH_DEBUG_TERMINAL=1` 时写入 `~/.dsh/dsh-hardssh-terminal.log`（每次侧边栏终端 spawn 的 `cwd`、清洗前后 argv、路由到 local 还是 remote；只记这些，不记环境变量与凭据）

以上文件按系统权限（0600 / 0700）落盘。

## 开发

```sh
pnpm install
pnpm --filter @tiphareth/dsh-hardssh typecheck   # 类型检查
pnpm test                                        # 测试（默认套件 ~12s；vault 用例已移出）
pnpm test:vault                                  # 只跑 vault 加密用例（~21s，scrypt 故意慢）
pnpm --filter @tiphareth/dsh-hardssh build       # 构建（lib/ 产物）
```

打包部署：`pnpm --filter @tiphareth/dsh-hardssh pack --pack-destination dist`，
将 tarball 装入 profile（`pnpm add file:...`）后重启 `dsh web`。

## FAQ

**`~/.ssh/config` 里加了主机，插件里看不到 / 改了不生效？** —— 插件现在**实时读取**该文件（支持 `Host` / `HostName` / `Port` / `User` / `IdentityFile` / `ProxyJump`），**不需要导入**；但同名主机以插件存储里的编辑为准（GUI 覆盖层；方案 1 迁移后会反转为 config 为准）。`Include` / `Match` / 通配 `Host *` / 多模式 `Host a b` 目前不解析，会被跳过。

**有密钥为什么还弹密码 / 首次连接报 `remote exit code null`？** —— 连接顺序固定为 **key → agent → password**：显式配置的 `keyPath` / `IdentityFile` 若不存在会直接报错（不会静默回退到其他私钥）；仅在未显式指定密钥路径时，才自动探测 `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa` / `id_dsa`，再走 agent；只有都被服务器拒绝、且服务器允许密码时才询问。`0.2.7` 起首次连接的通道抖动会在新连接上**自动重试一次**，并把失败原因区分为「超时 / 通道提前关闭 / 非零退出码」，不会再出现无信息量的 `remote exit code null`。

**在桌面版上点 SSH 工作区的会话，没有弹出登录框** —— 0.2.0 删除了客户端会话列表里的 `current` 字段（客户端会话改为多实例），旧版插件因此在 0.2.0 上永远认为「没有会话被打开」：不弹密码框、右侧操作台也解析不到目标，且不报错。**`0.2.7` 起已适配**（改为按官方语义读列表行上的 `retainedBy.mainView`）。若你装的仍是 `0.2.5` / `0.2.6-alpha`，请升级到 `0.2.7`；临时绕法：左侧「添加工作区」→ SSH → 浏览远端目录，这条路径会正常弹密码框并把凭据放进引擎。

**桌面版里装插件报「启用失败」/ 之后新建会话提示 `sessionController is unavailable`** —— 桌面版插件管理器的「启用」走**进程内热重载**，而 DSH 当前存在已知的重载缺陷（旧代际未 dispose，进程级注册表残留上一代注册）。**不要用应用内的启用开关**：请完全退出应用→安装（见「安装 → 桌面版」）→再启动，冷启动路径正常。重启一次即可清掉半应用状态。

**在 SSH 工作区会话里打开侧边栏终端，开的是本机还是远端？** —— 跟随会话：**SSH 工作区会话里开的是远端 shell**（该世界的 `$SHELL`，读不到则 `/bin/sh`，cwd 为远端根），本机会话里开的是本机 shell。DSH 的侧边栏终端通过 `ctx.subprocess` seam 挑 shell，而那个入口没有 cwd 上下文，所以在 Windows 上它本来会挑出 `cmd.exe` 这类客户端二进制、再被「客户端原生二进制在本机运行」的规则开到**本地锚点占位目录**里——既暴露内部占位路径，又造成"以为在服务器上"的误判；`0.2.7` 起改为按会话世界替换成该世界的登录 shell。**已知代价**：Shell 选择器仍只能列出本机 shell（`resolveExecutable()` 同样没有 cwd 上下文），因此绑定会话里显式选 `pwsh.exe` 会被映射为远端默认 shell，而不是报错。需要远端运维的完整入口（传输、隧道、目标固定跟随会话）仍推荐右侧栏 **SSH 操作台**。

**本机会话的终端默认是 cmd，想换成 PowerShell 7 / 别的 shell？** —— 两条路：① 在终端面板的 Shell 选择器里临时挑（候选内置 `zsh/bash/fish/pwsh/powershell/cmd`）；② 设成默认——在 profile 的 `cordis.patch.yml` 里给终端控制器加 config：

```yaml
- id: terminal-controller
  name: "@deepseek-ai/dsh-api-terminal-controller"
  config:
    shell: { path: pwsh, name: pwsh, args: ["-NoLogo"] }
```

`path` 可以是**裸名字**（由 subprocess provider 走 PATH 解析）或**绝对路径**，但有两条坑：

- **Microsoft Store 版 PowerShell 7 必须写绝对路径**：它不在机器/用户 PATH 上，而 Store 暴露的 App Execution Alias（`%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe`）是 **0 字节重解析点**，会被 provider 判为「不是可执行文件」；此时写裸 `pwsh` 会直接报
  `终端错误：subprocess-local: command "pwsh" was not found on PATH`。绝对路径形如
  `C:\Program Files\WindowsApps\Microsoft.PowerShell_<版本>_x64__8wekyb3d8bbwe\pwsh.exe` —— 注意包目录**带版本号，Store 升级后会失效**。
- **MSI 安装版**（`C:\Program Files\PowerShell\7\pwsh.exe`）安装器会把目录加进机器 PATH，写裸 `pwsh` 即可且不受升级影响——长期推荐这种装法。

> 顺带一个反直觉点：终端控制器是**先用 `resolveExecutable()` 校验 shell、再交给 seam 路由**的，而这个校验固定在本机进行；所以**本机 shell 解析失败时，绑定会话的远端终端也会一起失败**（即使它最终会换成远端 shell）——报错就是上面那条。

> **`0.2.8` 起已从根上修掉**：插件的 `resolveExecutable()` 会先把 `WindowsApps` 别名换成真实可执行文件，解析失败且命令是 shell 名（`pwsh` / `powershell` / `cmd`）时回退到 `Program Files\PowerShell\7\pwsh.exe` → `System32\WindowsPowerShell\v1.0\powershell.exe` → `ComSpec`。所以裸 `pwsh` 也能直接用，上面"必须写绝对路径 / 包目录带版本号"的坑只存在于 `0.2.7` 及更早。排查终端问题时可设置 `DSH_HARDSSH_DEBUG_TERMINAL=1` 开启 `~/.dsh/dsh-hardssh-terminal.log`（默认关闭，仅记录每次 spawn 的 `cwd`、清洗前后 argv、路由到 local 还是 remote）。

**连接时要求输入密码 / 提示“需要密码”** —— 安全默认不保存密码：首次连接、浏览远端目录时会弹窗输入一次，密码只留在内存里，**在本次运行内一直复用**。连接不再因空闲被回收（`idleTimeoutMs` 默认 `0`），电脑睡眠/网络抖动导致的断线会在下一次操作时静默重连并复用该密码；只有进程退出、服务器拒绝该凭据（认证失败）或你修改了主机配置后才需要重新输入。

**主机密钥变化 / 提示可能中间人** —— 服务器重装或轮换密钥：打开该服务器的 SSH 工作区会话时弹出「密钥已变更」对话框，按提示「重置」后重新信任。

**加了服务器但浏览目录失败** —— 确认该主机配置正确；首次浏览会先完成「信任指纹 + 输入密码」，之后即可浏览。

**打开页面时会不会把所有服务器都连一遍** —— 不会。启动/刷新只连接**当前会话**所属的服务器；历史会话不会被扫描。

**连接不上但没有任何提示** —— 会弹出「无法连接服务器」对话框并给出具体原因（网络不可达、认证失败、主机密钥异常等）。若你主动取消了密码框或指纹确认，则不算连接失败。

**右侧「SSH」操作台是灰的 / 打不开** —— 右侧栏 Tab 是每会话独立的：先切换到某个会话，再从右侧栏标签条「+」打开。当前会话是**本地工作区**时操作台保持模糊禁用——它只在 SSH 工作区会话下可用。

**操作台里为什么不能选服务器** —— 设计如此：操作台强制跟随当前会话所在的服务器，避免在同一面板里误操作到别的主机。要换服务器请切换会话。

**密码存哪里** —— 默认不落盘；启用 `secretStorage: vault` 后加密存储于 `~/.dsh/ssh-secrets/dsh-ssh-vault.json`。该目录**就在 `~/.dsh` 里**（`~/.dsh` 是 fs seam 声明的本地根），因此靠的是**显式拒绝**而非位置：`deniedRoots` 在 `resolve` / `lstat` 以及所有按 target 派发的读写路径上都会拒绝访问它，旧路径 `~/.dsh/dsh-ssh-vault.json` 同样被拒绝。诚实地说：以同一用户身份在本机运行的命令（例如客户端 `pwsh`）仍能读到这个文件——真正的保护是**它是加密的**，且环境变量自动解锁默认关闭，需要 `vaultAutoUnlock: env` 显式开启，所以拿到的只是离线的 scrypt 目标而不是可用凭据。

**怎么禁止 agent 在某台服务器上跑计算命令（例如登录节点）** —— 给该主机配 `commandPolicy`：GUI 里点该主机的 ⚙（编辑服务器），填「禁止命令名称」和「提示信息」，保存即生效；或直接编辑 `~/.dsh/dsh-ssh.json`。默认不拦截。详见「[主机命令守卫](#主机命令守卫可选)」——注意它是护栏而非沙箱。

**怎么让别的插件支持 SSH 工作区** —— 大多数插件零改动（走 seam）。少数需要改接口的，让 agent 读 [packages/dsh-hardssh/SKILLS.md](./packages/dsh-hardssh/SKILLS.md) 按手册适配。

## 安全说明

插件持有主机凭据后，agent 可以以你的身份在远端执行命令。请只添加你信任的机器。
默认策略下密码不写入磁盘（仅在会话内存中存在）；主机密钥采用 TOFU 首次信任。
如需无人值守自动化访问密码主机，再显式启用 `vault` 模式并妥善保管主密码。

完整的信任边界、能力清单与静态扫描逐条说明见 [SECURITY.md](./SECURITY.md)。

## 致谢

感谢 **[@Durian](https://github.com/Durian)** 在真实桌面版环境（DSH 0.2.1-rc.x + CentOS 6 远端）中逐一复现并汇报了 0.2.7 的这几个缺陷，并给出了清晰的根因分析与修复方向：

- `ssh_list` 在配置了命令守卫的主机上整条调用失败（`commandPolicy` 未进输出 schema）；
- `timeout -k` 在 coreutils < 8.5 的主机上让远端命令根本无法执行；
- 桌面版"安装 ≠ 启用"的首次使用体验问题；
- 终端被解析到 Windows Store 版 `pwsh.exe` 别名后无法启动。

这些反馈直接形成了 0.2.8 的修复清单。

## License

BSD-3-Clause

## Changelog

见 [CHANGELOG.md](./CHANGELOG.md)。
