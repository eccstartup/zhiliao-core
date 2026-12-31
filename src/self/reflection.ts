/**
 * 反思与演化（Reflection & Evolution）。
 *
 * 内核定义触发条件、意图、演化目标和生命周期；宿主提供时钟、空闲通知、
 * 模型预算与真实执行。轻量的事实变化直接更新自我模型，不调用模型；
 * 只有需要理解、取舍或形成新意图时才发起一次有边界的反思。
 *
 * 反思不是做梦：只面对实际观察、记忆、当前目标、历史结果和候选改变，
 * 不生成虚构经历作为事实。一次反思没有形成改变也是正常结果。
 */

import crypto from 'node:crypto'
import type { SelfModelChange } from './self-model.js'
import {
  type EvolutionRung,
  type EvolutionStatus,
  type SelfCommitment,
  type SelfEvolutionRecord,
  type SelfIntent,
  type SelfStateDocument,
  type SelfStateStore
} from './continuity.js'

export type ReflectionTriggerKind =
  | 'first-contact'
  | 'unknown-or-uncertain'
  | 'repeated-failure'
  | 'stalled-commitment'
  | 'capability-gap'
  | 'environment-change'
  | 'important-action'
  | 'before-update'
  | 'after-update'
  | 'manual'
  | 'idle'

export interface ReflectionEvidence {
  kind: string
  summary: string
  at?: number
  count?: number
  capabilityId?: string
  commitmentId?: string
  /** 可核对的事实引用，例如任务 id、能力 id、错误码。 */
  refs?: string[]
}

export interface ReflectionTrigger {
  kind: ReflectionTriggerKind
  reason: string
  evidence: ReflectionEvidence[]
  /**
   * 是否需要调用模型做理解 / 取舍 / 形成新意图。
   * 明确的事实变化可以直接更新自我模型，不需要模型。
   */
  requiresModel: boolean
  severity: 'low' | 'medium' | 'high'
}

export interface ReflectionTriggerInput {
  /** 当前自我模型；用于发现未知、能力缺口和最近失败。 */
  model?: {
    capabilities: Array<{
      id: string
      name: string
      kind: string
      state: { available: boolean; authorized: boolean; verified: boolean; degraded: boolean }
    }>
    unknowns: string[]
    state: {
      commitments: Array<{ id: string; title: string; status?: string }>
      recentFailures: Array<{ name?: string; capabilityId?: string; message?: string; taskId?: string; at: number; code?: string }>
    }
  }
  firstContact?: boolean
  capabilityChanges?: SelfModelChange[]
  environmentChanged?: boolean
  /** 真实调用失败记录。 */
  failures?: Array<{ name?: string; capabilityId?: string; message: string; at: number; code?: string }>
  /** 承诺需要的但当前不可用的能力。 */
  capabilityGaps?: Array<{ commitmentId?: string; capability: string; reason?: string }>
  /** 承诺进度停滞记录；由内核或宿主在更新时写入。 */
  stalledCommitments?: Array<{
    id: string
    title: string
    blockedCount?: number
    lastBlockedReason?: string
    updatedAt?: number
  }>
  /** 重要行动完成后。 */
  completedAction?: { taskId?: string; summary: string; at: number }
  preUpdate?: boolean
  postUpdate?: boolean
  /** 距上次反思的空闲时长。 */
  idleSinceLastReflectionMs?: number
  idleThresholdMs?: number
  /** 宿主给出的“处境值得重新评估”提示。 */
  hostSuggestsReflection?: boolean
  now?: number
}

export const DEFAULT_REFLECTION_IDLE_MS = 30 * 60_000
const REPEATED_FAILURE_THRESHOLD = 2
const STALLED_COMMITMENT_THRESHOLD = 2

/**
 * 从真实观察评估是否值得反思。返回所有命中的触发条件，
 * 由调用方根据预算决定是否真的发起一次反思。
 */
