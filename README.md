# zhiliao-core

Node.js 22+ 智能体内核。自带 RouterPlus、会话上下文、工具注册表、技能解析和长期记忆。可作为命令行运行，也可以由宿主注入模型、工具和存储。

## 从源码安装

```sh
npm ci
npm test
npm pack
npm install -g ./zhiliao-core-0.1.0.tgz
zhiliao-core init
```

运行时无第三方 npm 依赖。给进程设置 ROUTERPLUS_PROVIDER、ROUTERPLUS_MODEL、ROUTERPLUS_API_KEY，可选 ROUTERPLUS_ENDPOINT。选择支持原生工具调用的模型。

```sh
zhiliao-core run
zhiliao-core run '观察环境，创建一个筛选工作区中 Markdown 文件的工具并验证'
```

直接运行也会初始化。无参数时每次执行一次 task.txt，初始内容为「基于你的上下文，做点你想做的事情」。默认上限 12 轮、每轮 16 次工具调用、180 秒。自驱任务的最终文本按经历保存，敏感信息检查和长度限制同记忆写入。

## 身份与数据

每个 ZHILIAO_HOME 是一套独立状态，默认 ~/.zhiliao-core。切换目录即可切换身份和数据。修改 soul.md 可以在保留记忆的情况下调整身份。移动目录前先结束运行。进程异常退出后，如果 .running 记录的 PID 已退出，可删除该锁文件。

- soul.md 初始为空。task.txt 定义默认任务。
- pack.json 包含 tools 和 skills。初始化只补缺失文件。清空相应数组可移除全部默认项。
- workspace/ 存放交给模型查看的文件。默认只读顶层非隐藏普通文件的前 64 KiB。工具结果及召回的记忆会进入模型请求。
- memory/semantic.jsonl 存长期事实和偏好，memory/episodes.jsonl 存经历。每行一条明文 JSON。BM25 索引在内存中重建，结合标签、时效、重要性与置顶排序。

启动时探测系统、架构、语言、资源和常见程序的可用性。初始能力包按平台生成。adapt 用 put 或 delete 增改删除工具和技能。技能使用含 name 和 description 的 SKILL.md 文本。工具可选 environment、list、read、remember、recall、adapt，支持固定文件、筛行和限行。例如将下面对象放入 tools，可创建 Markdown 筛选器。

```json
{ "name": "markdown_files", "description": "查看 Markdown 文件", "source": "list", "contains": ".md" }
```

删除 adapt 后可直接编辑 pack.json 恢复。模型能用 adapt 从上述数据源重新创建工具。宿主决定额外可执行的操作。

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
    tool: (descriptor) => descriptor.tool?.risk === 'exec' ? { allowed: false, code: 'identity_scope' } : undefined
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
- `writeContextBundle()` / `readContextBundle()` / `previewContextBundleExport()` 实现 Context Bundle v1 的薄约定：`context.json` + 可选 `AGENTS.md` + `skills/` + `knowledge/<id>/source.md|meta.json` + `artifacts/`；校验清单、逐文件 sha256 / 大小、记录未知文件；默认不覆盖、不导出敏感信息。
- `scanContextBundleText()` / `scanContextBundleSecrets()` 在导出前提示疑似密钥（只返回遮蔽片段）；`rewriteContextBundleLinks()` 把绝对路径 Markdown 链接改成包内相对路径或源 URL，无法映射的记为待解决链接。
- 安全边界：能力目录不执行工具；权限声明不是系统级沙箱；第三方 hooks / 任意主进程代码不开放。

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

Context Bundle 只是包格式；导入后写进资料库、Skills 或任务上下文由宿主负责。内容哈希与快照原文可核对，导入端会得到新的本地 material id。

## 可执行扩展与最小运行时

内核只定义扩展声明与获取计划；可执行扩展的加载、隔离、安装和回收在独立入口 `zhiliao-core/runtime` 中（内核主入口不导入它）。扩展沿用统一手脚契约：清单里的每个工具声明都是完整 `HandContract`，宿主按真实安装 / 可用 / 授权事实覆盖 `readiness`。

```sh
export ZHILIAO_HOME=~/.zhiliao-core
zhiliao-core init
zhiliao-core ext verify ./my-extension      # 只做结构 / 契约一致性与清单里的只读验证用例
zhiliao-core ext install ./my-extension     # 验证通过后装入受管目录；默认按权限策略启用
zhiliao-core ext list
zhiliao-core service                        # 无窗口长驻：租约、调度、扩展、反思与自动获取
zhiliao-core supervise                       # 在服务进程之外保活 / 识别崩溃重启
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
  "tools": [{
    "contract": { "contractVersion": 1, "adapterInterfaceVersion": 1, "kind": "tool", "identity": { "id": "ext:greeter:tool:hello", "namespace": "ext:greeter", "name": "hello", "description": "返回问候语", "provider": "local", "packageId": "ext:greeter", "origin": "generated", "version": "1.0.0" }, "provides": ["hello"], "semantics": { "mode": "observe", "readOnly": true, "mutates": [], "externalSideEffect": false, "previewable": false, "reversible": "yes", "safeToRetry": true, "input": "name", "output": "text", "effectTracking": "none" }, "permissions": { "scopes": [], "credentials": [] }, "readiness": { "declared": true, "installed": false, "available": false, "authorized": false, "verified": false }, "health": { "state": "ready" }, "invocation": { "timeoutMs": 5000, "cancelable": true, "concurrency": 1, "progress": false, "partialResults": false }, "audit": { "logArguments": false, "redactFields": [], "trace": true }, "tool": { "name": "hello", "risk": "safe", "source": "custom" } },
    "inputSchema": { "type": "object", "properties": { "name": { "type": "string" } } }
  }],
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

- 扩展在独立 Node 子进程运行，宿主用 Node 权限模型限制文件范围 / 联网 / 子进程，并限制内存、调用超时与进程崩溃隔离；`console` / `stdout` 输出转成日志，不进入协议。
- 权限边界由 `extension-policy.json`（默认在工作区读写范围内自动启用，`autoGrow` 默认开）和每次显式批准决定；超出预授权的扩展返回 `needs_approval` 并列出缺少范围，不会自行授予。凭据只声明名称，值由宿主在调用时提供。
- 默认服务向每个最小任务提供内核代码能力包：只在自己的工作区读写 / 打补丁 / 验证，命令按白名单执行、默认不联网（可用 `codeExecution` 收窄或关闭）。
- 默认服务会在空闲时按内核的反思触发 / 预算形成意图与演化目标；第 4 层（可执行扩展代码）目标会进入“作者 → 工作区写入 → 隔离验证 → 安装启用 → 刷新自我模型”的获取闭环，下次任务即可使用。
- 安全边界：Node 权限模型不能强制的权限默认拒绝启用；`command` 范围没有逐命令白名单；隔离验证只运行只读用例；详见 [最小独立运行与能力自生长实现记录](../../docs/core-standalone-and-self-growth-implementation.md)。

## 嵌入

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

宿主可以直接用 AgentSession 驱动自己的回合、审批和恢复流程。MemoryManager 接受同步 MemoryStore 的 read(name) 和 write(name, rows)，可换成数据库适配器。旧的无归属记录由构造时指定的默认身份接管。独立运行默认 main，知了桌面端沿用 zhiliao。迁移同一身份时使用相同 agentId 和存储，避免两个进程同时修改同一组 JSONL。
