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
