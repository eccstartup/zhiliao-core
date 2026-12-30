/**
 * 感知过程（Perception）。
 *
 * 内核定义感知协议与生命周期，宿主提供只读观察来源：
 * 能力声明、健康与边界、真实活动、有限探测、环境事件。
 * 感知在首次接入、会话开始、环境变化、失败、更新前后和空闲时主动进行，
 * 并把变化写回自我模型；变化之后旧的自述标记失效。
 *
 * 这里不执行带副作用的事情；探测必须显式声明为安全，且不允许联网、
 * 读取敏感数据、产生费用或改变状态。
 */

import type { CapabilityDescriptor } from '../capability/types.js'
import type { HandContract } from './contract.js'
import {
  buildSelfModel,
  diffSelfModels,
  type SelfBoundary,
  type SelfCapabilityActivityEvent,
  type SelfEnvironment,
  type SelfForm,
  type SelfHealth,
  type SelfHostInfo,
  type SelfIdentityInput,
  type SelfIdentityMirror,
  type SelfModel,
  type SelfModelChange,
  type SelfPeerInput,
  type SelfState
} from './self-model.js'

export type PerceptionTrigger =
  | 'first-contact'
  | 'session-start'
  | 'capability-change'
  | 'environment-change'
  | 'tool-failure'
  | 'commitment-stalled'
  | 'before-update'
  | 'after-update'
  | 'idle'
  | 'manual'

export const PERCEPTION_TRIGGERS: PerceptionTrigger[] = [
  'first-contact',
  'session-start',
  'capability-change',
  'environment-change',
  'tool-failure',
  'commitment-stalled',
  'before-update',
  'after-update',
  'idle',
  'manual'
]

/** Provider 的一次只读盘点结果；字段都是可选的，按来源合并。 */
export interface PerceptionContribution {
  descriptors?: CapabilityDescriptor[]
  contracts?: HandContract[]
  environment?: Partial<SelfEnvironment>
  boundaries?: SelfBoundary[]
  state?: Partial<SelfState>
  peers?: SelfPeerInput[]
  activities?: SelfCapabilityActivityEvent[]
  form?: SelfForm
  identityMirror?: SelfIdentityMirror
  health?: Partial<SelfHealth>
  unknowns?: string[]
  issues?: string[]
}

/** 安全探测声明：显式声明无副作用；不允许的探测会被拒绝。 */
export interface PerceptionProbe {
  id: string
  /** 探测是否只读、无副作用；必须显式为 true 才会执行。 */
  readOnly: boolean
  requiresNetwork?: boolean
  requiresSensitiveData?: boolean
  incursCost?: boolean
  changesState?: boolean
  /** 探测在哪些触发时机运行；默认首次接入、会话开始、失败、空闲和更新前后。 */
  triggers?: PerceptionTrigger[]
  run(): Promise<PerceptionContribution> | PerceptionContribution
}

export interface PerceptionProvider {
  id: string
  /** 触发时机；省略表示任何感知都会检查它。 */
  triggers?: PerceptionTrigger[]
  /** 只读盘点；抛错只记录 issue，不影响其它来源。 */
  snapshot(context: PerceptionContext): Promise<PerceptionContribution> | PerceptionContribution
  /** 可选的安全探测；在 snapshot 之后按触发条件执行。 */
  probe?: PerceptionProbe
}

export interface PerceptionContext {
  trigger: PerceptionTrigger
  host: SelfHostInfo
  identity: SelfIdentityInput
  previous?: SelfModel
  now: number
}

export interface PerceptionResult {
  trigger: PerceptionTrigger
  at: number
  model: SelfModel
  changes: SelfModelChange[]
  issues: string[]
  probesRun: string[]
  /** 自这次观察起，模型在 freshForMs 内视为新鲜。 */
  freshUntil: number
}

export interface PerceptionHistoryEntry {
  trigger: PerceptionTrigger
  at: number
  revision: number
  changes: SelfModelChange[]
  issues: string[]
}

export interface PerceptionManagerOptions {
  host: SelfHostInfo
  identity: SelfIdentityInput
  providers: PerceptionProvider[]
  previous?: SelfModel
  /** 多久没有观察就视为过期；默认 5 分钟。 */
  freshForMs?: number
  clock?: () => number
  /** 历史保留条数。 */
  maxHistory?: number
}

