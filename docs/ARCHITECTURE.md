# zhiliao-core 架构

适用版本：0.1.0（Node.js 26+）。本文描述仓库当前实现，而不是设想中的目标架构。

## 1. 定位与设计约束

zhiliao-core 是一个可嵌入、可自生长的智能体内核。它负责「想清楚做什么、按什么能力去做、做完记住什么」，把「真正产生外部效果」的部分交给宿主或最小运行时。

几条贯穿全仓库的约束：

- **内核不执行第三方代码。** 内核只声明能力、校验清单、规划任务；可执行扩展的加载、隔离、安装和回收在独立入口 `zhiliao-core/runtime`，主入口不导入它。
- **效果由宿主掌控。** 模型、存储、工具实现、代码工作区、扩展权限策略都由宿主注入或声明；默认最小运行时只是一套宿主实现。
- **能力声明不等于授权。** 统一描述里区分 `declared / installed / available / authorized / verified`，真实状态由宿主覆盖。
- **先最低、最可逆的演化。** 能用更新自我模型或记住一条经验解决的事，不改写能力包，不进代码与发布。
- **证据驱动。** 反思、意图和演化目标必须能追溯到失败、停滞、能力缺口或未知等事实，不接受凭空的「想改变」。
- **持久化可核对。** 格式带版本，写入原子化；未知版本拒绝读取而不是覆盖；迁移先留快照，不认识的字段原样保留。

## 2. 分层与依赖方向

```text
入口        zhiliao-core (库)                 zhiliao-core CLI (dist/cli.js)
                 │                                     │
内核库      ┌────────────────────────────────────────────────────────────┐
            │ 任务内核   AgentSession / ToolRegistry / ContextManager     │
            │ 上下文     Pack / Skills / Memory / Files / Context Bundle  │
            │ 能力层     CapabilityDescriptor → Catalog → TaskPlan        │
            │ 自我层     SelfModel / Perception / Continuity / Reflection  │
            │ 契约       HandContract（工具、技能、上下文、触发器等共用）  │
            └────────────────────────────────────────────────────────────┘
                 │  runtime 依赖内核；内核不依赖 runtime
宿主运行时  zhiliao-core/runtime
            ExtensionRuntime / Sandbox / Policy /
            StandaloneRuntime（常驻服务）/ Supervisor / Growth
```

| 入口 | 用途 |
| --- | --- |
| `zhiliao-core` | 内核 API：会话、工具、记忆、能力层、自我层、代码能力语义、扩展声明类型 |
| `zhiliao-core/runtime` | 默认最小运行时：可执行扩展宿主、常驻服务、监督、模型反思与扩展获取、沙箱与策略 |
| `zhiliao-core/routerplus` | vendored RouterPlus 客户端（连接解析与模型调用），不发布为独立运行时依赖 |
| `zhiliao-core/routerplus/config-file` | RouterPlus 配置文件解析 |
| 可执行文件 `zhiliao-core` | 组装内核与运行时；`init / run / service / supervise / status / ext` |

模型通过 `Model = (messages, tools, signal) => Promise<RouterPlusStreamResult>` 注入，因此测试和宿主都可以替换模型。RouterPlus 源码位于 `src/routerplus/`，上游与提交记录见 `src/routerplus/UPSTREAM.md`；运行时没有第三方 npm 依赖。

## 3. 一次独立任务的生命周期

`run()`（`src/standalone.ts`）是一次最小任务的编排者：

