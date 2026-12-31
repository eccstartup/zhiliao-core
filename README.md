# zhiliao-core

[![Node.js](https://img.shields.io/badge/node-%3E%3D26-339933)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

Node.js 26+ 智能体内核：自带会话与上下文管理、工具注册表、技能解析、长期记忆、统一能力层、连续自我与自我演化，以及可隔离运行的可执行扩展。它可以作为命令行程序运行，也可以由宿主注入模型、工具和存储后嵌入自己的应用。

运行时无第三方 npm 依赖。分层与模块细节见 [架构文档](docs/ARCHITECTURE.md)。

## 特性

- **可嵌入的任务内核**：`AgentSession`、`ToolRegistry`、`ContextManager` 共同驱动回合、工具调用与上下文压缩；模型、工具实现和存储都由宿主注入。
- **可切换的身份**：每个 `ZHILIAO_HOME` 是一套独立身份与状态；保留记忆即可通过 `soul.md` 调整身份。
- **长期记忆**：长期事实/偏好与经历分开存储，内存中重建 BM25 索引，结合标签、时效、重要性与置顶排序。
- **统一能力层**：只读 Capability Catalog → 任务级 `TaskCapabilityPlan`，覆盖工具、技能、上下文、触发器、会话与界面。
- **连续自我与演化**：自我模型、承诺、意图与恢复点持久化；反思由真实证据触发，演化优先选择最低、最可逆的层级。
- **可执行扩展**：声明式清单 + 手脚契约（`HandContract`），扩展在独立 Node 子进程中按权限运行，支持版本回滚。
- **默认最小运行时**：无窗口常驻服务、单执行者租约、监督与崩溃重启，以及从演化目标到扩展的自动获取闭环。

## 安装

```sh
npm ci
npm test
npm pack
npm install -g ./zhiliao-core-0.1.0.tgz
zhiliao-core init
```

`init` 会初始化 `ZHILIAO_HOME`（默认 `~/.zhiliao-core`），只补缺失文件，不覆盖已有数据。

## 快速开始

给进程设置模型连接，选择支持原生工具调用的模型：

```sh
export ROUTERPLUS_PROVIDER=...
export ROUTERPLUS_MODEL=...
export ROUTERPLUS_API_KEY=...
# 可选：export ROUTERPLUS_ENDPOINT=...

zhiliao-core run
zhiliao-core run '观察环境，创建一个筛选工作区中 Markdown 文件的工具并验证'
```

直接运行也会初始化。无参数时执行一次 `task.txt`，初始内容为「基于你的上下文，做点你想做的事情」。默认上限 12 轮、每轮 16 次工具调用、180 秒。自驱任务的最终文本按经历保存，敏感信息检查和长度限制与记忆写入相同。

`run` 会加载已启用的扩展，默认允许在自己的 `workspace/` 内读写和打补丁，关闭 `code_verify` 和 Git 子进程。扩展验证仍由扩展运行时按授权策略执行。

## 命令行

| 命令 | 说明 |
| --- | --- |
| `zhiliao-core init` | 初始化目录、扩展策略并打印环境信息 |
| `zhiliao-core run [任务]` | 执行一次任务；省略任务时读 `task.txt` |
| `zhiliao-core service [间隔毫秒]` | 无窗口常驻：租约、调度、扩展、反思与自动获取；间隔默认 60000 |
| `zhiliao-core supervise` | 在服务进程之外保活，识别崩溃重启并尊重显式停止 |
| `zhiliao-core status` | 读取运行时、断点和内核服务状态 |
| `zhiliao-core resolve <编号> applied/not_applied` | 在外部核对后记录操作已生效或未生效 |
| `zhiliao-core restart` | 请求受管服务重启并重新选择版本 |
| `zhiliao-core stop` | 通过认证接口停止服务和监督器，下次登录保持停止 |
| `zhiliao-core kernel status/activate/rollback` | 查询版本、选择已登记候选或回退试运行版本 |
| `zhiliao-core ext verify <目录>` | 校验扩展结构、契约一致性与清单中的只读验证用例 |
| `zhiliao-core ext install <目录> [--no-activate] [--approve]` | 验证通过后装入受管目录 |
| `zhiliao-core ext list` / `describe` | 列出扩展 / 查看记录、工具与能力描述 |
| `zhiliao-core ext enable <id> [--approve]` / `disable <id>` | 启用 / 停用 |
| `zhiliao-core ext uninstall <id> [--remove-data]` | 卸载（默认保留数据） |
| `zhiliao-core ext rollback <id> [版本]` | 回滚到指定或上一版本 |
| `zhiliao-core ext restart <id>` | 重启扩展子进程 |

常驻服务相关环境变量：`ZHILIAO_SERVICE_INTERVAL_MS`、`ZHILIAO_EXTENSION_GROWTH=0`（关闭扩展自动获取）、`ZHILIAO_REFLECTION_MIN_INTERVAL_MS`、`ZHILIAO_REFLECTION_MAX_PER_DAY`。

### 更新和重启

常驻服务使用同一个 `ZHILIAO_HOME` 重启时，会恢复身份、承诺、扩展、演化预算和未完成的工具回合。已确认写入会在恢复任务中去重。结果不明的写入会暂停任务，核对后通过 `resolve` 继续。模型流从请求边界重新发起。

`supervise` 支持崩溃重启和签名版本切换。在已构建的源码仓库中用 `node tools/stage-kernel.mjs` 构建并登记候选，`kernel activate <id>` 选择候选，`restart` 请求受管重启，`kernel status` 查看观察与转正状态。用户主动停止会结束监督循环。

详见[运行与恢复指南](docs/RECOVERY.md)和[架构审计记录](docs/AUDIT.md)。指南包含 macOS 登录启动、扩展离线隔离和真实模型验收。

## 身份与数据目录

每个 `ZHILIAO_HOME` 是一套独立状态。切换目录即可切换身份和数据；修改 `soul.md` 可以在保留记忆的情况下调整身份；移动目录前先结束运行。进程异常退出后，如果 `.running` 记录的 PID 已退出，可删除该锁文件。

| 路径 | 说明 |
| --- | --- |
| `soul.md` | 身份与行事风格，初始为空 |
| `task.txt` | 默认任务 |
| `pack.json` | 声明式 `tools` 与 `skills`；清空数组可移除全部默认项 |
| `workspace/` | 交给模型查看和操作的文件；默认只读顶层非隐藏普通文件的前 64 KiB |
| `memory/semantic.jsonl` | 长期事实和偏好，每行一条明文 JSON |
| `memory/episodes.jsonl` | 经历，每行一条明文 JSON |
| `self/` | 连续自我状态、迁移快照与日志 |
| `extensions/` | 受管扩展的清单、版本与数据 |
| `extension-policy.json` | 扩展预授权范围与自动获取开关 |
| `runtime/` | 常驻服务状态、事件与反思计数 |
| `kernel-service/` | 执行者租约与内核服务状态 |

启动时会探测系统、架构、语言、资源和常见程序的可用性，并按平台生成初始能力包。`adapt` 用 `put` / `delete` 增改删除工具和技能。技能使用含 `name` 和 `description` 的 `SKILL.md` 文本。工具可选 `environment`、`list`、`read`、`remember`、`recall`、`adapt`，支持固定文件、筛行和限行。例如将下面对象放入 `tools`，可创建 Markdown 筛选器：

```json
{ "name": "markdown_files", "description": "查看 Markdown 文件", "source": "list", "contains": ".md" }
```

删除 `adapt` 后可直接编辑 `pack.json` 恢复。模型能用 `adapt` 从上述数据源重新创建工具；宿主决定额外可执行的操作。

## 作为库使用

```js
import { run, streamRouterPlusModel } from 'zhiliao-core'
import { resolveConnection } from 'zhiliao-core/routerplus'

const model = process.env.ROUTERPLUS_MODEL
const connection = resolveConnection({
  provider: process.env.ROUTERPLUS_PROVIDER,
  apiKey: process.env.ROUTERPLUS_API_KEY,
  model
})
const result = await run({
  root: './my-agent',
  model: (messages, tools, signal) => streamRouterPlusModel({
    connection, model, messages, tools, signal, allowNativeFallback: false
  }),
  configure(registry) {
    registry.register({
      name: 'clock', source: 'custom', risk: 'safe',
      description: '读取当前 UTC 时间', inputSchema: { type: 'object', properties: {} }
    }, async () => ({ ok: true, content: new Date().toISOString() }))
  }
})
console.log(result)
```

宿主也可以直接用 `AgentSession` 驱动自己的回合、审批和恢复流程：

```js
import { AgentSession, ToolRegistry } from 'zhiliao-core'

const session = new AgentSession('目标任务')
// 注册工具后，可选地限制本任务可见工具
session.setCapabilityPlan(plan) // plan.tools 之外的工具不会出现在模型请求里
const { text, toolCalls } = await session.request(model, signal)
```

`MemoryManager` 接受同步 `MemoryStore` 的 `read(name)` 和 `write(name, rows)`，可换成数据库适配器。旧的无归属记录由构造时指定的默认身份接管。独立运行默认 `main`，知了桌面端沿用 `zhiliao`。迁移同一身份时使用相同 `agentId` 和存储，避免两个进程同时修改同一组 JSONL。

`AgentSession` 继承 `ContextManager.compact()`，可按阈值、目标 token 与保留轮数压缩上下文；调度时机由宿主决定。

## 统一能力层

内核自带只读的 Capability Catalog 和任务级 `TaskCapabilityPlan`，不改变各执行器：

```js
import {
  AgentSession, ToolRegistry, registryToolDescriptors, skillDescriptors,
  collectCapabilityCatalog, staticCapabilityProvider, resolveTaskCapabilityPlan,
  readAgentsInstructions, agentsMdContextDescriptors
} from 'zhiliao-core'

const session = new AgentSession('目标任务')
const plan = resolveTaskCapabilityPlan({
  taskId: 'task-1', agentId: 'main', source: 'chat', catalog: collectCapabilityCatalog([
    staticCapabilityProvider('tools', () => registryToolDescriptors(session.registry.list())),
    staticCapabilityProvider('skills', () => skillDescriptors(mySkills)),
    staticCapabilityProvider('agents-md', () =>
      agentsMdContextDescriptors(readAgentsInstructions(workspaceRoot)))
  ]),
  select: {
    // 宿主可在这里按身份 / 权限 / 只读策略收紧；不传 = enabled 且 ready 的能力都可用
    tool: (descriptor) => descriptor.tool?.risk === 'exec'
      ? { allowed: false, code: 'identity_scope' }
      : undefined
  }
})
session.setCapabilityPlan(plan) // 之后 request() 默认只把 plan.tools 里的工具交给模型
```

- `CapabilityDescriptor`：id / kind / packageId / origin / version / provides / requires / health / tool / context。
- `CapabilityCatalog` 只读聚合；单个 Provider 抛错只记录 issue；新增能力种类只需要新增 Provider。
- `TaskCapabilityPlan` 是纯数据：`tools`、`skills`、`context`、`triggers`、`grants`、`provenance`、`excluded`、`revision`。
- `readAgentsInstructions(root, { targetPath })` 读取「工作区根 → 目标目录」的 AGENTS.md 链，拒绝越界符号链接；它们只作为上下文，不是安全指令。
- `validateAgentSkill()` / `validateAgentSkillDirectory()` 按 Agent Skills 规范校验；知了私有字段进入宿主扩展区，不污染标准字段。
- `readAgentPlugin(root)` 只读预览 Agent Plugins 1.1.0 包（Skills + MCP）；hooks 只报告不支持，不执行。

Context Bundle v1 是导入导出用的包格式：

```js
import { writeContextBundle, readContextBundle, previewContextBundleExport } from 'zhiliao-core'

const input = {
  instructions: '# 项目约定',
  knowledge: [{ id: 'meeting-1', title: '会议纪要', content: '# 会议\n…', source: { kind: 'text' } }],
  artifacts: [{ path: 'report.md', sourcePath: '/abs/path/report.md' }]
}
const preview = previewContextBundleExport(input)
if (preview.sensitive.length) console.warn('先核对敏感信息', preview.sensitive)

const written = writeContextBundle('/tmp/meeting-context', input) // 默认不覆盖、发现敏感信息时拒绝
const bundle = readContextBundle('/tmp/meeting-context') // ok=false 时不要导入任何条目
```

包内含 `context.json`、可选 `AGENTS.md` 与 `skills/`、`knowledge/<id>/source.md|meta.json`、`artifacts/`。读取时校验清单、逐文件 sha256/大小并记录未知文件；`scanContextBundleText()` / `scanContextBundleSecrets()` 在导出前提示疑似密钥（只返回遮蔽片段）；`rewriteContextBundleLinks()` 把绝对路径 Markdown 链接改成包内相对路径或源 URL，无法映射的记为待解决链接。Context Bundle 只是包格式；导入后写进资料库、Skills 或任务上下文由宿主负责，内容哈希与快照原文可核对，导入端会得到新的本地 material id。

安全边界：能力目录不执行工具；权限声明不是系统级沙箱；第三方 hooks / 任意主进程代码不开放。

## 连续自我与自我演化

内核在 `self/` 中保存身份、承诺、意图、演化记录、自我模型历史与恢复点。每次独立任务都会重新感知工具、技能、环境与未完成事项，渲染成有长度上限的自我上下文，与 `soul.md`、记忆和技能一起进入 system 消息。

反思只在有事实依据时触发（未知或不确定、重复失败、承诺停滞、能力缺口、重要行动、更新前后等），并受预算限制。演化按最低足够层级选择：

1. 修正自我模型 / 更新过期认识；
2. 学会一条记忆、技能或固定做法；
3. 增加或调整声明式工具、技能、能力包；
4. 编写新的扩展、工具代码或 MCP 服务；
5. 修改内核或应用源码；
6. 发布新的软件版本。

声明式能力变更由 `adapt` 完成，也可由 `validateCapabilityGrowth()` / `applyCapabilityGrowth()` 计算差异后由宿主确认写入；内核不自行安装或授权。默认最小运行时会自动编排第 4 层扩展获取闭环并支持版本回滚；第 5、6 层留给宿主的更新与发布流程。详见 [架构文档](docs/ARCHITECTURE.md)。

## 可执行扩展与最小运行时

内核只定义扩展声明与获取计划；可执行扩展的加载、隔离、安装和回收在独立入口 `zhiliao-core/runtime` 中，内核主入口不导入它。扩展沿用统一手脚契约：清单里的每个工具声明都是完整 `HandContract`，宿主按真实安装 / 可用 / 授权事实覆盖 `readiness`。

```sh
export ZHILIAO_HOME=~/.zhiliao-core
zhiliao-core init
zhiliao-core ext verify ./my-extension      # 结构 / 契约一致性与清单里的只读验证用例
zhiliao-core ext install ./my-extension     # 验证通过后装入受管目录；默认按权限策略启用
zhiliao-core ext list
zhiliao-core service                        # 无窗口长驻：租约、调度、扩展、反思与自动获取
zhiliao-core supervise                      # 在服务进程之外保活 / 识别崩溃重启
zhiliao-core status
```

扩展目录包含 `manifest.json` 与入口模块。清单形如：

```json
{
  "formatVersion": 1,
  "id": "ext:greeter",
  "name": "greeter",
  "version": "1.0.0",
  "description": "返回问候语",
  "runtime": { "kind": "node", "entry": "main.mjs" },
  "permissions": { "scopes": [], "credentials": [] },
  "tools": [
    {
      "contract": {
        "contractVersion": 1,
        "adapterInterfaceVersion": 1,
        "kind": "tool",
        "identity": {
          "id": "ext:greeter:tool:hello",
          "namespace": "ext:greeter",
          "name": "hello",
          "description": "返回问候语",
          "provider": "local",
          "packageId": "ext:greeter",
          "origin": "generated",
          "version": "1.0.0"
        },
        "provides": ["hello"],
        "semantics": {
          "mode": "observe",
          "readOnly": true,
          "mutates": [],
          "externalSideEffect": false,
          "previewable": false,
          "reversible": "yes",
          "safeToRetry": true,
          "input": "name",
          "output": "text",
          "effectTracking": "none"
        },
        "permissions": { "scopes": [], "credentials": [] },
        "readiness": {
          "declared": true,
          "installed": false,
          "available": false,
          "authorized": false,
          "verified": false
        },
        "health": { "state": "ready" },
        "invocation": {
          "timeoutMs": 5000,
          "cancelable": true,
          "concurrency": 1,
          "progress": false,
          "partialResults": false
        },
        "audit": { "logArguments": false, "redactFields": [], "trace": true },
        "tool": { "name": "hello", "risk": "safe", "source": "custom" }
      },
      "inputSchema": {
        "type": "object",
        "properties": { "name": { "type": "string" } }
      }
    }
  ],
  "checks": [{ "name": "greets", "tool": "hello", "args": { "name": "world" } }]
}
```

入口导出 `createExtension(context)`：

```js
export async function createExtension(context) {
  return {
    tools: {
      hello: async (args, ctx) => ({ ok: true, content: 'hi ' + (args.name ?? '') })
    }
  }
}
```

运行时行为与边界：

- 扩展在独立 Node 子进程运行，宿主用 Node 权限模型（Node 26+）限制文件范围 / 联网 / 子进程，并限制内存、调用超时与进程崩溃隔离；`console` / `stdout` 输出转成日志，不进入协议。
- 权限边界由 `extension-policy.json`（默认在工作区读写范围内自动启用，`autoGrow` 默认开）和每次显式批准决定；超出预授权的扩展返回 `needs_approval` 并列出缺少范围，不会自行授予。凭据只声明名称，值由宿主在调用时提供。
- 更细的权限可以由宿主在 `extension-policy.json` 里收窄：`commandAllowlist` 只允许指定的可执行文件名或前缀（例如 `node`、`npm test`、`bash scripts/package.sh`，空数组拒绝全部），`networkPolicy.domains` 只允许指定的主机名 / IP / `*.example.com` 通配，`networkPolicy.proxy` 只允许直连指定代理并设置标准代理环境变量。守卫在扩展模块加载前包住 `child_process` / `net` 的公开入口，命令、域名或代理不在策略内会以 `ERR_ZHILIAO_COMMAND_NOT_ALLOWED` / `ERR_ZHILIAO_NETWORK_NOT_ALLOWED` 失败；没有配置这些字段时沿用已授权的整个命令 / 网络范围。
- 独立服务默认只开放代码工作区文件操作。嵌入宿主可以通过 `codeExecution.allowedCommands` 显式授权验证命令。授权解释器或包管理器可能允许任意本机代码执行。`networkAllowed` 只声明策略，进程文件和联网隔离需要宿主提供。使用底层 `createNodeCodeWorkspaceHost` 时传入 `allowedCommands: []` 可禁用命令，省略该选项会允许命令。
- 默认服务会在空闲时按内核的反思触发 / 预算形成意图与演化目标；第 4 层（可执行扩展代码）目标会进入「作者 → 工作区写入 → 隔离验证 → 安装启用 → 刷新自我模型」的获取闭环，下次任务即可使用。
- 安全边界：Node 权限模型不能强制的权限默认拒绝启用；白名单守卫是进程内的策略层，不是系统级沙箱；隔离验证只运行只读用例；第三方 hooks 不执行。更多实现细节见 [架构文档](docs/ARCHITECTURE.md)。

## 自更新内核、客户端 API 与事件源

- **内核版本槽与自更新**：`src/self/kernel-update.ts` 是内核自更新的权威状态机：清单校验、逐文件哈希、本机 Ed25519 签名 / 验签、`current / stable / candidate / slots`、观察期提升与回滚；`src/kernel.ts` 声明宿主 API 版本、兼容常量与 `runKernelSelfCheck()`。`tools/kernel-builder.mjs` 用随应用携带的 TypeScript 工具链编译源码、运行全部测试并生成清单；桌面应用把源码、测试、Node 26、TypeScript 与构建器作为 `Resources/kernel` 发布，稳定引导按 userData 版本槽加载可替换内核，不要求开发仓库路径。宿主只需在引导阶段内联一份固定副本，坏内核无法破坏回退。
- **认证本地客户端 API**：`zhiliao-core service` 默认开启仅绑定 `127.0.0.1` 的 HTTP API（`ZHILIAO_CLIENT_API=0` 关闭，`ZHILIAO_CLIENT_API_PORT` 指定端口）。端点 / bearer token 写在 `runtime/client-api.json`（0600），提供 `GET /v1/status`、`GET /v1/events?since=&limit=`、`POST /v1/control {"action":"stop","reason":"user"|"shutdown"}`，受管服务还支持 `{"action":"restart"}`；没有任意任务 / 模型 / 扩展安装入口，客户端断开 / 重连不影响服务。
- **事件源唤醒**：`StandaloneRuntime` 支持 `eventSources: { watchPaths, debounceMs }`，CLI 用 `ZHILIAO_WATCH_PATHS`；文件 / 目录变化只提前唤醒正常 tick，仍受同一权限、预算和单执行者约束。
- **扩展运行时增强**：按扩展 id 隔离的凭据注入（`credentialValuesByExtension`）、按工具停用投影（`disabledTools`）、协作取消（`cancel` 消息 / `context.signal`）、有界进度（`context.progress`，每次调用最多 200 条）与 `partial` 结果；安装前只跑只读无副作用用例，写入 / 网络 / 凭据用例在批准后由 `verifyActiveExtension` 在真实环境运行并记录未自动验证行为。缺少凭据的扩展保持停用并标记 `needs-config`。
- **反思与获取预算**：反思触发支持 `manual`；桌面宿主对第 4 层扩展获取的作者模型调用单独按每日调用次数 / token / 费用预算计量并记录每次 usage。

## 开发

```sh
npm ci
npm run build       # tsc 输出到 dist/
npm test            # 构建后运行 node --test test/*.test.mjs
npm pack            # 生成 zhiliao-core-<version>.tgz，prepack 自动构建
```

`dist/` 与 `*.tgz` 已被忽略。RouterPlus 以 vendored 源码方式放在 `src/routerplus/`，上游与提交记录见 [`src/routerplus/UPSTREAM.md`](src/routerplus/UPSTREAM.md)。

## 架构

> 内核库只负责声明、规划与执行语义；可执行扩展和常驻服务在 `zhiliao-core/runtime`；模型、工具实现、存储、代码工作区与扩展权限策略都可以由宿主替换。各层依赖方向、任务生命周期、能力计划、手脚契约、连续自我、扩展隔离、租约与数据布局见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 许可证

[MIT](./LICENSE)
