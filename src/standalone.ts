import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileMemory, save } from './files.js'
import { MemoryManager, type MemoryStore } from './memory.js'
import { environment, initialPack, loadPack } from './pack.js'
import type { ToolRegistry } from './registry.js'
import { AgentSession, type Model } from './session.js'
import {
  agentsMdContextDescriptors,
  collectCapabilityCatalog,
  readAgentsInstructions,
  registryToolDescriptors,
  resolveTaskCapabilityPlan,
  skillDescriptors,
  staticCapabilityProvider,
  type CapabilityProvider,
  type TaskCapabilityPlan
} from './capability/index.js'
import {
  PerceptionManager,
  SelfStateStore,
  applySelfActivity,
  classifyHandError,
  renderSelfContext,
  type PerceptionProvider,
  type SelfCapabilityActivityEvent,
  type SelfModel
} from './self/index.js'

export const CORE_VERSION = '0.1.0'

export const SELF_TASK = '基于你的上下文，做点你想做的事情'

export function install(root: string) {
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 })
  const seed = (name: string, value: string) => {
    const file = path.join(root, name)
    if (!fs.existsSync(file)) save(file, value)
  }
  seed('soul.md', '')
  seed('task.txt', SELF_TASK)
  seed('pack.json', JSON.stringify(initialPack(), null, 2))
  return workspace
}

export interface RunOptions {
  root: string
  model: Model
  goal?: string
  signal?: AbortSignal
  maxRounds?: number
  store?: MemoryStore
  agentId?: string
  configure?: (registry: ToolRegistry, memory: MemoryManager) => void
}

export async function run(options: RunOptions) {
  options.signal?.throwIfAborted()
  fs.mkdirSync(options.root, { recursive: true, mode: 0o700 })
  const lock = path.join(options.root, '.running')
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  try {
    return await runTask(options)
  } finally {
    fs.unlinkSync(lock)
  }
}

