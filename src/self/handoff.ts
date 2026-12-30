/**
 * 更新交接、启动恢复与更新监督。
 *
 * 内核拥有更新前后的自我交接与恢复协议；宿主拥有真实执行与权限；
 * 进程监督者拥有版本激活、健康判定和回滚；独立更新器拥有候选版本的
 * 安装与核验。更新逻辑不能成为被更新程序的一部分。
 *
 * 真实验证的关键：状态格式先保证可以回去，再允许往前走；
 * 未知副作用先查证，不自动重放；外部世界故障只降级，不误触发版本回滚。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  compareContinuity,
  type ContinuityComparison,
  type SelfStateDocument,
  type SelfStateStore
} from './continuity.js'
import { diffSelfModels, type SelfModel, type SelfModelChange } from './self-model.js'

export const UPDATE_HANDOFF_FORMAT_VERSION = 1
export const SUPERVISOR_STATE_FORMAT_VERSION = 1

export type HandoffUnknownEffectStatus = 'applied' | 'not_applied' | 'unknown'

export interface HandoffUnknownEffect {
  id: string
  capability: string
  description: string
  taskId?: string
  at: number
  effectId?: string
  /** 交接时宿主掌握的前像 / 事务信息；只用于核对，不用于自动重放。 */
  before?: string
  after?: string
}

export interface UpdateCandidateInfo {
  version?: string
  branch?: string
  commit?: string
  worktree?: string
  expectedChange?: string
  acceptanceCriteria?: string[]
  stableVersion?: string
  rollbackLocation?: string
}

export interface UpdateHandoff {
  formatVersion: number
  createdAt: number
  identity: { id: string; name: string; purpose: string; values: string[] }
  /** 完整连续自我快照，便于旧版本 / 新版本 / 回退后核对。 */
  selfState: SelfStateDocument
  selfStateFormatVersion: number
  kernelVersion: string
  previousStableVersion?: string
  rollbackLocation?: string
  /** 最近的自我模型，用于更新后比较变化。 */
  preUpdateModel?: SelfModel
  lastSuccessfulPosition?: SelfStateDocument['lastCompleted']
  runningWork: Array<{ id: string; title: string; status?: string; agentId?: string }>
  pendingCommitments: Array<{ id: string; title: string; status?: string; nextStep?: string }>
  pendingIntents: Array<{ id: string; title: string; status: string }>
  evolutionGoalIds: string[]
  candidate?: UpdateCandidateInfo
  /** 更新后必须先重新确认的环境、能力、权限和验证结果。 */
  postUpdateChecks: string[]
  unknownExternalEffects: HandoffUnknownEffect[]
  reason?: string
  /** 交接文件完整性（内容 sha256，排除本字段）。 */
  digest?: string
}

export interface BuildHandoffInput {
  state: SelfStateDocument
  kernelVersion: string
  previousStableVersion?: string
  rollbackLocation?: string
  preUpdateModel?: SelfModel
  runningWork?: UpdateHandoff['runningWork']
  candidate?: UpdateCandidateInfo
  postUpdateChecks?: string[]
  unknownExternalEffects?: HandoffUnknownEffect[]
  reason?: string
  now?: number
}

function digestHandoff(handoff: Omit<UpdateHandoff, 'digest'>): string {
  return crypto.createHash('sha256').update(JSON.stringify(handoff)).digest('hex')
}

/** 从连续自我状态构造更新前交接。 */
export function buildUpdateHandoff(input: BuildHandoffInput): UpdateHandoff {
  const state = input.state
  const handoff: UpdateHandoff = {
    formatVersion: UPDATE_HANDOFF_FORMAT_VERSION,
    createdAt: input.now ?? Date.now(),
    identity: {
      id: state.identity.id,
      name: state.identity.name,
      purpose: state.identity.purpose,
      values: [...state.identity.values]
    },
    selfState: structuredClone(state),
    selfStateFormatVersion: state.formatVersion,
    kernelVersion: input.kernelVersion,
    ...(input.previousStableVersion ? { previousStableVersion: input.previousStableVersion } : {}),
    ...(input.rollbackLocation ? { rollbackLocation: input.rollbackLocation } : {}),
    ...(input.preUpdateModel ? { preUpdateModel: input.preUpdateModel } : {}),
    ...(state.lastCompleted ? { lastSuccessfulPosition: state.lastCompleted } : {}),
    runningWork: input.runningWork ?? [],
    pendingCommitments: state.commitments
      .filter((c) => c.status === 'open' || c.status === 'paused')
      .map((c) => ({
        id: c.id,
        title: c.title,
        status: c.status,
        ...(c.nextStep ? { nextStep: c.nextStep } : {})
      })),
    pendingIntents: state.intents
      .filter((i) => i.status === 'proposed' || i.status === 'accepted' || i.status === 'executing')
      .map((i) => ({ id: i.id, title: i.title, status: i.status })),
    evolutionGoalIds: state.evolutions
      .filter((e) => e.status === 'proposed' || e.status === 'accepted' || e.status === 'executing' || e.status === 'verifying')
      .map((e) => e.id),
    ...(input.candidate ? { candidate: input.candidate } : {}),
    postUpdateChecks: input.postUpdateChecks ?? [
      '宿主类型、版本与可用能力',
      '关键权限是否仍然有效',
      '工作区 / 仓库 / 分支是否与更新前一致',
      '候选版本预期改变是否真的出现',
      '未完成承诺与待办是否仍在'
    ],
    unknownExternalEffects: input.unknownExternalEffects ?? [],
    ...(input.reason ? { reason: input.reason } : {})
  }
  handoff.digest = digestHandoff(handoff)
  return handoff
}