export function evaluateReflectionTriggers(input: ReflectionTriggerInput): ReflectionTrigger[] {
  const triggers: ReflectionTrigger[] = []
  const now = input.now ?? Date.now()
  if (input.firstContact) {
    triggers.push({
      kind: 'first-contact',
      reason: '首次接入一个环境，需要形成对自身的初步认识',
      evidence: [{ kind: 'first-contact', summary: '首次接入', at: now }],
      requiresModel: false,
      severity: 'medium'
    })
  }
  if (input.postUpdate) {
    triggers.push({
      kind: 'after-update',
      reason: '更新启动后需要重新确认变化并记录这次演化是否成功',
      evidence: [{ kind: 'after-update', summary: '版本更新完成', at: now }],
      requiresModel: false,
      severity: 'high'
    })
  }
  if (input.preUpdate) {
    triggers.push({
      kind: 'before-update',
      reason: '即将更新，需要完成交接并保存尚未完成的意图',
      evidence: [{ kind: 'before-update', summary: '即将退出进入更新', at: now }],
      requiresModel: false,
      severity: 'high'
    })
  }
  const capabilityChanges = input.capabilityChanges ?? []
  if (capabilityChanges.length) {
    triggers.push({
      kind: 'environment-change',
      reason: `观察到 ${capabilityChanges.length} 项能力 / 环境变化`,
      evidence: capabilityChanges.slice(0, 8).map((c) => ({
        kind: c.kind,
        summary: c.description,
        capabilityId: c.id
      })),
      requiresModel: false,
      severity: 'medium'
    })
  }
  if (input.environmentChanged && !capabilityChanges.length) {
    triggers.push({
      kind: 'environment-change',
      reason: '宿主环境（工作区、权限、版本或服务）发生变化',
      evidence: [{ kind: 'environment', summary: '环境观察发生变化', at: now }],
      requiresModel: false,
      severity: 'medium'
    })
  }
  const unknowns = input.model?.unknowns ?? []
  if (unknowns.length) {
    triggers.push({
      kind: 'unknown-or-uncertain',
      reason: `自我模型里还有 ${unknowns.length} 项未知或不确定`,
      evidence: unknowns.slice(0, 8).map((u) => ({ kind: 'unknown', summary: u })),
      requiresModel: true,
      severity: 'low'
    })
  }
  // 反复失败：同一能力 / 同一错误在最近观察中重复出现。
  const failures: Array<{
    name?: string
    capabilityId?: string
    message: string
    at: number
    code?: string
  }> = [
    ...(input.failures ?? []),
    ...(input.model?.state.recentFailures ?? []).map((f) => ({
      name: f.name,
      capabilityId: f.capabilityId,
      message: f.message ?? '失败',
      at: f.at,
      code: f.code
    }))
  ]
  if (failures.length) {
    const counts = new Map<string, { count: number; failure: (typeof failures)[number] }>()
    for (const failure of failures) {
      const key = `${failure.name ?? failure.capabilityId ?? '工具'}:${failure.code ?? failure.message}`
      const item = counts.get(key) ?? { count: 0, failure }
      item.count += 1
      counts.set(key, item)
    }
    const repeated = [...counts.values()].filter((v) => v.count >= REPEATED_FAILURE_THRESHOLD)
    if (repeated.length) {
      triggers.push({
        kind: 'repeated-failure',
        reason: '一种做法反复失败，需要判断原因并考虑换一种方式',
        evidence: repeated.slice(0, 6).map((v) => ({
          kind: 'failure',
          summary: `${v.failure.name ?? v.failure.capabilityId ?? '工具'} 失败 ${v.count} 次：${v.failure.message}`,
          at: v.failure.at,
          count: v.count,
          capabilityId: v.failure.capabilityId
        })),
        requiresModel: true,
        severity: 'high'
      })
    }
  }
  const stalledIds = new Map<string, NonNullable<ReflectionTriggerInput['stalledCommitments']>[number]>()
  for (const commitment of input.model?.state.commitments ?? []) {
    if (commitment.status === 'open') stalledIds.set(commitment.id, { id: commitment.id, title: commitment.title })
  }
  for (const item of input.stalledCommitments ?? []) stalledIds.set(item.id, item)
  const stalledHits = [...stalledIds.values()].filter(
    (c) => (c.blockedCount ?? 0) >= STALLED_COMMITMENT_THRESHOLD
  )
  if (stalledHits.length) {
    triggers.push({
      kind: 'stalled-commitment',
      reason: '承诺反复无法推进，需要重新评估做法或优先级',
      evidence: stalledHits.slice(0, 6).map((c) => ({
        kind: 'commitment',
        summary: `${c.title} 已停滞 ${c.blockedCount} 次：${c.lastBlockedReason ?? '原因未知'}`,
        commitmentId: c.id,
        count: c.blockedCount,
        at: c.updatedAt
      })),
      requiresModel: true,
      severity: 'medium'
    })
  }
  if (input.capabilityGaps?.length) {
    triggers.push({
      kind: 'capability-gap',
      reason: '当前能力不足以支持已经形成的承诺',
      evidence: input.capabilityGaps.slice(0, 8).map((g) => ({
        kind: 'capability-gap',
        summary: `承诺需要能力 ${g.capability}，但当前不可用${g.reason ? `：${g.reason}` : ''}`,
        commitmentId: g.commitmentId,
        capabilityId: g.capability
      })),
      requiresModel: true,
      severity: 'medium'
    })
  }
  if (input.completedAction) {
    triggers.push({
      kind: 'important-action',
      reason: '完成重要行动后，需要把结果纳入对自己的认识',
      evidence: [
        {
          kind: 'completed-action',
          summary: input.completedAction.summary,
          at: input.completedAction.at,
          refs: input.completedAction.taskId ? [input.completedAction.taskId] : undefined
        }
      ],
      requiresModel: false,
      severity: 'low'
    })
  }
  const idle = input.idleSinceLastReflectionMs ?? 0
  const threshold = input.idleThresholdMs ?? DEFAULT_REFLECTION_IDLE_MS
  if (input.hostSuggestsReflection || idle >= threshold) {
    triggers.push({
      kind: 'idle',
      reason: input.hostSuggestsReflection
        ? '宿主提示当前处境值得重新评估'
        : '有可供思考的时间，且目前的处境值得重新评估',
      evidence: [
        {
          kind: 'idle',
          summary: `距上次反思已有 ${Math.round(idle / 1000)} 秒`,
          at: now
        }
      ],
      requiresModel: true,
      severity: 'low'
    })
  }
  return triggers
}