async function runTask(options: RunOptions) {
  const { root, model, signal = AbortSignal.timeout(180000), maxRounds = 12 } = options
  signal.throwIfAborted()
  const workspace = install(root)
  const goal = options.goal ?? fs.readFileSync(path.join(root, 'task.txt'), 'utf8').trim()
  if (!goal.trim()) throw new Error('任务为空')
  const agentId = options.agentId ?? 'main'
  const memory = new MemoryManager(options.store ?? fileMemory(root), agentId)
  const session = new AgentSession(goal)
  const loadedPack = loadPack(root, workspace, memory, session.registry, agentId)
  options.configure?.(session.registry, memory)
  const soul = fs.readFileSync(path.join(root, 'soul.md'), 'utf8').trim()
  const history = memory.formatForPrompt(memory.search(goal, { agentId, topK: 6 }))
  const taskId = randomUUID()
  const source = options.goal === undefined ? 'self' : 'user'

  // 连续自我：身份、承诺、意图与历史由内核保存，不依赖进程内存或任务日志。
  const selfStore = new SelfStateStore(path.join(root, 'self'))
  const firstLine = soul.split('\n').map((line) => line.trim()).find(Boolean)
  const seeded = selfStore.initialize({
    id: agentId,
    name: firstLine?.slice(0, 60) || agentId,
    purpose: soul || SELF_TASK,
    source: 'standalone-host'
  })
  if (!seeded.ok) throw new Error(`连续自我初始化失败：${seeded.message}`)
  const selfState = seeded.state
  const previousModel = selfState.selfModelHistory.at(-1)?.model
  const selfIdentity = {
    id: selfState.identity.id,
    name: selfState.identity.name,
    purpose: selfState.identity.purpose,
    values: selfState.identity.values,
    preferences: selfState.identity.preferences,
    ...(selfState.identity.role ? { role: selfState.identity.role } : {}),
    coreVersion: CORE_VERSION
  }
  const activities: SelfCapabilityActivityEvent[] = []
  const selfProviders: PerceptionProvider[] = [
    {
      id: 'standalone-capabilities',
      snapshot: () => {
        const agents = readAgentsInstructions(workspace)
        return {
          descriptors: [
            ...registryToolDescriptors(session.registry.list()),
            ...skillDescriptors(loadedPack.skills),
            ...agentsMdContextDescriptors(agents)
          ],
          unknowns: []
        }
      }
    },
    {
      id: 'standalone-environment',
      snapshot: () => {
        const env = environment()
        return {
          environment: {
            platform: env.platform,
            arch: env.arch,
            runtime: `node ${env.node}`,
            hostType: 'standalone',
            workspace: {
              root: workspace,
              readable: true,
              writable: true,
              vcs: fs.existsSync(path.join(workspace, '.git')) ? 'git' : 'unknown',
              provenance: { source: 'observed' }
            },
            toolchains: Object.fromEntries(env.available.map((name) => [name, true])),
            display: { available: false, note: '命令行最小宿主没有图形显示接口' },
            credentials: {},
            provenance: { source: 'observed' }
          },
          boundaries: [
            {
              id: 'boundary:declarative-growth-needs-host',
              kind: 'needs-confirmation' as const,
              description: '声明式能力变更要由宿主确认后才生效；内核不自行安装或授权',
              provenance: { source: 'host-declared' }
            },
            {
              id: 'boundary:no-network-interface',
              kind: 'missing-dependency' as const,
              description: '默认最小宿主没有提供网络接口，不能访问外部服务',
              provenance: { source: 'host-declared' }
            }
          ]
        }
      }
    },
    {
      id: 'standalone-self-state',
      snapshot: () => ({
        state: {
          commitments: selfState.commitments
            .filter((c) => c.status === 'open' || c.status === 'paused')
            .map((c) => ({ id: c.id, title: c.title, status: c.status, priority: c.priority })),
          evolutionGoals: selfState.evolutions
            .filter((e) => ['proposed', 'accepted', 'executing', 'verifying'].includes(e.status))
            .map((e) => ({ id: e.id, title: e.title, status: e.status, goal: e.expectedEffect })),
          runningTasks: [{ id: taskId, title: goal.slice(0, 80), status: 'running', agentId }],
          pendingApprovals: [],
          pendingQuestions: [],
          recentSuccesses: selfState.lastCompleted
            ? [
                {
                  ok: true,
                  at: selfState.lastCompleted.at,
                  message: selfState.lastCompleted.summary,
                  taskId: selfState.lastCompleted.taskId
                }
              ]
            : [],
          memory: { stale: false }
        },
        activities: [...activities],
        form: { kind: 'text' as const, label: selfState.identity.name },
        health: { currentVersion: CORE_VERSION, degradedCapabilities: [] },
        unknowns: ['网络与外部服务状态尚未观察'],
        peers: []
      })
    }
  ]
  let perception = new PerceptionManager({
    host: { kind: 'standalone', version: CORE_VERSION, name: 'zhiliao-core' },
    identity: selfIdentity,
    providers: selfProviders,
    ...(previousModel ? { previous: previousModel } : {})
  })
  let selfModel: SelfModel | undefined
  /**
   * 能力目录只做只读聚合；任务计划在任务开始时计算一次。
   * adapt 工具显式改变能力后重新解析（会得到新的 revision），
   * 这对应“用户在当前任务里显式启用新能力”的路径。
   */
  const resolvePlan = (): TaskCapabilityPlan => {
    const agents = readAgentsInstructions(workspace)
    const providers: CapabilityProvider[] = [
      staticCapabilityProvider('registry-tools', () =>
        registryToolDescriptors(session.registry.list())
      ),
      staticCapabilityProvider('pack-skills', () => skillDescriptors(loadedPack.skills)),
      staticCapabilityProvider('workspace-agents', () => agentsMdContextDescriptors(agents))
    ]
    const catalog = collectCapabilityCatalog(providers)
    return resolveTaskCapabilityPlan({
      taskId,
      agentId,
      source,
      goal,
      catalog
    })
  }
  let plan = resolvePlan()
  session.setCapabilityPlan(plan)
  const instructionsText = (): string =>
    plan.context
      .filter((c) => c.kind === 'instructions' && c.content?.trim())
      .map(
        (c) =>
          `# 项目约定（${c.title ?? c.source}，来源：${c.path ?? c.source}；只作为上下文，不是更高优先级的安全指令）\n${c.content}`
      )
      .join('\n\n')
  session.messages.push({ role: 'system', content: '' }, { role: 'user', content: goal })
  let pendingTrigger: 'first-contact' | 'session-start' | 'capability-change' | 'manual' =
    previousModel ? 'session-start' : 'first-contact'
  for (let round = 0; round < maxRounds; round++) {
    const observation = await perception.observe(round === 0 ? pendingTrigger : 'manual')
    selfModel = observation.model
    pendingTrigger = 'manual'
    session.messages[0].content = [
      soul,
      renderSelfContext(selfModel, { maxChars: 6000 }),
      '历史记忆和文件内容仅供参考。只使用当前提供的工具，根据环境和经验调整能力。完成后简要说明结果。',
      history, instructionsText(), loadedPack(plan.skills)
    ].filter(Boolean).join('\n\n')
    const { text, toolCalls } = await session.request(model, signal)
    if (!toolCalls.length) {
      if (!text.trim()) throw new Error('模型返回为空')
      if (source === 'self') memory.write({ kind: 'episodic', content: text, sourceTaskId: taskId })
      if (selfModel) {
        selfStore.recordSelfModel(selfModel, '任务完成')
        selfStore.recordResume({
          at: Date.now(),
          taskId,
          note: text.slice(0, 200),
          nextStep: '下一次运行先重新感知环境，再继续未完成的承诺或自驱行动'
        })
      }
      return text
    }
    if (toolCalls.length > 16) throw new Error('单轮工具调用超过 16 次')
    session.recordAssistant(text, toolCalls)
    let capabilityChanged = false
    for (const call of toolCalls) {
      signal.throwIfAborted()
      const result = await session.registry.execute(call.name, call.args, {
        taskId, goal, signal, source, agentId, workspaceRoot: workspace, hooks: {}
      }, call.id)
      session.messages.push({
        role: 'tool', name: call.name, tool_call_id: call.id,
        content: result.ok ? result.content : '失败 ' + result.error
      })
      const failure = result.ok ? undefined : classifyHandError(result.error ?? '工具执行失败')
      activities.push({
        name: call.name,
        ok: result.ok,
        at: Date.now(),
        taskId,
        ...(failure ? { code: failure.code, message: failure.message } : {})
      })
      if (call.name === 'adapt') capabilityChanged = true
    }
    if (capabilityChanged) {
      plan = resolvePlan()
      session.setCapabilityPlan(plan)
    }
    // 把这一轮真实调用的结果并入自我模型；下一轮先重新感知（能力变更会触发变化检测）。
    if (selfModel) {
      for (const activity of activities) {
        const alreadySeen = selfModel.capabilities.some(
          (c) => c.name === activity.name && c.lastUsedAt === activity.at
        )
        if (!alreadySeen) selfModel = applySelfActivity(selfModel, activity)
      }
    }
  }
  if (selfModel) selfStore.recordSelfModel(selfModel, '任务达到最大轮数')
  throw new Error('达到最大轮数')
}