export function verifyUpdateHandoff(value: unknown): { ok: true; handoff: UpdateHandoff } | { ok: false; message: string } {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? (value as Partial<UpdateHandoff>) : null
  if (!obj) return { ok: false, message: '交接状态必须是对象' }
  if (obj.formatVersion !== UPDATE_HANDOFF_FORMAT_VERSION) {
    return { ok: false, message: `不支持的交接格式版本：${String(obj.formatVersion)}` }
  }
  if (!obj.identity || typeof obj.identity.id !== 'string' || !obj.selfState) {
    return { ok: false, message: '交接状态缺少身份或连续自我快照' }
  }
  if (typeof obj.selfStateFormatVersion !== 'number' || typeof obj.kernelVersion !== 'string') {
    return { ok: false, message: '交接状态缺少状态格式或内核版本' }
  }
  if (!Array.isArray(obj.runningWork) || !Array.isArray(obj.unknownExternalEffects)) {
    return { ok: false, message: '交接状态结构不完整' }
  }
  const { digest, ...rest } = obj
  if (digest && digest !== digestHandoff(rest as UpdateHandoff)) {
    return { ok: false, message: '交接状态完整性校验失败：内容可能被修改或写入不完整' }
  }
  return { ok: true, handoff: obj as UpdateHandoff }
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

/** 交接状态文件：写入是原子的；读取校验格式与完整性。 */
export class HandoffStore {
  readonly file: string
  private readonly archiveDir: string

  constructor(root: string) {
    this.file = path.join(root, 'pending.json')
    this.archiveDir = path.join(root, 'archive')
  }

  exists(): boolean {
    return fs.existsSync(this.file)
  }

  write(handoff: UpdateHandoff): UpdateHandoff {
    const { digest: _digest, ...rest } = handoff
    const withDigest: UpdateHandoff = { ...rest, digest: digestHandoff(rest) }
    atomicWrite(this.file, JSON.stringify(withDigest, null, 2))
    return withDigest
  }

  read(): { ok: true; handoff: UpdateHandoff } | { ok: true; handoff: undefined } | { ok: false; message: string } {
    if (!fs.existsSync(this.file)) return { ok: true, handoff: undefined }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (err) {
      return { ok: false, message: `交接状态不是合法 JSON：${err instanceof Error ? err.message : String(err)}` }
    }
    const verified = verifyUpdateHandoff(raw)
    if (!verified.ok) return verified
    return { ok: true, handoff: verified.handoff }
  }

  /** 恢复完成后归档交接，而不是直接删除；保留可审计的历史。 */
  archive(): string | undefined {
    if (!fs.existsSync(this.file)) return undefined
    fs.mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 })
    const target = path.join(this.archiveDir, `handoff-${Date.now()}.json`)
    fs.renameSync(this.file, target)
    return target
  }

  clear(): void {
    try {
      fs.unlinkSync(this.file)
    } catch {
      /* ignore */
    }
  }
}

/** 恢复时宿主提供的核对能力；只做只读核对与重新感知，不执行外部动作。 */
export interface RecoveryHost {
  /** 核对一个结果未知的外部操作；不得重放动作。 */
  checkUnknownEffect(effect: HandoffUnknownEffect): Promise<{
    status: HandoffUnknownEffectStatus
    note?: string
  }> | {
    status: HandoffUnknownEffectStatus
    note?: string
  }
  /** 重新感知宿主、能力、权限、版本，返回新的自我模型。 */
  perceive(): Promise<SelfModel> | SelfModel
  /** 检查候选版本的预期改变是否真的出现。 */
  verifyExpectedChange?(candidate: UpdateCandidateInfo): Promise<{ ok: boolean; note?: string }> | { ok: boolean; note?: string }
  /** 当前宿主类型 / 版本等文字信息。 */
  currentHost?: () => Promise<{ kind?: string; version?: string }> | { kind?: string; version?: string }
  /** 迁移 / 读取状态时使用的目标内核版本说明。 */
  currentKernelVersion?: string
}