1. **加锁**：在 `ZHILIAO_HOME` 写 `.running`（PID，独占创建）。同一目录一次只允许一个运行进程。
2. **初始化**：`install()` 只补缺失的 `soul.md`、`task.txt`、`pack.json` 和 `workspace/`，不覆盖已有身份与数据。
3. **确定目标**：显式 `goal` 优先，否则读 `task.txt`。无显式目标的任务来源记为 `self`，有目标记为 `user`。
4. **装配能力**：创建 `MemoryManager`、`AgentSession`，`loadPack()` 把 `pack.json` 中的工具与技能注册进 Registry（含 `adapt`）。
5. **宿主接入**：`configure(registry, memory)` 注册宿主的工具与代码能力。
6. **取上下文**：读取 `soul.md`，按目标做一次记忆检索（默认 topK 6），加入工作区 `AGENTS.md` 链与技能文本。
7. **连续自我**：`SelfStateStore` 初始化/读取 `self/state.json`；`PerceptionManager` 收集工具、技能、环境、承诺、意图、演化目标等快照，生成 `SelfModel`。
8. **任务能力计划**：从只读 `CapabilityCatalog` 解析 `TaskCapabilityPlan`；`AgentSession.setCapabilityPlan()` 后，模型只会看到计划内的工具。
9. **回合循环**（默认最多 12 轮）：
   - 重新感知，重写 system 消息（soul + 自我上下文 + 历史记忆 + 项目约定 + 技能文本）；
   - 调用模型；没有工具调用即结束；
   - 一轮超过 16 个工具调用则报错；工具调用顺序执行，结果与失败原因写回消息，并分类记录到自我模型；
   - 调用过 `adapt` 时重新解析能力计划，下一次模型请求即可使用新能力。
10. **收尾**：自驱任务的最终文本按经历写入记忆；记录当前自我模型与恢复点（下一次先重新感知，再继续未完成的承诺或行动）。

`AgentSession`（`src/session.ts`）本身是 `ContextManager` 的子类：

- `request(model, signal, tools?)` 默认把 `capabilityPlan.tools` 中的工具交给模型，没有计划时使用 Registry 全部工具；
- `recordAssistant()` 把助手文本与工具调用记入消息；
- 继承的 `compact()` 提供上下文压缩（阈值、目标 token、保留轮数、可选摘要函数），由宿主决定何时调用。

`ToolRegistry` 负责参数 schema 校验、默认 60 秒超时、默认 4000 字符输出截断与可选输出溢出转存；工具失败以结果返回，不抛出到任务循环。

## 4. 模块职责

| 路径 | 职责 |
| --- | --- |
| `src/session.ts`, `src/context.ts` | 会话、消息、模型请求、上下文压缩 |
| `src/registry.ts`, `src/types.ts` | 工具注册/执行、工具与记忆类型 |
| `src/memory.ts`, `src/files.ts` | 长期记忆、BM25 检索、敏感信息拦截、JSONL 文件存储 |
| `src/pack.ts`, `src/skills.ts` | 初始能力包、内置工具配方、`SKILL.md` 解析与校验 |
| `src/standalone.ts` | 独立任务编排、自我上下文注入、自驱循环 |
| `src/routerplusClient.ts`, `src/modelSupport.ts` | RouterPlus 流式调用与模型能力辅助 |
| `src/capability/*` | 能力描述、目录聚合、任务计划、AGENTS.md、Agent Skills、Agent Plugins、Context Bundle |
| `src/self/*` | 手脚契约、自我模型、感知、连续状态、反思与演化、声明式生长、更新交接、执行者租约 |
| `src/code/*` | 跨宿主代码能力语义：工作区、文件、补丁、变更集、前像与验证；Node 宿主实现 |
| `src/extensions/types.ts` | 扩展清单、记录、权限与 HandContract 校验（内核只声明，不执行） |
| `src/runtime/*` | 可执行扩展运行时、沙箱、权限策略、常驻服务、监督、模型反思器与扩展获取编排 |
| `src/cli.ts` | CLI 组装：配置模型、扩展、代码工作区并启动对应模式 |

## 5. 统一能力层

`src/capability/` 把「当前有哪些能力」与「这个任务允许用哪些能力」分开：

- **`CapabilityDescriptor`**：`id / kind / packageId / origin / version / provides / requires / health / tool / context` 等。`kind` 覆盖 tool、skill、context、trigger、session、surface。
- **`CapabilityCatalog`**：只读聚合。Provider 相互隔离，单个 Provider 抛错只记录 issue，不影响其他来源。新增能力种类只需要新增 Provider。
- **`TaskCapabilityPlan`**：纯数据，包含 `tools / skills / context / triggers / grants / provenance / excluded / revision`。解析器先看 `enabled` 与 `health`，宿主可通过 `select.tool/skill/context/trigger/session` 按身份、权限、只读策略进一步收紧。
- **`AgentSession.setCapabilityPlan()`**：执行侧唯一的落点，让计划真正限制模型可见工具。能力目录本身不执行工具。
- **`AGENTS.md`**：`readAgentsInstructions()` 读取「工作区根 → 目标目录」的链，拒绝越界符号链接；内容只作为上下文，不是更高优先级的安全指令。
- **Agent Skills / Agent Plugins**：`validateAgentSkill()` 按 Agent Skills 规范校验，知了私有字段进入宿主扩展区；`readAgentPlugin()` 只读预览 Agent Plugins 1.1.0 包（Skills + MCP），hooks 只报告不支持，不执行。
- **Context Bundle v1**：`context.json` + 可选 `AGENTS.md` + `skills/` + `knowledge/<id>/source.md|meta.json` + `artifacts/`。读取时校验清单、逐文件 sha256/大小、记录未知文件；默认不覆盖、不导出敏感信息；导出前可扫描疑似密钥，链接改写为包内相对路径或源 URL。它只是包格式，导入后写进资料库、Skills 还是任务上下文由宿主决定。

