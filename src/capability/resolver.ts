import crypto from 'node:crypto'
import type { CapabilityCatalog } from './catalog.js'
import type {
  CapabilityDescriptor,
  CapabilityKind,
  TaskCapabilityContext,
  TaskCapabilityExclusion,
  TaskCapabilityPlan
} from './types.js'

export interface CapabilitySelectionDecision {
  allowed: boolean
  /** 机器可读的稳定原因码（例如 identity_scope）。 */
  code?: string
  /** 面向用户的简短原因。 */
  reason?: string
}

export type CapabilitySelectionResult =
  | boolean
  | CapabilitySelectionDecision
  | undefined

/**
 * 宿主 / Resolver 的授权选择器。
 * 没有提供回调的能力种类使用默认规则（enabled 且 health=ready）。
 * 返回 undefined 表示交给默认规则。
 */
export interface CapabilitySelector {
  tool?(descriptor: CapabilityDescriptor): CapabilitySelectionResult
  skill?(descriptor: CapabilityDescriptor): CapabilitySelectionResult
  context?(descriptor: CapabilityDescriptor): CapabilitySelectionResult
  trigger?(descriptor: CapabilityDescriptor): CapabilitySelectionResult
  session?(descriptor: CapabilityDescriptor): CapabilitySelectionResult
}