export interface RecoveryStep {
  id: string
  ok: boolean
  detail?: string
  skipped?: boolean
}

export interface RecoveryReport {
  ok: boolean
  handoff?: UpdateHandoff
  steps: RecoveryStep[]
  identityContinuous: boolean
  continuity?: ContinuityComparison
  effects: Array<{ id: string; capability: string; status: HandoffUnknownEffectStatus; note?: string }>
  unknownEffectsRemaining: HandoffUnknownEffect[]
  model?: SelfModel
  changes: SelfModelChange[]
  expectedChange?: { ok: boolean; note?: string }
  /** 需要用户 / 宿主人工处理的部分；不阻塞可继续的工作。 */
  manualAttention: string[]
  /** 恢复原来的承诺后，下一次可以继续的行动。 */
  nextActions: string[]
  resumedCommitments: string[]
  archivedHandoff?: string
}

function statusOk(effectStatus: HandoffUnknownEffectStatus): boolean {
  return effectStatus === 'applied' || effectStatus === 'not_applied'
}

/**
 * 更新启动后的恢复协议：
 * 1. 读取交接状态并核对身份 / 状态格式；2. 核对未知副作用（不自动重做）；
 * 3. 重新感知并比较前后差异；4. 检查预期改变、更新自我模型；
 * 5. 恢复承诺与未完成事项，给出下一步或需要人工处理的部分。
 */