export function shouldReflect(triggers: ReflectionTrigger[]): boolean {
  return triggers.some((t) => t.requiresModel && t.severity !== 'low') ||
    triggers.filter((t) => t.requiresModel).length >= 2
}

/** 反思预算：由宿主提供模型调用预算，内核自行限制反思频率。 */
export interface ReflectionBudget {
  /** 每小时最多反思次数。 */
  maxPerHour: number
  /** 模型调用预算（剩余次数）。 */
  modelCallsRemaining: number
  /** 上次反思时间。 */
  lastReflectionAt?: number
  /** 最近一小时的反思时间戳。 */
  recentReflections: number[]
  /** 单次反思最大时长，毫秒。 */
  maxDurationMs: number
}

export function defaultReflectionBudget(overrides: Partial<ReflectionBudget> = {}): ReflectionBudget {
  return {
    maxPerHour: 3,
    modelCallsRemaining: 10,
    recentReflections: [],
    maxDurationMs: 60_000,
    ...overrides
  }
}

export type ReflectionBudgetDecision = { allowed: true } | { allowed: false; reason: string }

export function canStartReflection(
  budget: ReflectionBudget,
  now = Date.now()
): ReflectionBudgetDecision {
  if (budget.modelCallsRemaining <= 0) {
    return { allowed: false, reason: '模型调用预算已用完' }
  }
  const windowStart = now - 60 * 60_000
  const recent = budget.recentReflections.filter((t) => t > windowStart)
  if (recent.length >= budget.maxPerHour) {
    return { allowed: false, reason: `最近一小时已完成 ${recent.length} 次反思，达到上限` }
  }
  if (budget.lastReflectionAt !== undefined && now - budget.lastReflectionAt < 0) {
    return { allowed: false, reason: '时钟回拨，暂不发起新的反思' }
  }
  return { allowed: true }
}