## 6. 手脚契约与连续自我

### HandContract

`src/self/contract.ts` 定义工具、技能、上下文、触发器、会话、界面共用的契约，版本 1：

- `identity`：id、namespace、name、provider、packageId、origin、version；
- `semantics`：`mode`、`readOnly`、`mutates`、`externalSideEffect`、`previewable`、`reversible`、`safeToRetry`、输入输出、效果跟踪；
- `permissions`：`scopes` 与 `credentials`（凭据只声明名称）；
- `readiness`：`declared / installed / available / authorized / verified`，由宿主按真实事实覆盖；
- `health`、`invocation`（超时、取消、并发、进度、部分结果）、`audit`、`tool`。

执行结果除工具结果外还带有 `ok`、错误码、`effect` 状态（`none / applied / not_applied / unknown`）等，供失败分类与更新恢复判断。

### 自我模型与感知

- `SelfModel` 保存身份、能力、工作区、环境、边界、承诺、意图、演化、任务、待办、预算、健康等；**声明、可用、授权、验证分开记录**。
- `PerceptionManager` 从多个 Provider 聚合观察，Provider 隔离；只运行安全的探测，历史与变化检测用于触发反思。
- `renderSelfContext()` 把当前自我模型渲染成有限长度的上下文，与 `soul.md` 一起进入 system 消息。

### 连续状态

`SelfStateStore`（`src/self/continuity.ts`）负责 `self/state.json`：

- 内容包含身份、承诺、意图、演化记录、学到的技能、记忆引用、自我模型历史、上次完成、恢复点、扩展字段、`revision`；
- 原子写入；读取时按版本迁移，迁移前保存旧快照，并写 `journal.jsonl`；
- 比当前支持版本更新的状态拒绝读取；校验失败不覆盖原文件；
- 不认识的追加字段原样保留，供其他版本/宿主共存。

### 反思、意图与演化阶梯

`src/self/reflection.ts` 基于事实评估触发条件：首次接触、未知/不确定、重复失败、承诺停滞、能力缺口、环境变化、重要行动、更新前后、空闲。每个触发带证据、是否需要模型、严重级别；反思受预算约束（默认最小间隔 30 分钟、每日 12 次上限，由运行时配置覆盖），只记录运行结果，不直接产生外部效果。

演化按最低足够层选择：

1. 修正自我模型 / 更新过期认识；
2. 学会一条记忆、技能或固定做法；
3. 增加或调整声明式工具、技能、能力包（`src/self/growth.ts` 计算差异并校验，宿主持久化）；
4. 编写新的扩展、工具代码或 MCP 服务（`src/self/extension-growth.ts` 形成获取计划）；
5. 修改内核或应用源码；
6. 发布新的软件版本。

演化记录有明确状态机（`proposed → accepted → executing → verifying → succeeded / failed / abandoned`）。默认最小运行时只自动编排第 4 层：作者生成候选文件 → 写入工作区 → 隔离验证 → 安装启用 → 刷新自我模型；第 5、6 层留给宿主的更新与发布流程。

`src/self/handoff.ts` 提供更新交接、未知效果恢复、启动自检与版本槽（current / stable / candidate / quarantined）；`src/self/service.ts` 用执行者租约保证同一身份同一时间只有一个写者。

## 7. 可执行扩展运行时

`src/runtime/extension-runtime.ts` 是扩展的唯一执行入口：