export async function recoverAfterUpdate(input: {
  store: SelfStateStore
  handoffs: HandoffStore
  host: RecoveryHost
  kernelVersion: string
  now?: number
}): Promise<RecoveryReport> {
  const now = input.now ?? Date.now()
  const steps: RecoveryStep[] = []
  const manualAttention: string[] = []
  const nextActions: string[] = []
  const read = input.handoffs.read()
  if (!read.ok) {
    steps.push({ id: 'read-handoff', ok: false, detail: read.message })
    manualAttention.push(`交接状态无法读取：${read.message}`)
    const model = await input.host.perceive()
    return {
      ok: false,
      steps,
      identityContinuous: false,
      effects: [],
      unknownEffectsRemaining: [],
      model,
      changes: [],
      manualAttention,
      nextActions: ['修复或人工确认交接状态后再继续；不要自动重放未知副作用'],
      resumedCommitments: []
    }
  }
  if (!read.handoff) {
    steps.push({ id: 'read-handoff', ok: true, detail: '没有待恢复的交接状态（首次启动或正常启动）' })
    const currentState = input.store.read()
    let model: SelfModel
    try {
      model = await input.host.perceive()
    } catch (err) {
      model = {
        schemaVersion: 1,
        revision: 1,
        generatedAt: now,
        identity: {
          id: currentState.ok ? currentState.state.identity.id : 'unknown',
          name: currentState.ok ? currentState.state.identity.name : '未知',
          purpose: '',
          values: [],
          coreVersion: input.kernelVersion,
          host: { kind: 'unknown' },
          provenance: { source: 'inferred', observedAt: now }
        },
        capabilities: [],
        boundaries: [],
        environment: { hostType: 'unknown', provenance: { source: 'inferred', observedAt: now } },
        state: { commitments: [], evolutionGoals: [], runningTasks: [], pendingApprovals: [], pendingQuestions: [], recentSuccesses: [], recentFailures: [] },
        peers: [],
        health: { degradedCapabilities: [] },
        unknowns: [`首次感知失败：${err instanceof Error ? err.message : String(err)}`],
        issues: [],
        provenance: { source: 'inferred', observedAt: now }
      }
    }
    steps.push({ id: 'perceive', ok: true, detail: '已完成启动感知' })
    return {
      ok: true,
      steps,
      identityContinuous: true,
      effects: [],
      unknownEffectsRemaining: [],
      model,
      changes: [],
      manualAttention,
      nextActions: currentState.ok
        ? [`恢复承诺：${currentState.state.commitments.filter((c) => c.status === 'open').map((c) => c.title).join('；') || '无'}`]
        : ['先用宿主提供的身份初始化连续自我'],
      resumedCommitments: currentState.ok
        ? currentState.state.commitments.filter((c) => c.status === 'open').map((c) => c.title)
        : []
    }
  }
  const handoff = read.handoff
  steps.push({ id: 'read-handoff', ok: true, detail: `读取交接状态：内核 ${handoff.kernelVersion}，格式 v${handoff.selfStateFormatVersion}` })

  // 1. 读取当前连续自我（会按内核版本迁移），核对身份连续。
  const current = input.store.read()
  if (!current.ok) {
    steps.push({ id: 'read-self-state', ok: false, detail: current.message })
    manualAttention.push(`连续自我状态无法读取：${current.message}`)
    return {
      ok: false,
      handoff,
      steps,
      identityContinuous: false,
      effects: [],
      unknownEffectsRemaining: handoff.unknownExternalEffects,
      changes: [],
      manualAttention,
      nextActions: ['停止覆盖状态；先核对身份与迁移失败原因'],
      resumedCommitments: []
    }
  }
  const state = current.state
  const identityContinuous = state.identity.id === handoff.identity.id
  if (!identityContinuous) {
    steps.push({ id: 'identity', ok: false, detail: `身份不连续：${handoff.identity.id} → ${state.identity.id}` })
    manualAttention.push(`当前状态属于身份 ${state.identity.id}，交接记录属于 ${handoff.identity.id}；不能把两个身份合并`)
  } else {
    steps.push({ id: 'identity', ok: true, detail: `身份连续：${state.identity.name}（${state.identity.id}）` })
  }
  const continuity = compareContinuity(handoff.selfState, state)
  steps.push({
    id: 'continuity',
    ok: continuity.problems.length === 0,
    detail: continuity.problems.length ? continuity.problems.join('；') : '身份、承诺、意图与演化记录连续'
  })
  for (const problem of continuity.problems) manualAttention.push(problem)

  // 2. 核对未知副作用：只查证，不自动重做。
  const effects: RecoveryReport['effects'] = []
  const remaining: HandoffUnknownEffect[] = []
  for (const effect of handoff.unknownExternalEffects) {
    try {
      const result = await input.host.checkUnknownEffect(effect)
      if (!result || !['applied', 'not_applied', 'unknown'].includes(result.status)) {
        throw new Error('宿主返回了无效的核对结果')
      }
      effects.push({ id: effect.id, capability: effect.capability, status: result.status, note: result.note })
      if (!statusOk(result.status)) {
        remaining.push(effect)
        manualAttention.push(`外部操作结果仍未知：${effect.capability} — ${effect.description}（不能自动重放）`)
      }
    } catch (err) {
      effects.push({
        id: effect.id,
        capability: effect.capability,
        status: 'unknown',
        note: err instanceof Error ? err.message : String(err)
      })
      remaining.push(effect)
      manualAttention.push(`外部操作无法核对：${effect.capability} — ${effect.description}`)
    }
  }
  steps.push({
    id: 'unknown-effects',
    ok: remaining.length === 0,
    detail: remaining.length
      ? `${remaining.length} 个外部操作结果未知，已保留待核对`
      : '所有结果未知的外部操作均已核对'
  })

  // 3. 重新感知，比较更新前后差异。
  let model: SelfModel
  try {
    model = await input.host.perceive()
    steps.push({ id: 'perceive', ok: true, detail: `重新感知完成：${model.capabilities.length} 项能力，${model.peers.length} 个同伴` })
  } catch (err) {
    steps.push({ id: 'perceive', ok: false, detail: `重新感知失败：${err instanceof Error ? err.message : String(err)}` })
    manualAttention.push('启动后重新感知失败，暂时无法确认能力与权限')
    return {
      ok: false,
      handoff,
      steps,
      identityContinuous,
      continuity,
      effects,
      unknownEffectsRemaining: remaining,
      changes: [],
      manualAttention,
      nextActions: ['修复感知来源后重试；不要基于过期认识继续行动'],
      resumedCommitments: state.commitments.filter((c) => c.status === 'open').map((c) => c.title)
    }
  }
  const changes = handoff.preUpdateModel ? diffSelfModels(handoff.preUpdateModel, model) : []
  steps.push({
    id: 'compare',
    ok: true,
    detail: changes.length ? changes.map((c) => c.description).join('；') : '未发现与更新前不同的能力 / 环境认识'
  })

  // 4. 检查预期改变是否真的出现。
  let expectedChange: RecoveryReport['expectedChange']
  if (handoff.candidate?.expectedChange) {
    if (!input.host.verifyExpectedChange) {
      expectedChange = { ok: false, note: '宿主没有提供预期改变核对能力' }
      manualAttention.push(`需要人工核对预期改变：${handoff.candidate.expectedChange}`)
    } else {
      try {
        expectedChange = await input.host.verifyExpectedChange(handoff.candidate)
        if (!expectedChange.ok) {
          manualAttention.push(`预期改变未确认：${handoff.candidate.expectedChange}${expectedChange.note ? `（${expectedChange.note}）` : ''}`)
        }
      } catch (err) {
        expectedChange = { ok: false, note: err instanceof Error ? err.message : String(err) }
        manualAttention.push(`预期改变核对失败：${expectedChange.note}`)
      }
    }
    steps.push({
      id: 'expected-change',
      ok: expectedChange?.ok === true,
      detail: expectedChange?.note ?? handoff.candidate.expectedChange
    })
  } else {
    steps.push({ id: 'expected-change', ok: true, skipped: true, detail: '本次更新没有声明预期改变' })
  }

  // 更新连续自我里的自我模型历史与恢复位置。
  if (identityContinuous) {
    try {
      input.store.recordSelfModel(model, `更新后恢复：${handoff.kernelVersion} → ${input.kernelVersion}`)
      input.store.recordResume({
        at: now,
        note: `更新后恢复：内核 ${handoff.kernelVersion} → ${input.kernelVersion}`,
        ...(state.commitments.find((c) => c.status === 'open')?.nextStep
          ? { nextStep: state.commitments.find((c) => c.status === 'open')?.nextStep }
          : {})
      })
      steps.push({ id: 'record', ok: true, detail: '已把更新后的自我模型与恢复位置写入连续自我' })
    } catch (err) {
      steps.push({ id: 'record', ok: false, detail: err instanceof Error ? err.message : String(err) })
      manualAttention.push('更新后自我状态写入失败')
    }
  }

  // 5. 恢复承诺与未完成意图。
  const resumedCommitments = state.commitments.filter((c) => c.status === 'open').map((c) => c.title)
  for (const commitment of state.commitments.filter((c) => c.status === 'open')) {
    nextActions.push(`继续承诺「${commitment.title}」${commitment.nextStep ? `：${commitment.nextStep}` : ''}`)
  }
  for (const intent of state.intents.filter((i) => i.status === 'accepted' || i.status === 'executing')) {
    nextActions.push(`继续意图「${intent.title}」（${intent.status}）`)
  }
  for (const goal of state.evolutions.filter((e) => e.status === 'executing' || e.status === 'verifying')) {
    nextActions.push(`核对演化目标「${goal.title}」的验收标准`)
  }
  if (remaining.length) nextActions.push('先核对结果未知的外部操作，再继续依赖它的承诺')
  if (expectedChange && !expectedChange.ok) {
    nextActions.push('记录这次演化未达到预期，并重新评估是否回退或修正')
  }
  if (!nextActions.length) nextActions.push('没有未完成的承诺；按当前目标开始新的行动')

  const ok = identityContinuous && continuity.problems.length === 0 && remaining.length === 0
  // 恢复成功后归档交接；未完全成功时保留现场供核对。
  let archivedHandoff: string | undefined
  if (ok) {
    archivedHandoff = input.handoffs.archive()
    steps.push({ id: 'archive-handoff', ok: true, detail: archivedHandoff ? '交接状态已归档' : '没有交接文件' })
  } else {
    steps.push({ id: 'archive-handoff', ok: false, detail: '恢复未完全成功，保留交接现场' })
  }
  return {
    ok,
    handoff,
    steps,
    identityContinuous,
    continuity,
    effects,
    unknownEffectsRemaining: remaining,
    model,
    changes,
    expectedChange,
    manualAttention,
    nextActions,
    resumedCommitments,
    ...(archivedHandoff ? { archivedHandoff } : {})
  }
}