export function recordReflectionUsage(
  budget: ReflectionBudget,
  now = Date.now(),
  modelCalls = 1
): ReflectionBudget {
  const windowStart = now - 60 * 60_000
  return {
    ...budget,
    lastReflectionAt: now,
    recentReflections: [...budget.recentReflections.filter((t) => t > windowStart), now],
    modelCallsRemaining: Math.max(0, budget.modelCallsRemaining - modelCalls)
  }
}

/** 反思可以得出的结果；没有形成改变是正常结果。 */
export type ReflectionOutcome =
  | {
      kind: 'update-self-model'
      summary: string
      corrections: Array<{ target: string; correction: string; evidence: ReflectionEvidence[] }>
    }
  | { kind: 'no-change'; summary: string; reason: string }
  | {
      kind: 'new-intent'
      title: string
      description?: string
      evidence: ReflectionEvidence[]
      priority?: number
      rung?: EvolutionRung
    }
  | {
      kind: 'capability-change'
      title: string
      description?: string
      need: AdaptationNeed
      evidence: ReflectionEvidence[]
      expectedEffect: string
      cost: string
      risk: string
      acceptanceCriteria: string[]
      candidate?: SelfEvolutionRecord['candidate']
    }
  | {
      kind: 'adjust-commitment'
      commitmentId: string
      patch: Partial<Pick<SelfCommitment, 'status' | 'priority' | 'progress' | 'nextStep'>>
      reason: string
    }
  | { kind: 'ask-user'; question: string; why: string }

export type AdaptationNeed =
  | 'update-self-model'
  | 'learn-memory'
  | 'declarative-capability'
  | 'new-extension-code'
  | 'kernel-source-change'
  | 'software-release'

/**
 * 演化阶梯：先选择最低、最可逆、足够解决问题的一层。
 * 能用记住一条经验解决的事情，不应改写源码。
 */
export function chooseEvolutionRung(need: AdaptationNeed): EvolutionRung {
  switch (need) {
    case 'update-self-model':
      return 1
    case 'learn-memory':
      return 2
    case 'declarative-capability':
      return 3
    case 'new-extension-code':
      return 4
    case 'kernel-source-change':
      return 5
    case 'software-release':
      return 6
  }
}

/** 如果提出的阶梯高于所需，降低到足够解决问题的最低层。 */
export function preferLowestSufficientRung(
  proposed: EvolutionRung,
  need: AdaptationNeed
): { rung: EvolutionRung; lowered: boolean } {
  const lowest = chooseEvolutionRung(need)
  return proposed > lowest ? { rung: lowest, lowered: true } : { rung: proposed, lowered: false }
}

export interface IntentDraft {
  title: string
  description?: string
  evidence: ReflectionEvidence[]
  trigger?: string
  rung?: EvolutionRung
  priority?: number
  basedOnRevision?: number
  decidedBy?: string
}

export interface EvolutionDraft {
  intentId?: string
  title: string
  description?: string
  rung: EvolutionRung
  evidence: ReflectionEvidence[]
  expectedEffect?: string
  cost?: string
  risk?: string
  acceptanceCriteria: string[]
  candidate?: SelfEvolutionRecord['candidate']
  source?: string
  decidedBy?: string
}

/**
 * 从一次反思结果生成意图。新意图必须有依据；没有证据的意图不予创建。
 */
