/**
 * 默认最小运行时的模型反思适配器。
 *
 * 只把内核的反思事实与结构化结果约定翻译成一次有边界的模型调用；
 * 触发判断、预算、意图 / 演化记录仍走 self/reflection.ts，不在宿主另做一套。
 */

import type { Model } from '../session.js'
import type { SourceMessage } from '../routerplusClient.js'
import type { ReflectionOutcome, ReflectionTrigger, AdaptationNeed } from '../self/reflection.js'
import type { SelfStateDocument } from '../self/continuity.js'
import type { ReflectionBudget } from '../self/reflection.js'

const NEEDS: AdaptationNeed[] = [
  'update-self-model',
  'learn-memory',
  'declarative-capability',
  'new-extension-code',
  'kernel-source-change',
  'software-release'
]

function clip(value: unknown, max = 400): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function stripFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  return fenced?.[1]?.trim() || trimmed
}

function parseJson(text: string): Record<string, unknown> {
  const candidate = stripFence(text)
  const tries = [candidate]
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first >= 0 && last > first) tries.push(candidate.slice(first, last + 1))
  for (const attempt of tries) {
    try {
      const parsed: unknown = JSON.parse(attempt)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      /* 尝试下一个候选 */
    }
  }
  throw new Error('反思模型没有返回合法 JSON 对象')
}

function evidenceFrom(trigger: ReflectionTrigger, extra?: unknown): ReflectionTrigger['evidence'] {
  const base = trigger.evidence?.length
    ? trigger.evidence.slice(0, 6).map((item) => ({ ...item }))
    : [{ kind: 'reflection', summary: trigger.reason, at: Date.now() }]
  if (Array.isArray(extra)) {
    for (const item of extra.slice(0, 6)) {
      if (typeof item === 'string' && item.trim()) {
        base.push({ kind: 'reflection', summary: item.slice(0, 400) })
      }
    }
  }
  return base
}

/** 把模型 JSON 映射成内核的 ReflectionOutcome；不合法时抛出明确错误。 */
export function parseReflectionOutcome(
  text: string,
  trigger: ReflectionTrigger
): ReflectionOutcome {
  const raw = parseJson(text)
  const kind = String(raw['kind'] ?? '')
  if (kind === 'noChange' || kind === 'no-change') {
    const summary = clip(raw['summary']) || '评估后认为当前不需要改变'
    return { kind: 'no-change', summary, reason: clip(raw['reason']) || summary }
  }
  if (kind === 'askUser' || kind === 'ask-user') {
    const question = clip(raw['question'], 600)
    if (!question) throw new Error('askUser 缺少 question')
    return { kind: 'ask-user', question, why: clip(raw['why']) || '模型无法从现有事实判断' }
  }
  if (kind === 'updateSelfModel' || kind === 'update-self-model') {
    const updates = Array.isArray(raw['updates']) ? raw['updates'] : []
    const corrections = updates
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        target: clip(item['target'], 120) || 'self',
        correction: clip(item['correction']),
        evidence: evidenceFrom(trigger)
      }))
      .filter((item) => item.correction)
    if (!corrections.length) throw new Error('updateSelfModel 至少需要一条 correction')
    return {
      kind: 'update-self-model',
      summary: clip(raw['summary']) || '根据真实事实修正对自己的认识',
      corrections
    }
  }
  if (kind === 'newIntent' || kind === 'new-intent') {
    const title = clip(raw['title'], 200)
    if (!title) throw new Error('newIntent 缺少 title')
    const proposedRung = typeof raw['rung'] === 'number' ? Math.min(6, Math.max(1, Math.round(raw['rung']))) : undefined
    return {
      kind: 'new-intent',
      title,
      ...(clip(raw['description']) ? { description: clip(raw['description'], 800) } : {}),
      evidence: evidenceFrom(trigger, raw['evidence']),
      ...(typeof raw['priority'] === 'number'
        ? { priority: Math.min(5, Math.max(1, Math.round(raw['priority']))) }
        : {}),
      ...(proposedRung !== undefined ? { rung: proposedRung as 1 | 2 | 3 | 4 | 5 | 6 } : {})
    }
  }
  if (kind === 'adjustCommitment' || kind === 'adjust-commitment') {
    const commitmentId = clip(raw['commitmentId'], 120)
    if (!commitmentId) throw new Error('adjustCommitment 缺少 commitmentId')
    const patch = raw['patch'] && typeof raw['patch'] === 'object' ? (raw['patch'] as Record<string, unknown>) : {}
    const clean: Record<string, unknown> = {}
    for (const key of ['status', 'priority', 'progress', 'nextStep']) {
      if (patch[key] !== undefined) clean[key] = patch[key]
    }
    return {
      kind: 'adjust-commitment',
      commitmentId,
      patch: clean,
      reason: clip(raw['reason']) || '反思后调整承诺'
    }
  }
  if (kind === 'capabilityChange' || kind === 'capability-change') {
    const need = String(raw['need'] ?? '')
    if (!NEEDS.includes(need as AdaptationNeed)) {
      throw new Error(`capabilityChange 的 need 无效：${need}`)
    }
    const title = clip(raw['title'], 200)
    if (!title) throw new Error('capabilityChange 缺少 title')
    const acceptance = Array.isArray(raw['acceptanceCriteria'])
      ? raw['acceptanceCriteria'].map((item) => clip(item, 300)).filter(Boolean)
      : []
    if (!acceptance.length) throw new Error('capabilityChange 必须有 acceptanceCriteria')
    const expectedEffect = clip(raw['expectedEffect'])
    if (!expectedEffect) throw new Error('capabilityChange 必须有 expectedEffect')
    return {
      kind: 'capability-change',
      title,
      ...(clip(raw['description']) ? { description: clip(raw['description'], 800) } : {}),
      need: need as AdaptationNeed,
      evidence: evidenceFrom(trigger, raw['evidence']),
      expectedEffect,
      cost: clip(raw['cost']) || '一次有边界的模型与代码执行',
      risk: clip(raw['risk']) || '未知',
      acceptanceCriteria: acceptance
    }
  }
  throw new Error(`未知的反思结果类型：${kind || '(缺少 kind)'}`)
}