/** 分层健康自检的单个层级。 */
export interface LayerCheck {
  ok: boolean
  detail?: string
  failures?: Array<{ message: string; cause: 'version' | 'external' | 'unknown' }>
}

export interface StartupSelfCheckInput {
  process: LayerCheck
  self: LayerCheck
  runtime: LayerCheck
  /** 关键能力层与可选能力层分开：可选扩展不可用只需降级。 */
  capabilities: { critical: LayerCheck; optional?: LayerCheck }
  /** 观察期结果；未提供表示尚未进入观察期。 */
  observation?: LayerCheck
}

export type StartupVerdict = 'healthy' | 'degraded' | 'failed'

export interface StartupSelfCheckResult {
  verdict: StartupVerdict
  layers: {
    process: LayerCheck
    self: LayerCheck
    runtime: LayerCheck
    capabilities: { critical: LayerCheck; optional?: LayerCheck }
    observation?: LayerCheck
  }
  /** 只有新版本自身失败才应由监督者回退软件版本。 */
  rollbackRecommended: boolean
  versionFailures: string[]
  externalFailures: string[]
  degradedReasons: string[]
  detail: string
}

function failuresOf(layer: LayerCheck, fallback: string): Array<{ message: string; cause: 'version' | 'external' | 'unknown' }> {
  if (layer.ok) return []
  if (layer.failures?.length) return layer.failures
  return [{ message: layer.detail || fallback, cause: 'unknown' }]
}

/**
 * 汇总分层自检结果。健康不等于进程还活着：
 * 进程、自我、运行、能力与观察期分别判断；外部世界暂时不可用只降级。
 */