export function createIntentFromReflection(draft: IntentDraft, now = Date.now()): SelfIntent {
  if (!draft.title.trim()) throw new Error('意图必须有标题')
  const evidence = draft.evidence.filter((e) => e.summary?.trim())
  if (!evidence.length) throw new Error('新意图必须有依据：至少一条来自观察的证据')
  return {
    id: `intent_${crypto.randomUUID()}`,
    title: draft.title.trim(),
    ...(draft.description ? { description: draft.description } : {}),
    evidence: evidence.map((e) => e.summary),
    ...(draft.trigger ? { trigger: draft.trigger } : {}),
    ...(draft.rung ? { rung: draft.rung } : {}),
    status: 'proposed',
    priority: draft.priority ?? 3,
    createdAt: now,
    updatedAt: now,
    ...(draft.basedOnRevision !== undefined ? { basedOnRevision: draft.basedOnRevision } : {})
  }
}

export function createEvolutionFromReflection(
  draft: EvolutionDraft,
  now = Date.now()
): SelfEvolutionRecord {
  const evidence = draft.evidence.filter((e) => e.summary?.trim())
  const acceptance = draft.acceptanceCriteria.filter((c) => c.trim())
  if (!evidence.length) throw new Error('演化目标必须有依据')
  if (!acceptance.length) throw new Error('演化目标必须有可检查的验收标准')
  if (draft.rung <= 2 && !draft.expectedEffect) {
    // 低层修改也应有预期效果，但不强制写成本 / 风险。
  }
  return {
    id: `evo_${crypto.randomUUID()}`,
    ...(draft.intentId ? { intentId: draft.intentId } : {}),
    title: draft.title.trim(),
    ...(draft.description ? { description: draft.description } : {}),
    rung: draft.rung,
    evidence: evidence.map((e) => e.summary),
    ...(draft.expectedEffect ? { expectedEffect: draft.expectedEffect } : {}),
    ...(draft.cost ? { cost: draft.cost } : {}),
    ...(draft.risk ? { risk: draft.risk } : {}),
    acceptanceCriteria: acceptance,
    status: 'proposed',
    attempts: 0,
    failureReasons: [],
    ...(draft.candidate ? { candidate: draft.candidate } : {}),
    createdAt: now,
    updatedAt: now,
    decidedBy: draft.decidedBy ?? 'kernel',
    source: draft.source ?? 'reflection'
  }
}

export interface ReflectionRunInput {
  trigger: ReflectionTrigger
  /** 模型一次有边界的反思，返回结构化结果。宿主提供模型与预算。 */
  reflect: (context: {
    trigger: ReflectionTrigger
    budget: ReflectionBudget
    state: SelfStateDocument
  }) => Promise<ReflectionOutcome>
  state: SelfStateDocument
  budget: ReflectionBudget
  now?: number
}

export interface ReflectionRunResult {
  ran: boolean
  reason?: string
  outcome?: ReflectionOutcome
  intent?: SelfIntent
  evolution?: SelfEvolutionRecord
  budget: ReflectionBudget
}

/**
 * 执行一次有边界的反思。预算不足时不调用模型。
 * 结果先结构化校验，再转换为意图 / 演化目标；不会自动安装或授权。
 */
export async function runReflection(input: ReflectionRunInput): Promise<ReflectionRunResult> {
  const now = input.now ?? Date.now()
  const decision = canStartReflection(input.budget, now)
  if (!decision.allowed) {
    return { ran: false, reason: decision.reason, budget: input.budget }
  }
  const outcome = await input.reflect({
    trigger: input.trigger,
    budget: input.budget,
    state: input.state
  })
  if (!outcome || typeof outcome !== 'object') {
    throw new Error('反思结果无效：必须给出结构化结果')
  }
  const budget = recordReflectionUsage(input.budget, now, 1)
  if (outcome.kind === 'no-change') return { ran: true, outcome, budget }
  if (outcome.kind === 'ask-user' || outcome.kind === 'update-self-model' || outcome.kind === 'adjust-commitment') {
    return { ran: true, outcome, budget }
  }
  if (outcome.kind === 'new-intent') {
    const intent = createIntentFromReflection(
      {
        title: outcome.title,
        description: outcome.description,
        evidence: outcome.evidence,
        trigger: input.trigger.kind,
        rung: outcome.rung,
        priority: outcome.priority,
        basedOnRevision: input.state.selfModelHistory.at(-1)?.revision
      },
      now
    )
    return { ran: true, outcome, intent, budget }
  }
  const rung = chooseEvolutionRung(outcome.need)
  const evidence = [...input.trigger.evidence, ...outcome.evidence]
  const intent = createIntentFromReflection(
    {
      title: outcome.title,
      description: outcome.description,
      evidence,
      trigger: input.trigger.kind,
      rung,
      basedOnRevision: input.state.selfModelHistory.at(-1)?.revision
    },
    now
  )
  const evolution = createEvolutionFromReflection(
    {
      intentId: intent.id,
      title: outcome.title,
      description: outcome.description,
      rung,
      evidence,
      expectedEffect: outcome.expectedEffect,
      cost: outcome.cost,
      risk: outcome.risk,
      acceptanceCriteria: outcome.acceptanceCriteria,
      candidate: outcome.candidate
    },
    now
  )
  return { ran: true, outcome, intent, evolution, budget }
}