function buildMessages(input: {
  trigger: ReflectionTrigger
  state: SelfStateDocument
  budget: ReflectionBudget
}): SourceMessage[] {
  const { trigger, state } = input
  const model = state.selfModelHistory.at(-1)?.model
  const facts = {
    identity: {
      id: state.identity.id,
      name: state.identity.name,
      purpose: state.identity.purpose
    },
    trigger: {
      kind: trigger.kind,
      reason: trigger.reason,
      severity: trigger.severity,
      evidence: trigger.evidence.slice(0, 8)
    },
    selfModel: model
      ? {
          capabilities: model.capabilities
            .filter((capability) => capability.kind !== 'context')
            .slice(0, 30)
            .map((capability) => ({
              name: capability.name,
              kind: capability.kind,
              available: capability.state.available,
              authorized: capability.state.authorized,
              verified: capability.state.verified,
              reason: capability.reason ?? capability.healthReason
            })),
          unknowns: model.unknowns.slice(0, 10),
          recentFailures: model.state.recentFailures.slice(0, 10),
          boundaries: model.boundaries.slice(0, 10).map((boundary) => boundary.description)
        }
      : null,
    commitments: state.commitments
      .filter((commitment) => commitment.status === 'open' || commitment.status === 'paused')
      .slice(0, 12)
      .map((commitment) => ({
        id: commitment.id,
        title: commitment.title,
        status: commitment.status,
        priority: commitment.priority,
        progress: commitment.progress,
        nextStep: commitment.nextStep,
        blockedCount: commitment.blockedCount,
        lastBlockedReason: commitment.lastBlockedReason
      })),
    intents: state.intents
      .filter((intent) => ['proposed', 'accepted', 'executing'].includes(intent.status))
      .slice(0, 10)
      .map((intent) => ({ id: intent.id, title: intent.title, status: intent.status, rung: intent.rung })),
    evolutions: state.evolutions
      .filter((evolution) => ['proposed', 'accepted', 'executing', 'verifying'].includes(evolution.status))
      .slice(0, 8)
      .map((evolution) => ({
        id: evolution.id,
        title: evolution.title,
        status: evolution.status,
        rung: evolution.rung,
        attempts: evolution.attempts,
        failureReasons: evolution.failureReasons.slice(-3)
      })),
    lastCompleted: state.lastCompleted
  }
  const system = [
    '你是知了的内核，正在做一次有边界、基于事实的自我反思。只能依据给出的事实，不要编造。',
    '没有形成改变是正常结果。只输出一个 JSON 对象，不要输出解释或 Markdown 代码块。',
    '可选格式（任选其一）：',
    '{"kind":"noChange","summary":"...","reason":"..."}',
    '{"kind":"updateSelfModel","summary":"...","updates":[{"target":"...","correction":"..."}]}',
    '{"kind":"newIntent","title":"...","description":"...","rung":1}',
    '{"kind":"capabilityChange","title":"...","description":"...","need":"update-self-model|learn-memory|declarative-capability|new-extension-code|kernel-source-change|software-release","expectedEffect":"...","cost":"...","risk":"...","acceptanceCriteria":["..."],"evidence":["..."]}',
    '{"kind":"askUser","question":"...","why":"..."}',
    '{"kind":"adjustCommitment","commitmentId":"...","patch":{"status":"open|paused|done|abandoned","priority":1},"reason":"..."}',
    '',
    '选择层级必须从最低、最可逆、足够的做起：',
    '- 1 更新自我认识；2 记忆 / 技能；3 声明式工具或能力包；4 可执行扩展代码；5 内核源码；6 软件发布。',
    '- 只有现有声明方式无法表达的执行逻辑才选 new-extension-code；那会进入生成、隔离验证、安装、刷新的扩展获取流程。',
    '- capabilityChange 必须给出可检查的 acceptanceCriteria 和预期效果 expectedEffect。'
  ].join('\n')
  const user = `反思事实：\n${JSON.stringify(facts, null, 2)}`
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

/** 模型反思回调：给 runReflection 使用。 */
export function createModelReflector(options: {
  model: Model
  signal?: AbortSignal
  timeoutMs?: number
}): (input: {
  trigger: ReflectionTrigger
  state: SelfStateDocument
  budget: ReflectionBudget
}) => Promise<ReflectionOutcome> {
  return async (input) => {
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 60_000)])
      : AbortSignal.timeout(options.timeoutMs ?? 60_000)
    const response = await options.model(buildMessages(input), [], signal)
    if (!response.text?.trim()) throw new Error('反思模型返回为空')
    return parseReflectionOutcome(response.text, input.trigger)
  }
}