/** 判断一个探测是否允许自动运行。 */
export function isSafeProbe(probe: PerceptionProbe | undefined): boolean {
  if (!probe) return false
  return (
    probe.readOnly === true &&
    probe.requiresNetwork !== true &&
    probe.requiresSensitiveData !== true &&
    probe.incursCost !== true &&
    probe.changesState !== true
  )
}

function mergeContribution(target: PerceptionContribution, part: PerceptionContribution): void {
  if (part.descriptors?.length) target.descriptors = [...(target.descriptors ?? []), ...part.descriptors]
  if (part.contracts?.length) target.contracts = [...(target.contracts ?? []), ...part.contracts]
  if (part.activities?.length) target.activities = [...(target.activities ?? []), ...part.activities]
  if (part.environment) target.environment = { ...(target.environment ?? {}), ...part.environment }
  if (part.health) target.health = { ...(target.health ?? {}), ...part.health }
  if (part.form) target.form = part.form
  if (part.identityMirror) target.identityMirror = part.identityMirror
  if (part.state) {
    const prev = target.state ?? {}
    const next: Partial<SelfState> = { ...prev }
    for (const [key, value] of Object.entries(part.state) as Array<[keyof SelfState, unknown]>) {
      if (value === undefined) continue
      if (Array.isArray(value) && Array.isArray((prev as Record<string, unknown>)[key])) {
        ;(next as Record<string, unknown>)[key] = value
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        ;(next as Record<string, unknown>)[key] = {
          ...((prev as Record<string, unknown>)[key] as object | undefined),
          ...value
        }
      } else {
        ;(next as Record<string, unknown>)[key] = value
      }
    }
    target.state = next
  }
  if (part.boundaries?.length) {
    const map = new Map((target.boundaries ?? []).map((b) => [b.id, b]))
    for (const b of part.boundaries) map.set(b.id, b)
    target.boundaries = [...map.values()]
  }
  if (part.peers?.length) {
    const map = new Map((target.peers ?? []).map((p) => [p.id, p]))
    for (const p of part.peers) map.set(p.id, p)
    target.peers = [...map.values()]
  }
  if (part.unknowns?.length) target.unknowns = [...new Set([...(target.unknowns ?? []), ...part.unknowns])]
  if (part.issues?.length) target.issues = [...(target.issues ?? []), ...part.issues]
}

/**
 * 内核感知管理器：持有当前自我模型、新鲜度与变化历史。
 * 宿主可以把它放进长期服务里，也可以每个会话创建一次并传入上一份模型。
 */
export class PerceptionManager {
  private model?: SelfModel
  private lastObservedAt?: number
  private history: PerceptionHistoryEntry[] = []
  private readonly freshForMs: number
  private readonly clock: () => number
  private readonly maxHistory: number
  private firstContact = false
  private inFlight?: Promise<PerceptionResult>
  readonly providers: PerceptionProvider[]

  constructor(private readonly options: PerceptionManagerOptions) {
    this.providers = options.providers
    this.model = options.previous
    this.freshForMs = options.freshForMs ?? 5 * 60_000
    this.clock = options.clock ?? (() => Date.now())
    this.maxHistory = options.maxHistory ?? 50
    if (options.previous) {
      this.lastObservedAt = options.previous.generatedAt
      this.firstContact = true
    }
  }

  get current(): SelfModel | undefined {
    return this.model
  }

  get hasObserved(): boolean {
    return Boolean(this.lastObservedAt)
  }

  get hasFirstContact(): boolean {
    return this.firstContact
  }

  get lastObserved(): number | undefined {
    return this.lastObservedAt
  }

  get changes(): PerceptionHistoryEntry[] {
    return this.history.map((entry) => ({ ...entry, changes: [...entry.changes] }))
  }

  /** 模型是否仍然新鲜；没观察过视为不新鲜。 */
  isFresh(now = this.clock()): boolean {
    if (!this.lastObservedAt) return false
    return now - this.lastObservedAt <= this.freshForMs
  }

  /** 是否值得在空闲时轻量复查。 */
  shouldCheckOnIdle(now = this.clock()): boolean {
    return !this.isFresh(now)
  }