export interface EvolutionManagerOptions {
  store: SelfStateStore
  clock?: () => number
  maxAttempts?: number
}

/**
 * 演化生命周期管理：意图 → 演化目标 → 尝试 → 验证 → 成功 / 失败后重新评估。
 * 只保存目标和状态；具体命令、文件、构建和任务由宿主执行。
 */
export class EvolutionManager {
  private readonly store: SelfStateStore
  private readonly clock: () => number
  private readonly maxAttempts: number

  constructor(options: EvolutionManagerOptions) {
    this.store = options.store
    this.clock = options.clock ?? (() => Date.now())
    this.maxAttempts = options.maxAttempts ?? 3
  }

  /** 读取一个演化目标的当前状态（只读副本）；不存在或状态不可读时返回 undefined。 */
  get(id: string): SelfEvolutionRecord | undefined {
    const read = this.store.read()
    if (!read.ok) return undefined
    const found = read.state.evolutions.find((e) => e.id === id)
    return found ? structuredClone(found) : undefined
  }

  proposeIntent(draft: IntentDraft): SelfIntent {
    const intent = createIntentFromReflection(draft, this.clock())
    this.store.recordIntent(intent)
    return intent
  }

  acceptIntent(id: string): SelfIntent {
    let result: SelfIntent | undefined
    this.store.mutate((draft) => {
      const intent = draft.intents.find((i) => i.id === id)
      if (!intent) throw new Error(`没有这个意图：${id}`)
      intent.status = 'accepted'
      intent.updatedAt = this.clock()
      result = { ...intent }
    }, `intent:accept:${id}`)
    return result!
  }

  rejectIntent(id: string, reason?: string): SelfIntent {
    let result: SelfIntent | undefined
    this.store.mutate((draft) => {
      const intent = draft.intents.find((i) => i.id === id)
      if (!intent) throw new Error(`没有这个意图：${id}`)
      intent.status = 'rejected'
      intent.updatedAt = this.clock()
      if (reason) intent.description = `${intent.description ?? ''}\n拒绝原因：${reason}`.trim()
      result = { ...intent }
    }, `intent:reject:${id}`)
    return result!
  }

  /** 从反思结果落盘意图 / 演化目标。 */
  recordReflection(
    result: ReflectionRunResult,
    changedCommitment?: { id: string; patch: Partial<Pick<SelfCommitment, 'status' | 'priority' | 'progress' | 'nextStep'>> }
  ): { intent?: SelfIntent; evolution?: SelfEvolutionRecord } {
    if (result.intent) this.store.recordIntent(result.intent)
    if (result.evolution) {
      this.store.recordEvolution(result.evolution)
      if (result.intent) this.acceptIntent(result.intent.id)
    }
    if (result.outcome?.kind === 'adjust-commitment') {
      if (!changedCommitment) {
        this.store.updateCommitment(result.outcome.commitmentId, result.outcome.patch)
      } else if (changedCommitment.id === result.outcome.commitmentId) {
        this.store.updateCommitment(changedCommitment.id, { ...result.outcome.patch, ...changedCommitment.patch })
      }
    }
    if (changedCommitment && result.outcome?.kind !== 'adjust-commitment') {
      this.store.updateCommitment(changedCommitment.id, changedCommitment.patch)
    }
    return { intent: result.intent, evolution: result.evolution }
  }