export function runStartupSelfCheck(input: StartupSelfCheckInput): StartupSelfCheckResult {
  const versionFailures: string[] = []
  const externalFailures: string[] = []
  const degradedReasons: string[] = []
  const collect = (
    layer: LayerCheck,
    label: string,
    kind: 'core' | 'critical' | 'optional' | 'observation'
  ) => {
    for (const failure of failuresOf(layer, `${label}检查未通过`)) {
      const text = `${label}：${failure.message}`
      if (failure.cause === 'external') {
        externalFailures.push(text)
        degradedReasons.push(text)
      } else if (kind === 'optional') {
        // 可选能力失败不判版本故障；是否属于外部由调用方标注。
        degradedReasons.push(text)
      } else {
        versionFailures.push(`${text}（${failure.cause}）`)
      }
    }
  }
  collect(input.process, '进程层', 'core')
  collect(input.self, '自我层', 'core')
  collect(input.runtime, '运行层', 'core')
  collect(input.capabilities.critical, '关键能力层', 'critical')
  if (input.capabilities.optional) collect(input.capabilities.optional, '可选能力层', 'optional')
  if (input.observation) collect(input.observation, '观察期', 'observation')
  const rollbackRecommended = versionFailures.length > 0
  let verdict: StartupVerdict
  if (rollbackRecommended) verdict = 'failed'
  else if (externalFailures.length || degradedReasons.length) verdict = 'degraded'
  else verdict = 'healthy'
  const detail =
    verdict === 'healthy'
      ? '进程、自我、运行、能力与观察期均通过'
      : verdict === 'degraded'
        ? `可继续运行，但处于降级：${degradedReasons.join('；') || externalFailures.join('；')}`
        : `新版本自身检查失败，建议回退：${versionFailures.join('；')}`
  return {
    verdict,
    layers: {
      process: input.process,
      self: input.self,
      runtime: input.runtime,
      capabilities: input.capabilities,
      ...(input.observation ? { observation: input.observation } : {})
    },
    rollbackRecommended,
    versionFailures,
    externalFailures,
    degradedReasons,
    detail
  }
}

export type VersionSlotKind = 'current' | 'stable' | 'candidate' | 'quarantined'

export interface VersionSlot {
  id: string
  version: string
  path: string
  kind: VersionSlotKind
  status: 'registered' | 'starting' | 'observing' | 'healthy' | 'failed' | 'quarantined' | 'stopped'
  launchCount: number
  consecutiveFailures: number
  activatedAt?: number
  observationStartedAt?: number
  lastHealthAt?: number
  lastHealthVerdict?: StartupVerdict
  failureReason?: string
  adapterInterfaceVersion?: number
}

export interface SupervisorState {
  formatVersion: number
  current?: string
  stable?: string
  candidate?: string
  activeIdentityWriter?: string
  slots: Record<string, VersionSlot>
  lastRollbackReason?: string
  updatedAt: number
  /** 观察期时长；期间保留上一稳定版本与其可读状态。 */
  observationWindowMs: number
  /** 同一个候选最多连续失败多少次后隔离。 */
  maxCandidateFailures: number
}

export interface UpdateSupervisorOptions {
  statePath: string
  clock?: () => number
  observationWindowMs?: number
  maxCandidateFailures?: number
}

/** 监督者对外部 / 内部健康信号的处置。 */
export type SupervisorAction = 'observe' | 'activate' | 'rollback' | 'quarantine' | 'none'

export interface SupervisorDecision {
  action: SupervisorAction
  reason: string
  state: SupervisorState
}

/**
 * 进程监督者的版本状态机（纯文件状态机，独立于被更新的内核进程）。
 * 它不是内核的一部分；宿主 / 独立更新器可以运行它。
 * 候选版本不能自己宣布激活成功：必须由监督者根据健康信号与观察期推进。
 */
export class UpdateSupervisor {
  readonly statePath: string
  private readonly clock: () => number
  private readonly defaultObservationWindowMs: number
  private readonly defaultMaxCandidateFailures: number
  private state: SupervisorState

  constructor(options: UpdateSupervisorOptions) {
    this.statePath = options.statePath
    this.clock = options.clock ?? (() => Date.now())
    this.defaultObservationWindowMs = options.observationWindowMs ?? 10 * 60_000
    this.defaultMaxCandidateFailures = options.maxCandidateFailures ?? 3
    this.state = this.load()
  }

  get current(): SupervisorState {
    return structuredClone(this.state)
  }