- 读取并校验 `manifest.json`：格式版本未知直接拒绝；拒绝符号链接和越界条目；每个工具声明都是完整 `HandContract`，扩展级权限应覆盖所有工具的必需权限。
- 校验通过后复制到受管目录，版本不可变；初始验证在隔离环境下运行清单声明的只读检查用例。
- 生命周期：安装、启用、停用、卸载、回滚、重启；持久化状态与历史，失败进入 `failed / quarantined` 并记录原因。
- 每个活动扩展在独立 Node 子进程中运行，使用 Node 权限模型限制文件范围、联网与子进程，并限制内存（默认 256 MB）、启动/调用超时、并发（默认 1）与崩溃隔离；`console` / `stdout` 输出转为日志，不进入协议。
- 扩展工具投影成 `CapabilityDescriptor` / `ToolSpec` 后交给内核注册；宿主用真实安装、可用、授权事实覆盖 `readiness`。

权限边界由 `extension-policy.json` 和每次显式批准共同决定：默认只预授权工作区读写与扩展自身数据范围，`autoActivate`、`autoGrow` 默认开启；超出预授权的操作返回 `needs_approval` 并列出缺少范围，不会自行授予。凭据只声明名称，值由宿主在调用时提供，不写进环境或命令行。Node 权限模型无法强制的权限默认拒绝启用（`allowUnenforcedPermissions` 需宿主显式打开）。宿主还可以用 `commandAllowlist` 收窄已授权的命令范围、用 `networkPolicy.domains` / `networkPolicy.proxy` 收窄已授权的网络范围：运行时会生成并在扩展子进程里用 `--import` 预加载策略守卫，在扩展模块加载前包住 `child_process` / `net` 的公开入口；策略从环境变量传入并保存在闭包里，未配置时行为不变。

已知限制：白名单守卫只覆盖 Node 的公开模块入口，不是操作系统级过滤；`--allow-net` / `--allow-child-process` 仍是布尔开关，需要操作系统级隔离时应由宿主提供更强沙箱；第三方 hooks 与任意主进程代码不开放。

## 8. 常驻服务、租约与监督

`StandaloneRuntime`（`src/runtime/service.ts`）把内核、持久化、调度、感知、代码工作区与扩展运行时组合成不依赖桌面窗口的常驻进程：

- 通过 `KernelService` 持有单执行者租约，启动时获取、运行中续租、退出时释放；租约丢失后不应继续写同一身份；
- 按间隔（默认 60 秒）执行一次最小任务 `tick()`，每次把当前启用的扩展工具与代码能力接回 Registry，任务结束/失败都解除挂载；
- `tick()` 之后可执行 `reflectOnce()`：读取触发、检查预算、调用模型反思器、由 `EvolutionManager` 持久化意图与演化记录；
- `processPendingEvolutions()` 只处理第 4 层且状态为 `proposed / accepted / executing` 的演化：生成获取计划并运行扩展获取闭环；没有作者或权限不足时停在 `needs-approval` / `skipped`；
- 维护 `runtime/status.json`、追加 `runtime/events.jsonl`、`runtime/reflection.json` 供窗口或客户端重连读取；窗口只是客户端，关闭窗口不结束服务；
- 只会清理已退出进程遗留的 `.running` 锁（且当前进程持有租约时）。

`runStandaloneSupervisor()`（`src/runtime/supervisor.ts`）在服务进程之外保活：识别崩溃重启，尊重显式用户停止，避免递归监督；普通宿主遇到更新停止时退出。受管 CLI 通过 `runtime/kernel-host.ts` 对接 `self/kernel-update.ts`，在更新停止后重新验签选槽、启动、观察与转正。

常驻任务通过 `src/task-checkpoint.ts` 在调用前后记录进度。每次恢复重算能力计划，保留任务编号和轮数，对结果不明的写入要求核对。任务完成后删除断点。见[运行与恢复指南](RECOVERY.md)。

## 9. 数据布局与并发

默认根目录 `ZHILIAO_HOME=~/.zhiliao-core`，目录权限 0700、文件 0600：