  createEvolution(draft: EvolutionDraft): SelfEvolutionRecord {
    const record = createEvolutionFromReflection(draft, this.clock())
    this.store.recordEvolution(record)
    return record
  }

  startEvolution(id: string): SelfEvolutionRecord {
    let result: SelfEvolutionRecord | undefined
    this.store.mutate((draft) => {
      const record = draft.evolutions.find((e) => e.id === id)
      if (!record) throw new Error(`没有这个演化目标：${id}`)
      if (record.status === 'succeeded' || record.status === 'abandoned') {
        throw new Error(`演化目标 ${id} 已结束，不能重新开始`)
      }
      record.status = 'executing'
      record.attempts += 1
      record.updatedAt = this.clock()
      const intent = draft.intents.find((i) => i.id === record.intentId)
      if (intent) {
        intent.status = 'executing'
        intent.updatedAt = this.clock()
      }
      result = { ...record }
    }, `evolution:start:${id}`)
    return result!
  }

  /**
   * 权限或凭据不足导致获取停下：退回可继续的 accepted，记录缺什么，
   * 不计作失败尝试，也不把未完成状态伪装成执行中。
   */
  waitForApproval(
    id: string,
    input: { reason: string; extensionId?: string; missing?: string[] }
  ): SelfEvolutionRecord {
    const now = this.clock()
    let result: SelfEvolutionRecord | undefined
    this.store.mutate((draft) => {
      const record = draft.evolutions.find((e) => e.id === id)
      if (!record) throw new Error(`没有这个演化目标：${id}`)
      if (record.status === 'succeeded' || record.status === 'abandoned') {
        throw new Error(`演化目标 ${id} 已结束`)
      }
      record.status = 'accepted'
      record.pendingApproval = {
        at: now,
        reason: input.reason,
        ...(input.extensionId ? { extensionId: input.extensionId } : {}),
        ...(input.missing?.length ? { missing: [...input.missing] } : {})
      }
      record.updatedAt = now
      const intent = draft.intents.find((i) => i.id === record.intentId)
      if (intent && intent.status === 'executing') {
        intent.status = 'accepted'
        intent.updatedAt = now
      }
      result = { ...record }
    }, `evolution:wait-approval:${id}`)
    return result!
  }

  verifyEvolution(id: string, note?: string): SelfEvolutionRecord {
    let result: SelfEvolutionRecord | undefined
    this.store.mutate((draft) => {
      const record = draft.evolutions.find((e) => e.id === id)
      if (!record) throw new Error(`没有这个演化目标：${id}`)
      record.status = 'verifying'
      if (note) record.verification = note
      record.updatedAt = this.clock()
      result = { ...record }
    }, `evolution:verify:${id}`)
    return result!
  }

  /**
   * 记录一次尝试结果。成功需要宿主验证通过；失败保留现场与原因，
   * 达到尝试上限后状态为 failed，并可由 evaluate 重新产生反思触发。
   */
  completeEvolution(
    id: string,
    input: {
      ok: boolean
      verification?: string
      failureReason?: string
      candidate?: SelfEvolutionRecord['candidate']
    }
  ): { record: SelfEvolutionRecord; exhausted: boolean } {
    const now = this.clock()
    let record!: SelfEvolutionRecord
    let exhausted = false
    this.store.mutate((draft) => {
      const item = draft.evolutions.find((e) => e.id === id)
      if (!item) throw new Error(`没有这个演化目标：${id}`)
      if (item.status === 'succeeded' || item.status === 'abandoned') {
        throw new Error(`演化目标 ${id} 已结束`)
      }
      if (input.ok) {
        item.status = 'succeeded'
        item.verification = input.verification
        draft.lastCompleted = {
          at: now,
          ...(item.candidate?.commit ? { summary: `演化完成：${item.title} @ ${item.candidate.commit}` } : { summary: `演化完成：${item.title}` })
        }
      } else {
        if (input.failureReason) item.failureReasons.push(input.failureReason)
        exhausted = item.attempts >= this.maxAttempts
        item.status = exhausted ? 'failed' : 'accepted'
      }
      if (input.candidate) item.candidate = { ...item.candidate, ...input.candidate }
      delete item.pendingApproval
      item.updatedAt = now
      const intent = draft.intents.find((i) => i.id === item.intentId)
      if (intent) {
        intent.status = item.status === 'succeeded' ? 'succeeded' : exhausted ? 'failed' : 'accepted'
        intent.updatedAt = now
      }
      record = { ...item }
    }, `evolution:complete:${id}`)
    return { record, exhausted }
  }