  /**
   * 执行一次感知。并发调用共享同一个观察；调用方不要因为失败而回滚上一次模型。
   */
  observe(trigger: PerceptionTrigger): Promise<PerceptionResult> {
    if (this.inFlight) {
      return this.inFlight.then(() => this.observe(trigger))
    }
    const run = this.observeOnce(trigger).finally(() => {
      this.inFlight = undefined
    })
    this.inFlight = run
    return run
  }

  private async observeOnce(trigger: PerceptionTrigger): Promise<PerceptionResult> {
    const now = this.clock()
    const context: PerceptionContext = {
      trigger,
      host: this.options.host,
      identity: this.options.identity,
      previous: this.model,
      now
    }
    const merged: PerceptionContribution = {}
    const issues: string[] = []
    for (const provider of this.providers) {
      if (provider.triggers && !provider.triggers.includes(trigger)) continue
      try {
        const part = await provider.snapshot(context)
        if (part) mergeContribution(merged, part)
      } catch (err) {
        issues.push(`感知来源 ${provider.id} 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const probesRun: string[] = []
    for (const provider of this.providers) {
      const probe = provider.probe
      if (!probe) continue
      const triggers = probe.triggers ?? [
        'first-contact',
        'session-start',
        'tool-failure',
        'idle',
        'before-update',
        'after-update'
      ]
      if (!triggers.includes(trigger)) continue
      if (!isSafeProbe(probe)) {
        issues.push(`探测 ${probe.id} 未声明为无副作用，已跳过`)
        continue
      }
      try {
        const part = await probe.run()
        if (part) mergeContribution(merged, part)
        probesRun.push(probe.id)
      } catch (err) {
        issues.push(`安全探测 ${probe.id} 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (merged.issues?.length) issues.push(...merged.issues)
    const previous = this.model
    const model = buildSelfModel({
      host: this.options.host,
      identity: this.options.identity,
      catalog: merged.descriptors,
      contracts: merged.contracts,
      environment: merged.environment ?? previous?.environment,
      boundaries: merged.boundaries ?? previous?.boundaries,
      state: merged.state ?? previous?.state,
      peers: merged.peers ?? previous?.peers,
      form: merged.form ?? previous?.form,
      identityMirror: merged.identityMirror ?? previous?.identityMirror,
      health: merged.health,
      capabilities: merged.contracts?.length || merged.descriptors?.length ? undefined : previous?.capabilities,
      activities: merged.activities,
      unknowns: merged.unknowns ?? previous?.unknowns,
      issues,
      previous,
      now
    })
    const changes = previous ? diffSelfModels(previous, model) : []
    if (!previous) {
      changes.push({
        kind: 'identity',
        description: `首次感知完成：识别到 ${model.identity.name}（${model.identity.id}），${model.capabilities.length} 项能力，${model.peers.length} 个同伴`
      })
    }
    for (const issue of issues) {
      model.issues = [...new Set([...model.issues, issue])]
    }
    this.model = model
    this.lastObservedAt = now
    this.firstContact = true
    this.history.push({
      trigger,
      at: now,
      revision: model.revision,
      changes,
      issues
    })
    if (this.history.length > this.maxHistory) {
      this.history = this.history.slice(-this.maxHistory)
    }
    return {
      trigger,
      at: now,
      model,
      changes,
      issues,
      probesRun,
      freshUntil: now + this.freshForMs
    }
  }
}

/** 宿主可以按需创建常用 Provider：能力目录、环境、同伴。 */
export function capabilityProvider(
  id: string,
  list: () => CapabilityDescriptor[] | Promise<CapabilityDescriptor[]>
): PerceptionProvider {
  return {
    id,
    async snapshot() {
      return { descriptors: await list() }
    }
  }
}

export function environmentProvider(
  id: string,
  observe: (context: PerceptionContext) => Partial<SelfEnvironment> | Promise<Partial<SelfEnvironment>>
): PerceptionProvider {
  return {
    id,
    async snapshot(context) {
      return { environment: await observe(context) }
    }
  }
}

export function peerProvider(
  id: string,
  list: () => SelfPeerInput[] | Promise<SelfPeerInput[]>
): PerceptionProvider {
  return {
    id,
    async snapshot() {
      return { peers: await list() }
    }
  }
}