| 路径 | 内容 | 写入方 |
| --- | --- | --- |
| `soul.md` | 身份与行事风格，初始为空 | 用户 / 宿主 |
| `task.txt` | 默认自驱任务 | 用户 / 宿主 |
| `pack.json` | 声明式工具与技能（含 `adapt` 变更） | `adapt` / 用户 |
| `workspace/` | 模型可查看与操作的文件、代码工作区 | 任务 / 宿主 |
| `memory/semantic.jsonl` | 长期事实与偏好（`profile`） | `MemoryManager` |
| `memory/episodes.jsonl` | 经历（`episodic`） | `MemoryManager` |
| `self/state.json`、`self/snapshots/`、`self/journal.jsonl` | 连续状态、迁移快照、日志 | `SelfStateStore` |
| `extensions/` | 受管扩展：清单、版本、状态、数据 | `ExtensionRuntime` |
| `extension-policy.json` | 扩展预授权策略、自动获取开关 | 用户 / 宿主 |
| `runtime/status.json`、`events.jsonl`、`reflection.json` | 服务状态、事件、反思计数 | `StandaloneRuntime` |
| `kernel-service/service-status.json`、租约文件 | 执行者租约与内核服务状态 | `KernelService` |
| `.running` | 单次独立运行的 PID 锁 | `run()` |

持久化约定：JSON 配置写临时文件后原子重命名；记忆按身份与作用域隔离，相似内容合并，写入前做敏感信息检查；JSONL 追加或整体安全重写。同一身份同一组存储只允许一个写进程——宿主迁移身份时使用相同 `agentId` 和存储，并遵守执行者租约。

## 10. 信任边界

| 边界 | 处理方式 |
| --- | --- |
| 模型输出 | 视为不可信建议；工具参数经 schema 校验，工具失败/超时作为结果返回 |
| 文件与工作区 | 默认只读顶层非隐藏普通文件的前 64 KiB；代码能力在宿主授予的工作区内读写，独立运行时默认关闭验证命令和 Git 子进程。显式授权的命令需由宿主实施进程与网络隔离 |
| AGENTS.md / 技能文本 | 只作为上下文，不赋予指令优先级 |
| 能力目录 | 只读聚合与规划，不执行工具；权限声明不是系统级授权 |
| 可执行扩展 | 独立子进程、权限模型、资源上限、崩溃隔离；超出预授权返回 `needs_approval`；版本不可变并可回滚 |
| 记忆与导出 | 写入前拦截可疑密钥/凭据；Context Bundle 导出前扫描并默认不覆盖 |
| 第三方插件 | 只读预览；hooks 不执行；不加载任意主进程代码 |

## 11. 宿主扩展点

- **模型**：实现 `Model` 接口，替换 RouterPlus。
- **工具**：`configure(registry, memory)` 注册；或通过 `pack.json` 的声明式配方与 `adapt`。
- **存储**：实现 `MemoryStore`（同步 `read(name)` / `write(name, rows)`）接入数据库；`agentId` 区分身份。
- **能力来源**：新增 `CapabilityProvider`，在 `resolveTaskCapabilityPlan` 的 `select` 中做授权收紧。
- **运行环境**：自定义 `CodeWorkspaceHost`（工作区、补丁、验证、命令策略）与 `ExtensionPermissionPolicy`。
- **生命周期**：宿主可自行驱动 `AgentSession` 的回合、审批、压缩与恢复；也可只把 `StandaloneRuntime` 当作一个可选宿主实现。

## 12. 测试与源码导航

测试位于 `test/`，使用 Node 内置测试运行器，覆盖：

| 测试文件 | 覆盖重点 |
| --- | --- |
| `test/core.test.mjs` | 会话、工具注册、记忆、上下文压缩、独立运行 |
| `test/capability.test.mjs` | 能力描述、目录隔离、任务计划、AGENTS.md、技能校验 |
| `test/context-bundle.test.mjs` | Context Bundle 读写、校验、密钥扫描、链接改写 |
| `test/agent-plugin-export.test.mjs` | Agent Plugins 导出/预览与 hooks 边界 |
| `test/extensions.test.mjs` | 扩展安装、不可变版本、子进程隔离、权限与回滚 |
| `test/self-evolution.test.mjs` | 连续状态迁移、感知、反思、演化阶梯、声明式生长、更新恢复、租约、自我成长闭环 |

`npm test` 先执行 `npm run build`（`tsc -p tsconfig.json`，输出到 `dist/`）再运行全部测试。`dist/` 与 `*.tgz` 不入库。
