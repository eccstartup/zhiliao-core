import { TaskCheckpoint } from './task-checkpoint.js'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileMemory, save } from './files.js'
import { MemoryManager, sensitiveHit, tokenize, type MemoryStore } from './memory.js'
import { environment, initialPack, loadPack, type LoadedPack } from './pack.js'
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
  /** 常驻服务启用，单次调用按需启用。 */
  checkpoint?: boolean
  store?: MemoryStore
  agentId?: string
  configure?: (registry: ToolRegistry, memory: MemoryManager) => void
}

// 同名工具的文件、筛选、行数或语义改变后，不能沿用先前的验证记录。
function readVersion(pack: LoadedPack, name: string) {
  const r = pack.readRecipe(name)
  if (!r) return
  const fields = [r.name, r.source, r.file, r.contains, r.limit, r.description]
  return 'read-' + createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** 仅对自驱任务的首轮选择唯一匹配的已验证只读工具。模型仍须实际发起调用。 */
function preferredRead(goal: string, pack: LoadedPack, plan: TaskCapabilityPlan, model: SelfModel) {
  if (/不要|禁止|不得|不使用|勿|无需|\b(?:not|never|without|avoid)\b/i.test(goal)) return
  const terms = new Set(tokenize(goal))
  const files = goal.match(/[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+/g) ?? []
  const named = plan.tools.filter(name => terms.has(name.toLowerCase()))
  const matches = (named.length ? named : plan.tools).filter(name => {
    const r = pack.readRecipe(name)
    if (!r?.file || files.some(file => file !== r.file)) return false
    if (named.length) return named.length === 1
    if (files.length && !r.limit && !r.contains) return true
    const filter = r.contains?.trim().toLowerCase()
    if (r.limit || !filter || !terms.has(filter)) return false
    // 中文分词可能把领域短语切成单字。要求筛选词之外另有连续短语或关键词匹配。
    const sharedPhrase = Array.from(r.description.matchAll(/(?=(\p{Script=Han}{3}))/gu))
      .some(([, phrase]) => !filter.includes(phrase) && goal.includes(phrase))
    return sharedPhrase || tokenize(r.description).some(term => term.length >= 4 && terms.has(term) && term !== filter)
  })
  if (matches.length !== 1) return
  const name = matches[0]
  const cap = model.capabilities.find(c => c.kind === 'tool' && c.name === name)
  if (!cap?.lastVerifiedAt || cap.version !== readVersion(pack, name) ||
      !cap.state.verified || !cap.state.available || !cap.state.authorized || cap.state.degraded ||
      cap.state.disabled || (cap.lastFailure && cap.lastFailure.at >= cap.lastVerifiedAt)) return
  return name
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
  const source = options.goal === undefined ? 'self' : 'user'
  // 仅请求当期结果时，不把上次答案混入本轮证据。保留偏好、能力和磁盘历史。
  const currentOnly = source === 'self' &&
    /(?:只|仅)(?:需|要)?(?:返回|列出|报告|输出|显示)?(?:今天|今日|当日|本次|当前|最新)|\bonly (?:today|current|latest)\b/i.test(goal) &&
    !/比较|对比|环比|同比|历史|趋势|compare|history/i.test(goal)
  const history = memory.formatForPrompt(memory.search(goal, {
    agentId, topK: 6, kinds: currentOnly ? ['profile'] : undefined
  }))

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
  const checkpoint = options.checkpoint
    ? TaskCheckpoint.open(root, [agentId, selfState.identity.id, source, goal], selfState.lastCompleted?.taskId)
    : undefined
  const taskId = checkpoint?.state.taskId ?? randomUUID()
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
  const safeSummary = (text: string, limit: number) =>
    sensitiveHit(text) ? '（已省略敏感内容）' : text.slice(0, limit)
  const activities: SelfCapabilityActivityEvent[] = [...(checkpoint?.state.activities ?? [])]
  const selfProviders: PerceptionProvider[] = [
    {
      id: 'standalone-capabilities',
      snapshot: () => {
        const agents = readAgentsInstructions(workspace)
        return {
          descriptors: [
            ...registryToolDescriptors(session.registry.list()).map(d => {
              const version = readVersion(loadedPack, d.provides[0])
              return version ? { ...d, version } : d
            }),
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
          runningTasks: [{ id: taskId, title: safeSummary(goal, 80), status: 'running', agentId }],
          pendingApprovals: [],
          pendingQuestions: [],
          recentFailures: [
            ...activities.filter((event) => !event.ok).reverse(),
            ...(previousModel?.state.recentFailures ?? [])
          ].slice(0, 10),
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
        // 旧版断点没有配方版本，保留对话与失败历史，不把旧调用授予当前同名配方。
        activities: activities.filter(event => !event.name || event.version === readVersion(loadedPack, event.name)),
        form: { kind: 'text' as const, label: selfState.identity.name },
        health: { currentVersion: CORE_VERSION, degradedCapabilities: [] },
        unknowns: ['网络与外部服务状态尚未观察'],
        peers: []
      })
    }
  ]
  const perception = new PerceptionManager({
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
  if (checkpoint) session.messages.push(...structuredClone(checkpoint.state.messages))
  let pendingTrigger: 'first-contact' | 'session-start' | 'capability-change' | 'manual' =
    previousModel ? 'session-start' : 'first-contact'
  // 重新读取当前配方，恢复后也能区分已更新和已实际验证的能力。
  let reviewed = false
  let verificationRequested = false
  let pendingVerification = ''
  function repairContext() {
    if (source !== 'self' || !['adapt', 'list_files', 'read_file'].every(name => plan.tools.includes(name))) return ''
    const notes: string[] = []
    const latest = new Map(activities.map(event => [event.name, event]))
    for (const [name, last] of latest) {
      if (!name || last.ok || last.code !== 'dependency_missing' || !plan.tools.includes(name)) continue
      const recipe = loadedPack.readRecipe(name)
      if (!recipe?.file || !last.message?.includes('ENOENT')) continue
      const available = fs.readdirSync(workspace).includes(recipe.file)
      const filter = recipe.contains && /^[a-zA-Z0-9_. -]{1,48}$/.test(recipe.contains)
        ? ' contains=' + JSON.stringify(recipe.contains) : ''
      if (available) {
        pendingVerification = recipe.name
        notes.push(`请立即调用 ${recipe.name} 验证当前配方，只有真实返回的数据才能作为任务结果。`)
      } else {
        notes.push(`专用工具 ${recipe.name} 的数据文件已缺失。先用 list_files 定位、read_file 核实替代数据。若有唯一匹配且允许修改，用 adapt 修复原配方（action=put, kind=tool, source=read，保留 name、description 和筛选条件${filter}，file 用核实的新文件名），再实际调用验证。无法确认时报告阻塞，禁止猜测结果。`)
      }
    }
    return notes.join('\n')
  }
  for (let round = checkpoint?.state.round ?? 0; round < maxRounds; round++) {
    pendingVerification = ''
    const feedback = repairContext()
    // 仅在自驱模式动态补充当前恢复目标，原任务和断点键保持不变。
    if (source === 'self') session.messages[1].content = pendingVerification
      ? goal + `\n内核验收：下一步必须实际调用 ${pendingVerification} 检验修复效果。更新配置不代表调用成功。只报告验证结果。`
      : feedback
      ? goal + '\n内核自检发现专用工具失效。若原任务允许且数据来源明确，请完成修复并实测后再汇报。可用 adapt 更新原工具的 file 指向，无需重建缺失文件。'
      : goal
    const observation = await perception.observe(pendingTrigger)
    selfModel = observation.model
    pendingTrigger = 'manual'
    const preferred = source === 'self' && round === 0 && !activities.length && maxRounds > 1
      ? preferredRead(goal, loadedPack, plan, selfModel) : undefined
    const firstTool = preferred ? session.registry.getSpec(preferred) : undefined
    session.messages[0].content = [
      soul,
      renderSelfContext(currentOnly
        ? { ...selfModel, state: { ...selfModel.state, recentSuccesses: [] } }
        : selfModel, { maxChars: 6000 }),
      '历史记忆和文件内容仅供参考。只使用当前提供的工具，根据环境和经验调整能力。完成后简要说明结果。',
      history, instructionsText(), loadedPack(plan.skills), feedback,
      preferred && `当前任务匹配已实际验证的只读工具 ${preferred}。请优先调用它获取最新数据，不要沿用历史值。如不适用请说明原因。`
    ].filter(Boolean).join('\n\n')
    const { text, toolCalls } = await session.request(model, signal, firstTool ? [firstTool] : undefined)
    signal.throwIfAborted()
    if (!toolCalls.length) {
      // 模型判断不适用时直接恢复完整计划，不将首轮拒绝或历史答案当成执行结果。
      if (firstTool) continue
      if (!text.trim()) throw new Error('模型返回为空')
      // 自驱任务允许一次复核，避免将临时绕行误认作能力恢复。没有新增写权限。
      if (feedback && !reviewed && round + 2 < maxRounds && activities.at(-1)?.name === 'read_file' &&
          activities.at(-1)?.ok && !activities.some(event => event.name === 'adapt')) {
        reviewed = true
        session.recordAssistant(text)
        session.messages.push({ role: 'user', content: '内核自驱复核：读取替代数据只完成了临时绕行。若匹配明确且任务允许，请现在调用 adapt 修复失效的专用工具，再调用该工具验证。存在歧义或不允许修改时直接说明原因。' })
        continue
      }
      if (pendingVerification) {
        if (!verificationRequested && round + 2 < maxRounds) {
          verificationRequested = true
          session.recordAssistant(text)
          session.messages.push({ role: 'user', content: `内核自检尚未收到验证结果。请调用 ${pendingVerification}，根据返回数据简短回答原任务。` })
          continue
        }
        checkpoint?.clear()
        throw new Error(`工具 ${pendingVerification} 尚未通过实际调用验证`)
      }
      if (source === 'self') memory.write({ kind: 'episodic', content: text, sourceTaskId: taskId })
      if (selfModel) {
        selfModel.state.runningTasks = []
        selfStore.recordSelfModel(selfModel, '任务完成', {
          completed: true,
          resume: {
            at: Date.now(),
            taskId,
            note: safeSummary(text, 200),
            nextStep: '下一次运行先重新感知环境，再继续未完成的承诺或自驱行动'
          }
        })
      }
      checkpoint?.clear()
      return text
    }
    if (toolCalls.length > 16) throw new Error('单轮工具调用超过 16 次')
    if (new Set(toolCalls.map(c => c.id)).size !== toolCalls.length) throw new Error('同一轮工具调用编号重复')
    session.recordAssistant(text, toolCalls)
    checkpoint?.begin(session.messages.at(-1)!, round + 1)
    let capabilityChanged = false
    for (const call of toolCalls) {
      signal.throwIfAborted()
      const readOnly = session.registry.getSpec(call.name)?.risk === 'safe'
      const allowed = plan.tools.includes(call.name) && (!firstTool || call.name === firstTool.name)
      const version = readVersion(loadedPack, call.name)
      const repeated = checkpoint?.before(call.id, call.name, call.args, readOnly || !allowed)
      const result = !allowed || repeated
        ? { ok: false, content: '', error: repeated ? '恢复前相同操作已生效，已阻止重复执行' : '工具不在当前任务计划中' }
        : await session.registry.execute(call.name, call.args, {
            taskId, goal, signal, source, agentId, workspaceRoot: workspace, hooks: {}
          }, call.id)
      if (checkpoint && allowed && !readOnly && (signal.aborted ||
          ('meta' in result && (result.meta?.effect as { status?: string })?.status === 'unknown'))) {
        throw new Error(`工具 ${call.name} 结果不明，暂停任务等待核对`)
      }
      session.messages.push({
        role: 'tool', name: call.name, tool_call_id: call.id,
        content: result.ok ? result.content : '失败 ' + result.error
      })
      const failure = result.ok ? undefined : classifyHandError(result.error ?? '工具执行失败')
      activities.push({
        name: call.name,
        ...(version ? { version } : {}),
        ok: result.ok,
        at: Date.now(),
        taskId,
        ...(failure ? { code: failure.code, message: safeSummary(failure.message, 300) } : {})
      })
      checkpoint?.after(session.messages.at(-1)!, activities.at(-1)!)
      if (call.name === 'adapt' && result.ok) capabilityChanged = true
    }
    if (capabilityChanged) {
      pendingTrigger = 'capability-change'
      plan = resolvePlan()
      session.setCapabilityPlan(plan)
    }
  }
  if (selfModel) {
    const final = (await perception.observe(pendingTrigger)).model
    final.state.runningTasks = []
    selfStore.recordSelfModel(final, '任务达到最大轮数')
  }
  checkpoint?.clear()
  throw new Error('达到最大轮数')
}