export interface ResolveCapabilityPlanInput {
  taskId: string
  agentId: string
  /** 任务来源：chat / automation / watch / im / subagent / peer … */
  source: string
  catalog: CapabilityCatalog
  /** 宿主对目录的选择 / 授权判断；不传 = 只按 descriptor.enabled + health。 */
  select?: CapabilitySelector
  /** 用于给 Skill 索引排序；不改授权。 */
  goal?: string
  now?: number
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function decide(
  descriptor: CapabilityDescriptor,
  fn?: (descriptor: CapabilityDescriptor) => CapabilitySelectionResult
): CapabilitySelectionDecision {
  if (!descriptor.enabled) {
    return { allowed: false, code: 'disabled', reason: descriptor.disabledReason ?? '已停用' }
  }
  if (descriptor.health !== 'ready') {
    return {
      allowed: false,
      code: `health:${descriptor.health}`,
      reason: descriptor.healthReason ?? '能力当前不可用'
    }
  }
  const decided = fn?.(descriptor)
  if (decided === undefined) return { allowed: true }
  if (typeof decided === 'boolean') {
    return decided
      ? { allowed: true }
      : { allowed: false, code: 'policy', reason: '未通过当前任务的授权策略' }
  }
  if (decided.allowed) return decided
  return {
    allowed: false,
    code: decided.code ?? 'policy',
    reason: decided.reason ?? '未通过当前任务的授权策略'
  }
}

function skillScore(descriptor: CapabilityDescriptor, goal: string): number {
  if (!goal) return 0
  const lower = goal.toLowerCase()
  let score = 0
  for (const keyword of descriptor.keywords ?? []) {
    if (keyword && lower.includes(keyword.toLowerCase())) score += 2
  }
  if (descriptor.title && lower.includes(descriptor.title.toLowerCase())) score += 2
  return score
}

function contextFromDescriptor(descriptor: CapabilityDescriptor): TaskCapabilityContext {
  return {
    source: descriptor.id,
    kind: descriptor.context?.kind ?? 'instructions',
    title: descriptor.title,
    priority: descriptor.context?.priority ?? 0,
    ...(descriptor.context?.path ? { path: descriptor.context.path } : {}),
    ...(descriptor.context?.sha256 ? { sha256: descriptor.context.sha256 } : {}),
    ...(descriptor.context?.snapshotId ? { snapshotId: descriptor.context.snapshotId } : {}),
    ...(descriptor.context?.snapshotAt !== undefined
      ? { snapshotAt: descriptor.context.snapshotAt }
      : {}),
    ...(descriptor.context?.sourceUrl ? { sourceUrl: descriptor.context.sourceUrl } : {}),
    ...(descriptor.context?.license ? { license: descriptor.context.license } : {}),
    ...(descriptor.context?.chars !== undefined ? { chars: descriptor.context.chars } : {}),
    ...(descriptor.context?.bytes !== undefined ? { bytes: descriptor.context.bytes } : {}),
    ...(descriptor.context?.truncated !== undefined
      ? { truncated: descriptor.context.truncated }
      : {}),
    ...(descriptor.context?.content !== undefined
      ? { content: descriptor.context.content }
      : {})
  }
}

const KIND_HAS_PLAN_FIELD: Record<CapabilityKind, boolean> = {
  tool: true,
  skill: true,
  context: true,
  trigger: true,
  session: true,
  surface: false
}

/**
 * 根据目录 + 宿主选择器计算任务级能力计划。纯函数，不读管理器、不修改配置。
 *
 * 这个函数是“任务开始时算一次”的入口：返回纯数据，可写入任务事件；
 * 显式能力变化（例如用户在当前任务里启用了新 MCP）可以由调用方重新计算并获得
 * 新的 revision。
 */
export function resolveTaskCapabilityPlan(input: ResolveCapabilityPlanInput): TaskCapabilityPlan {
  const { catalog, select = {}, goal = '' } = input
  const tools: string[] = []
  const skills: string[] = []
  const context: TaskCapabilityContext[] = []
  const triggers: string[] = []
  const sessions: string[] = []
  const grants: Record<string, string[]> = {}
  const provenance: Record<string, string> = {}
  const excluded: TaskCapabilityExclusion[] = []
  const seenTools = new Set<string>()
  const seenSkills = new Set<string>()

  const exclude = (descriptor: CapabilityDescriptor, decision: CapabilitySelectionDecision, name?: string): void => {
    excluded.push({
      id: descriptor.id,
      kind: descriptor.kind,
      ...(name ? { name } : {}),
      code: decision.code ?? 'policy',
      reason: decision.reason ?? '未通过当前任务的授权策略'
    })
  }

  for (const descriptor of catalog.list()) {
    const fn =
      descriptor.kind === 'tool'
        ? select.tool
        : descriptor.kind === 'skill'
          ? select.skill
          : descriptor.kind === 'context'
            ? select.context
            : descriptor.kind === 'trigger'
              ? select.trigger
              : descriptor.kind === 'session'
                ? select.session
                : undefined
    const decision = decide(descriptor, fn)

    if (descriptor.kind === 'tool') {
      if (!descriptor.tool) {
        // MCP Server 汇总行、停用的自定义工具等只做诊断，不进入可用工具列表。
        exclude(
          descriptor,
          decision.allowed
            ? { allowed: false, code: 'diagnostic', reason: '仅用于目录诊断，不能直接调用' }
            : decision
        )
        continue
      }
      const name = descriptor.tool.name
      if (!decision.allowed) {
        exclude(descriptor, decision, name)
        continue
      }
      if (seenTools.has(name)) continue
      seenTools.add(name)
      tools.push(name)
      grants[descriptor.id] = ['tool:call', `risk:${descriptor.tool.risk}`]
      provenance[name] = descriptor.packageId
      continue
    }

    if (descriptor.kind === 'skill') {
      const name = descriptor.provides[0] ?? descriptor.title ?? descriptor.id
      if (!decision.allowed) {
        exclude(descriptor, decision, name)
        continue
      }
      if (seenSkills.has(name)) continue
      seenSkills.add(name)
      skills.push(name)
      grants[descriptor.id] = ['skill:index', 'skill:load']
      provenance[name] = descriptor.packageId
      continue
    }

    if (descriptor.kind === 'context') {
      if (!decision.allowed) {
        exclude(descriptor, decision)
        continue
      }
      context.push(contextFromDescriptor(descriptor))
      grants[descriptor.id] = ['context:read']
      continue
    }

    if (descriptor.kind === 'trigger') {
      if (!decision.allowed) {
        exclude(descriptor, decision)
        continue
      }
      const name = descriptor.provides[0] ?? descriptor.title ?? descriptor.id
      if (!triggers.includes(name)) triggers.push(name)
      grants[descriptor.id] = ['trigger:list']
      continue
    }

    if (descriptor.kind === 'session') {
      if (!decision.allowed) {
        exclude(descriptor, decision)
        continue
      }
      const name = descriptor.provides[0] ?? descriptor.title ?? descriptor.id
      if (!sessions.includes(name)) sessions.push(name)
      // 计划里只授予“可以请求/看见这个特权会话”的绑定；
      // 真正启动 / 订阅仍由宿主特权服务按会话所有权、范围与调用者复核。
      grants[descriptor.id] = ['session:use']
      continue
    }

    // surface 等仍未进入这一版 TaskCapabilityPlan 的种类，作为未纳入计划报告。
    exclude(descriptor, {
      allowed: false,
      code: KIND_HAS_PLAN_FIELD[descriptor.kind] ? 'policy' : 'kind_not_in_plan',
      reason: '这类能力暂未纳入本版任务能力计划'
    })
  }

  skills.sort((a, b) => {
    const da = catalog.findProvided('skill', a)
    const db = catalog.findProvided('skill', b)
    const sa = da ? skillScore(da, goal) : 0
    const sb = db ? skillScore(db, goal) : 0
    return sb - sa || a.localeCompare(b)
  })
  context.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.source.localeCompare(b.source)
  )
  excluded.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))

  const basis = JSON.stringify({
    agentId: input.agentId,
    source: input.source,
    tools: [...tools].sort(),
    skills,
    context: context.map((c) => [
      c.source,
      c.priority,
      c.sha256 ?? sha256(c.content ?? ''),
      c.snapshotId ?? '',
      c.snapshotAt ?? 0,
      c.sourceUrl ?? '',
      c.license ?? '',
      c.chars ?? 0,
      c.bytes ?? 0,
      c.truncated ?? false
    ]),
    triggers: [...triggers].sort(),
    sessions: [...sessions].sort(),
    grants: Object.entries(grants).sort(([a], [b]) => a.localeCompare(b)),
    provenance: Object.entries(provenance).sort(([a], [b]) => a.localeCompare(b)),
    excluded: excluded.map((e) => [e.id, e.code]).sort()
  })
  const revision = sha256(basis).slice(0, 16)

  return {
    taskId: input.taskId,
    agentId: input.agentId,
    revision,
    source: input.source,
    tools,
    skills,
    context,
    triggers,
    sessions,
    grants,
    provenance,
    excluded,
    createdAt: input.now ?? Date.now()
  }
}