  abandonEvolution(id: string, reason: string): SelfEvolutionRecord {
    let result: SelfEvolutionRecord | undefined
    this.store.mutate((draft) => {
      const item = draft.evolutions.find((e) => e.id === id)
      if (!item) throw new Error(`没有这个演化目标：${id}`)
      item.status = 'abandoned'
      if (reason) item.failureReasons.push(reason)
      delete item.pendingApproval
      item.updatedAt = this.clock()
      const intent = draft.intents.find((i) => i.id === item.intentId)
      if (intent) {
        intent.status = 'abandoned'
        intent.updatedAt = this.clock()
      }
      result = { ...item }
    }, `evolution:abandon:${id}`)
    return result!
  }

  /** 把一次真实调用失败记入承诺：反复失败 / 停滞会触发反思。 */
  noteCommitmentBlocked(id: string, reason: string): SelfCommitment {
    let result!: SelfCommitment
    this.store.mutate((draft) => {
      const item = draft.commitments.find((c) => c.id === id)
      if (!item) throw new Error(`没有这个承诺：${id}`)
      item.blockedCount = (item.blockedCount ?? 0) + 1
      item.lastBlockedReason = reason
      item.updatedAt = this.clock()
      result = { ...item }
    }, `commitment:blocked:${id}`)
    return result
  }
}

/**
 * 从当前连续自我与自我模型状态生成反思触发条件。
 * 这样“承诺反复无法推进”“能力不足以支持承诺”不必等宿主指定一个反思任务。
 */
export function evaluateReflectionFromState(
  state: SelfStateDocument,
  input: Omit<ReflectionTriggerInput, 'stalledCommitments'> & { requiredCapabilities?: Record<string, string[]> } = {}
): ReflectionTrigger[] {
  const gaps = [...(input.capabilityGaps ?? [])]
  if (input.requiredCapabilities && input.model) {
    for (const commitment of state.commitments) {
      if (commitment.status !== 'open') continue
      for (const capability of input.requiredCapabilities[commitment.id] ?? []) {
        const found = input.model.capabilities.find(
          (c) => (c.name === capability || c.id === capability) && c.state.available && c.state.authorized
        )
        if (!found) {
          gaps.push({
            commitmentId: commitment.id,
            capability,
            reason: '自我模型里没有已授权的可用能力'
          })
        }
      }
    }
  }
  const recentFailures = input.model?.state.recentFailures ?? []
  const modelForInput = input.model
    ? {
        ...input.model,
        state: {
          commitments: state.commitments.map((c) => ({ id: c.id, title: c.title, status: c.status })),
          recentFailures
        }
      }
    : undefined
  return evaluateReflectionTriggers({
    ...input,
    model: modelForInput,
    stalledCommitments: state.commitments.filter((c) => (c.blockedCount ?? 0) > 0),
    capabilityGaps: gaps
  })
}

/** 解析宿主或模型给出的演化状态字符串，拒绝未知状态。 */
export function isEvolutionStatus(value: unknown): value is EvolutionStatus {
  return ['proposed', 'accepted', 'executing', 'verifying', 'succeeded', 'failed', 'abandoned'].includes(
    String(value)
  )
}