  private load(): SupervisorState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<SupervisorState>
      if (raw && raw.formatVersion === SUPERVISOR_STATE_FORMAT_VERSION && raw.slots) {
        return {
          formatVersion: SUPERVISOR_STATE_FORMAT_VERSION,
          ...raw,
          slots: raw.slots,
          observationWindowMs: raw.observationWindowMs ?? this.defaultObservationWindowMs,
          maxCandidateFailures: raw.maxCandidateFailures ?? this.defaultMaxCandidateFailures,
          updatedAt: raw.updatedAt ?? this.clock()
        } as SupervisorState
      }
    } catch {
      // 没有状态文件或文件损坏：从空状态开始；不会因此启动候选版本。
    }
    return {
      formatVersion: SUPERVISOR_STATE_FORMAT_VERSION,
      slots: {},
      observationWindowMs: this.defaultObservationWindowMs,
      maxCandidateFailures: this.defaultMaxCandidateFailures,
      updatedAt: this.clock()
    }
  }

  private save(): void {
    this.state.updatedAt = this.clock()
    atomicWrite(this.statePath, JSON.stringify(this.state, null, 2))
  }

  /** 登记当前已验证版本与初始稳定版本（首次安装 / 从旧版迁移）。 */
  registerCurrent(input: { id: string; version: string; path: string; stable?: boolean }): void {
    const now = this.clock()
    const existing = this.state.slots[input.id]
    this.state.slots[input.id] = {
      ...(existing ?? {
        launchCount: 0,
        consecutiveFailures: 0
      }),
      id: input.id,
      version: input.version,
      path: input.path,
      kind: 'current',
      status: 'healthy',
      activatedAt: now
    }
    this.state.current = input.id
    this.state.activeIdentityWriter = input.id
    if (input.stable !== false && !this.state.stable) this.state.stable = input.id
    if (this.state.stable && this.state.slots[this.state.stable]) {
      const stable = this.state.slots[this.state.stable]
      if (stable.id !== input.id) stable.kind = 'stable'
    }
    this.save()
  }

  /** 候选版本进入单独版本槽；它不能与当前版本同时写同一身份。 */
  registerCandidate(input: { id: string; version: string; path: string; adapterInterfaceVersion?: number }): void {
    if (this.state.slots[input.id]) throw new Error(`版本槽已存在：${input.id}`)
    this.state.slots[input.id] = {
      id: input.id,
      version: input.version,
      path: input.path,
      kind: 'candidate',
      status: 'registered',
      launchCount: 0,
      consecutiveFailures: 0,
      ...(input.adapterInterfaceVersion !== undefined
        ? { adapterInterfaceVersion: input.adapterInterfaceVersion }
        : {})
    }
    this.state.candidate = input.id
    this.save()
  }

  /** 记录一次候选启动（用于失败次数与重复启动隔离）。 */
  noteLaunch(id: string): void {
    const slot = this.state.slots[id]
    if (!slot) throw new Error(`没有这个版本槽：${id}`)
    slot.launchCount += 1
    slot.status = 'starting'
    this.save()
  }

  /** 只有当前活动版本可以写身份状态；候选只能写临时副本。 */
  canWriteIdentity(slotId: string): boolean {
    return this.state.current === slotId && this.state.activeIdentityWriter === slotId
  }

  /**
   * 处理候选版本的启动握手 / 健康报告。
   * 健康（或仅外部降级）→ 进入观察期；版本自身失败 → 回退，重复失败 → 隔离。
   */
  reportCandidateHealth(id: string, result: StartupSelfCheckResult): SupervisorDecision {
    const slot = this.state.slots[id]
    if (!slot || this.state.candidate !== id) {
      return { action: 'none', reason: `版本槽 ${id} 不是当前候选`, state: this.current }
    }
    const now = this.clock()
    slot.lastHealthAt = now
    slot.lastHealthVerdict = result.verdict
    if (result.rollbackRecommended) {
      slot.consecutiveFailures += 1
      slot.failureReason = result.versionFailures.join('；') || result.detail
      if (slot.consecutiveFailures >= this.state.maxCandidateFailures) {
        return this.quarantineSlot(id, result.detail)
      }
      return this.rollbackCandidate(id, result.detail)
    }
    slot.status = 'observing'
    slot.observationStartedAt = now
    this.save()
    return { action: 'observe', reason: result.detail, state: this.current }
  }

  /** 观察期结束后由监督者激活候选版本；候选自己不能调用这里。 */
  promoteCandidate(id: string): SupervisorDecision {
    const slot = this.state.slots[id]
    if (!slot || this.state.candidate !== id) {
      return { action: 'none', reason: `版本槽 ${id} 不是当前候选`, state: this.current }
    }
    const now = this.clock()
    if (slot.status !== 'observing' || slot.observationStartedAt === undefined) {
      return { action: 'none', reason: '候选版本还没有通过启动握手并进入观察期', state: this.current }
    }
    if (now - slot.observationStartedAt < this.state.observationWindowMs) {
      return { action: 'none', reason: '观察期尚未结束，继续保留上一稳定版本', state: this.current }
    }
    const previousCurrent = this.state.current
    if (previousCurrent && this.state.slots[previousCurrent]) {
      this.state.slots[previousCurrent].kind = 'stable'
    }
    this.state.stable = previousCurrent ?? this.state.stable
    this.state.current = id
    this.state.activeIdentityWriter = id
    this.state.candidate = undefined
    slot.kind = 'current'
    slot.status = 'healthy'
    slot.activatedAt = now
    slot.consecutiveFailures = 0
    this.save()
    return { action: 'activate', reason: '启动握手与观察期通过，候选版本成为当前版本', state: this.current }
  }

  /** 活动版本在观察期内失败：回到上一稳定版本；稳定版本本身失败时不假装回退。 */
  reportActiveHealth(id: string, result: StartupSelfCheckResult): SupervisorDecision {
    const slot = this.state.slots[id]
    if (!slot) return { action: 'none', reason: `没有这个版本槽：${id}`, state: this.current }
    slot.lastHealthAt = this.clock()
    slot.lastHealthVerdict = result.verdict
    if (!result.rollbackRecommended) {
      slot.status = 'healthy'
      this.save()
      return { action: 'none', reason: result.detail, state: this.current }
    }
    if (this.state.current !== id) {
      return { action: 'none', reason: '失败的版本不是当前活动版本', state: this.current }
    }
    slot.status = 'failed'
    slot.failureReason = result.versionFailures.join('；') || result.detail
    if (!this.state.stable || this.state.stable === id) {
      this.save()
      return {
        action: 'none',
        reason: '当前版本没有可回退的上一稳定版本；保留失败状态等待修复或人工处理',
        state: this.current
      }
    }
    this.state.current = this.state.stable
    this.state.activeIdentityWriter = this.state.stable
    const stable = this.state.slots[this.state.stable]
    if (stable) {
      stable.kind = 'current'
      stable.status = 'healthy'
    }
    this.state.candidate = undefined
    this.state.lastRollbackReason = result.detail
    this.save()
    return { action: 'rollback', reason: result.detail, state: this.current }
  }

  private rollbackCandidate(id: string, reason: string): SupervisorDecision {
    const slot = this.state.slots[id]
    if (slot) {
      slot.kind = 'candidate'
      slot.status = 'failed'
      slot.failureReason = reason
    }
    // 当前版本与稳定版本保持不变；候选可能已启动过，其真实进程由宿主停止。
    this.state.lastRollbackReason = reason
    this.save()
    return { action: 'rollback', reason, state: this.current }
  }

  private quarantineSlot(id: string, reason: string): SupervisorDecision {
    const slot = this.state.slots[id]
    if (slot) {
      slot.kind = 'quarantined'
      slot.status = 'quarantined'
      slot.failureReason = reason
    }
    if (this.state.candidate === id) this.state.candidate = undefined
    this.state.lastRollbackReason = reason
    this.save()
    return { action: 'quarantine', reason: `同一候选反复失败，已隔离：${reason}`, state: this.current }
  }

  /** 显式隔离一个候选版本（例如接口不兼容的关键扩展在更新前阻止激活）。 */
  quarantineCandidate(id: string, reason: string): SupervisorDecision {
    if (!this.state.slots[id]) {
      return { action: 'none', reason: `没有这个版本槽：${id}`, state: this.current }
    }
    return this.quarantineSlot(id, reason)
  }

  /** 当前版本 / 上一稳定版本 / 候选版本的可见状态。 */
  status(): {
    current?: { id: string; version: string; path: string }
    stable?: { id: string; version: string; path: string }
    candidate?: { id: string; version: string; path: string; status: string }
    quarantined: Array<{ id: string; version: string; reason?: string }>
    lastRollbackReason?: string
  } {
    const view = (id?: string) =>
      id && this.state.slots[id]
        ? { id, version: this.state.slots[id].version, path: this.state.slots[id].path }
        : undefined
    return {
      current: view(this.state.current),
      stable: view(this.state.stable),
      ...(this.state.candidate && this.state.slots[this.state.candidate]
        ? {
            candidate: {
              ...view(this.state.candidate)!,
              status: this.state.slots[this.state.candidate].status
            }
          }
        : {}),
      quarantined: Object.values(this.state.slots)
        .filter((s) => s.kind === 'quarantined')
        .map((s) => ({ id: s.id, version: s.version, ...(s.failureReason ? { reason: s.failureReason } : {}) })),
      ...(this.state.lastRollbackReason ? { lastRollbackReason: this.state.lastRollbackReason } : {})
    }
  }
}
