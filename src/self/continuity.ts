/**
 * 连续自我（Continuity）。
 *
 * 身份、目的、承诺、意图、记忆引用、自我模型历史和演化记录
 * 独立于进程和代码版本保存在宿主提供的持久位置；格式、连续性语义
 * 和跨版本迁移由内核负责。
 *
 * 状态格式只向前迁移：迁移前先保存旧版本仍能读的完整快照，
 * 新增字段用追加 / 兼容方式写入；回退到旧内核时仍能认出自己、
 * 承诺和上次完成的位置。未知字段原样保留，不悄悄丢弃。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SelfModel } from './self-model.js'

export const SELF_STATE_FORMAT_VERSION = 1

/** 演化阶梯：先选择最低、最可逆、足够解决问题的一层。 */
export type EvolutionRung =
  | 1 // 修正自我模型 / 更新过期认识
  | 2 // 学会一条记忆、技能或固定做法
  | 3 // 增加或调整声明式工具、技能、能力包
  | 4 // 编写新的扩展、工具代码或 MCP 服务
  | 5 // 修改内核或应用源码
  | 6 // 发布新的软件版本

export type EvolutionStatus =
  | 'proposed'
  | 'accepted'
  | 'executing'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'abandoned'

export interface SelfCommitment {
  id: string
  title: string
  detail?: string
  status: 'open' | 'paused' | 'done' | 'abandoned'
  priority: number
  source: string
  createdAt: number
  updatedAt: number
  progress?: string
  nextStep?: string
  /** 最近一次不可推进的原因；反复无法推进是反思触发条件。 */
  lastBlockedReason?: string
  blockedCount?: number
}

export interface SelfIntent {
  id: string
  title: string
  description?: string
  /** 意图必须有依据；不允许凭空的“想改变”。 */
  evidence: string[]
  trigger?: string
  rung?: EvolutionRung
  status: 'proposed' | 'accepted' | 'rejected' | 'executing' | 'succeeded' | 'failed' | 'abandoned'
  priority: number
  createdAt: number
  updatedAt: number
  basedOnRevision?: number
}

export interface SelfCandidateVersion {
  branch?: string
  commit?: string
  worktree?: string
  build?: string
  installPath?: string
  expectedChange?: string
}

export interface SelfEvolutionRecord {
  id: string
  intentId?: string
  title: string
  description?: string
  rung: EvolutionRung
  evidence: string[]
  expectedEffect?: string
  cost?: string
  risk?: string
  acceptanceCriteria: string[]
  status: EvolutionStatus
  attempts: number
  failureReasons: string[]
  candidate?: SelfCandidateVersion
  verification?: string
  /**
   * 扩展已安装但启用仍缺权限 / 凭据时暂停在这里：
   * 退回 accepted，保留缺什么，等用户 / 宿主决定后再结算。
   */
  pendingApproval?: {
    at: number
    reason: string
    extensionId?: string
    missing?: string[]
  }
  createdAt: number
  updatedAt: number
  decidedBy: string
  source: string
}

export interface SelfIdentityChange {
  at: number
  field: 'name' | 'purpose' | 'values' | 'preferences' | 'role'
  from: unknown
  to: unknown
  reason: string
  source: string
}

export interface SelfStateIdentity {
  id: string
  name: string
  purpose: string
  values: string[]
  preferences: string[]
  role?: string
  createdAt: number
  source: string
  changes: SelfIdentityChange[]
}

export interface SelfLearnedSkill {
  name: string
  source?: string
  verifiedAt?: number
  note?: string
}

export interface SelfModelHistoryEntry {
  revision: number
  generatedAt: number
  model?: SelfModel
  summary?: string
}

export interface SelfLastCompleted {
  at: number
  taskId?: string
  summary?: string
  commitmentId?: string
}

export interface SelfStateDocument {
  formatVersion: number
  identity: SelfStateIdentity
  commitments: SelfCommitment[]
  intents: SelfIntent[]
  evolutions: SelfEvolutionRecord[]
  learnedSkills: SelfLearnedSkill[]
  memoryRefs: string[]
  selfModelHistory: SelfModelHistoryEntry[]
  lastCompleted?: SelfLastCompleted
  /** 最近一次成功位置 / 未完成的工作，供更新交接与恢复使用。 */
  resume?: {
    at: number
    taskId?: string
    note?: string
    nextStep?: string
  }
  /** 内核不认识的追加字段保存在这里，写入时原样保留。 */
  extensions: Record<string, unknown>
  revision: number
  updatedAt: number
  [key: string]: unknown
}

export interface SelfIdentitySeed {
  id: string
  name: string
  purpose?: string
  values?: string[]
  preferences?: string[]
  role?: string
  source?: string
}

export interface SelfStateMigration {
  from: number
  to: number
  migrate(doc: Record<string, unknown>): Record<string, unknown>
}

export type SelfStateReadErrorCode =
  | 'missing'
  | 'invalid'
  | 'newer-format'
  | 'migration-failed'
  | 'identity-mismatch'

export type SelfStateReadResult =
  | { ok: true; state: SelfStateDocument; migrated: boolean; snapshotPath?: string }
  | { ok: false; code: SelfStateReadErrorCode; message: string; formatVersion?: number }

export interface SelfStateStoreOptions {
  /** 期望的目标格式版本；默认当前版本。测试可注入迁移。 */
  targetVersion?: number
  migrations?: SelfStateMigration[]
  clock?: () => number
  /** 自我模型历史保留条数。 */
  maxModelHistory?: number
  /** 迁移前快照保留个数（0 表示全部保留）。 */
  maxSnapshots?: number
}

function atomicWrite(file: string, text: string): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
  try {
    const dirFd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(dirFd)
    } finally {
      fs.closeSync(dirFd)
    }
  } catch {
    // 某些文件系统不支持目录 fsync；rename 本身已经原子。
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const VALID_RUNGS = new Set([1, 2, 3, 4, 5, 6])

/** 校验并补齐一个已迁移到当前格式的文档。未知字段保留。 */
export function validateSelfStateDocument(
  value: unknown,
  expectedVersion = SELF_STATE_FORMAT_VERSION
): { ok: true; state: SelfStateDocument } | { ok: false; message: string } {
  if (!isRecord(value)) return { ok: false, message: '自我状态必须是对象' }
  if (typeof value.formatVersion !== 'number' || !Number.isInteger(value.formatVersion)) {
    return { ok: false, message: '缺少整数 formatVersion' }
  }
  if (value.formatVersion > expectedVersion) {
    return {
      ok: false,
      message: `状态格式 ${value.formatVersion} 比当前内核支持的 ${expectedVersion} 更新，不能降级读取`
    }
  }
  const identity = value.identity
  if (!isRecord(identity) || typeof identity.id !== 'string' || !identity.id.trim()) {
    return { ok: false, message: '缺少身份 id' }
  }
  if (typeof identity.name !== 'string') return { ok: false, message: '缺少身份名字' }
  const arrays = [
    'commitments',
    'intents',
    'evolutions',
    'learnedSkills',
    'memoryRefs',
    'selfModelHistory'
  ] as const
  for (const key of arrays) {
    if (value[key] !== undefined && !Array.isArray(value[key])) {
      return { ok: false, message: `${key} 必须是数组` }
    }
  }
  const evolutions = (value.evolutions as unknown[] | undefined) ?? []
  for (const evo of evolutions) {
    if (!isRecord(evo)) return { ok: false, message: '演化记录必须是对象' }
    if (typeof evo.id !== 'string' || typeof evo.title !== 'string') {
      return { ok: false, message: '演化记录缺少 id / title' }
    }
    if (!VALID_RUNGS.has(Number(evo.rung))) return { ok: false, message: `演化记录 ${evo.title} 的阶梯无效` }
  }
  const state = value as unknown as SelfStateDocument
  state.formatVersion = expectedVersion
  state.identity = {
    id: state.identity.id,
    name: state.identity.name,
    purpose: typeof state.identity.purpose === 'string' ? state.identity.purpose : '',
    values: Array.isArray(state.identity.values) ? state.identity.values.map(String) : [],
    preferences: Array.isArray(state.identity.preferences)
      ? state.identity.preferences.map(String)
      : [],
    ...(state.identity.role ? { role: state.identity.role } : {}),
    createdAt:
      typeof state.identity.createdAt === 'number' ? state.identity.createdAt : Date.now(),
    source: typeof state.identity.source === 'string' ? state.identity.source : 'host',
    changes: Array.isArray(state.identity.changes) ? state.identity.changes : []
  }
  state.commitments = state.commitments ?? []
  state.intents = state.intents ?? []
  state.evolutions = evolutions as SelfEvolutionRecord[]
  state.learnedSkills = state.learnedSkills ?? []
  state.memoryRefs = state.memoryRefs ?? []
  state.selfModelHistory = state.selfModelHistory ?? []
  if (!isRecord(state.extensions)) {
    // 旧版本没有 extensions：把未知顶层字段收进 extensions，兼容写入。
    const known = new Set([
      'formatVersion',
      'identity',
      'commitments',
      'intents',
      'evolutions',
      'learnedSkills',
      'memoryRefs',
      'selfModelHistory',
      'lastCompleted',
      'resume',
      'extensions',
      'revision',
      'updatedAt'
    ])
    const extras: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(state)) {
      if (!known.has(key)) extras[key] = val
    }
    state.extensions = extras
  }
  state.revision = typeof state.revision === 'number' ? state.revision : 0
  state.updatedAt = typeof state.updatedAt === 'number' ? state.updatedAt : 0
  return { ok: true, state }
}

/**
 * 按迁移链把文档前向迁移到目标版本。没有可用迁移时明确失败，
 * 不会假装读懂了新格式，也不会用损坏数据继续。
 */
export function migrateSelfStateDocument(
  value: unknown,
  targetVersion = SELF_STATE_FORMAT_VERSION,
  migrations: SelfStateMigration[] = []
): { ok: true; doc: Record<string, unknown>; fromVersion: number; migrated: boolean } | { ok: false; code: SelfStateReadErrorCode; message: string } {
  if (!isRecord(value)) return { ok: false, code: 'invalid', message: '自我状态必须是对象' }
  const fromVersion = value.formatVersion
  if (typeof fromVersion !== 'number' || !Number.isInteger(fromVersion) || fromVersion < 1) {
    return { ok: false, code: 'invalid', message: '缺少有效的 formatVersion' }
  }
  if (fromVersion > targetVersion) {
    return {
      ok: false,
      code: 'newer-format',
      message: `状态格式 ${fromVersion} 比当前内核支持的 ${targetVersion} 更新，不能降级读取`
    }
  }
  let doc: Record<string, unknown> = structuredClone(value)
  let version = fromVersion
  let guard = 0
  while (version < targetVersion) {
    if (guard++ > 100) {
      return { ok: false, code: 'migration-failed', message: '迁移链出现循环' }
    }
    const migration = migrations.find((m) => m.from === version && m.to > version)
    if (!migration) {
      return {
        ok: false,
        code: 'migration-failed',
        message: `没有从状态格式 ${version} 到 ${targetVersion} 的迁移`
      }
    }
    try {
      doc = migration.migrate(structuredClone(doc))
      doc.formatVersion = migration.to
      version = migration.to
    } catch (err) {
      return {
        ok: false,
        code: 'migration-failed',
        message: `状态迁移 ${migration.from}→${migration.to} 失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  }
  return { ok: true, doc, fromVersion, migrated: fromVersion !== targetVersion }
}

/** 创建初始连续自我文档：身份由宿主提供一次。 */
export function createInitialSelfState(
  seed: SelfIdentitySeed,
  now = Date.now(),
  formatVersion = SELF_STATE_FORMAT_VERSION
): SelfStateDocument {
  return {
    formatVersion,
    identity: {
      id: seed.id,
      name: seed.name,
      purpose: seed.purpose ?? '',
      values: [...(seed.values ?? [])],
      preferences: [...(seed.preferences ?? [])],
      ...(seed.role ? { role: seed.role } : {}),
      createdAt: now,
      source: seed.source ?? 'host',
      changes: []
    },
    commitments: [],
    intents: [],
    evolutions: [],
    learnedSkills: [],
    memoryRefs: [],
    selfModelHistory: [],
    extensions: {},
    revision: 0,
    updatedAt: now
  }
}

/**
 * 持久化自我状态。同一身份同一时刻只允许一个执行者；
 * 写入者租约由 service.ts 提供，这里只负责状态格式与原子持久化。
 */
export class SelfStateStore {
  readonly root: string
  readonly statePath: string
  readonly snapshotDir: string
  readonly journalPath: string
  private readonly targetVersion: number
  private readonly migrations: SelfStateMigration[]
  private readonly clock: () => number
  private readonly maxModelHistory: number
  private readonly maxSnapshots: number

  constructor(root: string, options: SelfStateStoreOptions = {}) {
    this.root = root
    this.statePath = path.join(root, 'state.json')
    this.snapshotDir = path.join(root, 'snapshots')
    this.journalPath = path.join(root, 'journal.jsonl')
    this.targetVersion = options.targetVersion ?? SELF_STATE_FORMAT_VERSION
    this.migrations = options.migrations ?? []
    this.clock = options.clock ?? (() => Date.now())
    this.maxModelHistory = options.maxModelHistory ?? 20
    this.maxSnapshots = options.maxSnapshots ?? 0
  }

  exists(): boolean {
    return fs.existsSync(this.statePath)
  }

  /**
   * 读取并（必要时）迁移。迁移前先保存旧版本快照；
   * 校验失败或迁移失败返回明确错误，不覆盖原文件。
   */
  read(): SelfStateReadResult {
    if (!fs.existsSync(this.statePath)) {
      return { ok: false, code: 'missing', message: '还没有保存过自我状态' }
    }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'))
    } catch (err) {
      return {
        ok: false,
        code: 'invalid',
        message: `自我状态不是合法 JSON：${err instanceof Error ? err.message : String(err)}`
      }
    }
    if (isRecord(raw) && typeof raw.formatVersion === 'number' && raw.formatVersion > this.targetVersion) {
      return {
        ok: false,
        code: 'newer-format',
        message: `状态格式 ${raw.formatVersion} 比当前内核支持的 ${this.targetVersion} 更新，不能降级读取`,
        formatVersion: raw.formatVersion
      }
    }
    const migrated = migrateSelfStateDocument(raw, this.targetVersion, this.migrations)
    if (!migrated.ok) return migrated
    let snapshotPath: string | undefined
    if (migrated.migrated) {
      try {
        snapshotPath = this.writeSnapshot(raw, `v${migrated.fromVersion}`, this.clock())
      } catch (err) {
        return {
          ok: false,
          code: 'migration-failed',
          message: `迁移前无法保存旧版本快照，取消迁移：${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
    const validated = validateSelfStateDocument(migrated.doc, this.targetVersion)
    if (!validated.ok) return { ok: false, code: 'invalid', message: validated.message }
    const state = validated.state
    if (state.revision === 0) state.revision = 1
    if (migrated.migrated) {
      // 迁移后的状态写回；原格式完整快照已保留，旧内核可回退读取。
      state.revision += 1
      state.updatedAt = this.clock()
      try {
        atomicWrite(this.statePath, JSON.stringify(state, null, 2))
      } catch (err) {
        return {
          ok: false,
          code: 'migration-failed',
          message: `迁移结果写入失败：${err instanceof Error ? err.message : String(err)}`
        }
      }
      this.appendJournal({ type: 'migrated', from: migrated.fromVersion, to: this.targetVersion, snapshotPath })
    }
    return { ok: true, state, migrated: migrated.migrated, snapshotPath }
  }

  /** 读取不迁移、不写入，供只读诊断与旧版本兼容检查。 */
  peek(): { ok: true; raw: Record<string, unknown> } | { ok: false; message: string } {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'))
      if (!isRecord(raw)) return { ok: false, message: '自我状态必须是对象' }
      return { ok: true, raw }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * 首次启动创建状态；已有状态则读取并核对身份一致。
   * 身份不同说明两个身份想写同一份状态：拒绝，而不是合并它们。
   */
  initialize(
    seed: SelfIdentitySeed
  ): { ok: true; state: SelfStateDocument; created: boolean } | { ok: false; code: SelfStateReadErrorCode; message: string } {
    const existing = this.read()
    if (existing.ok) {
      if (existing.state.identity.id !== seed.id) {
        return {
          ok: false,
          code: 'identity-mismatch',
          message: `状态属于身份 ${existing.state.identity.id}，不能用 ${seed.id} 接管`
        }
      }
      return { ok: true, state: existing.state, created: false }
    }
    if (existing.code !== 'missing') {
      return { ok: false, code: existing.code, message: existing.message }
    }
    const now = this.clock()
    const state = createInitialSelfState(seed, now, this.targetVersion)
    state.revision = 1
    atomicWrite(this.statePath, JSON.stringify(state, null, 2))
    this.appendJournal({ type: 'initialized', identityId: seed.id, formatVersion: this.targetVersion })
    return { ok: true, state, created: true }
  }

  /** 原子写入完整状态；调用方负责先修改草稿。 */
  write(state: SelfStateDocument, reason?: string): SelfStateDocument {
    const validated = validateSelfStateDocument(state, this.targetVersion)
    if (!validated.ok) throw new Error(`自我状态无效：${validated.message}`)
    const next = validated.state
    next.revision = state.revision + 1
    next.updatedAt = this.clock()
    atomicWrite(this.statePath, JSON.stringify(next, null, 2))
    this.appendJournal({ type: 'write', revision: next.revision, reason })
    return next
  }

  /** 读-改-写（同步）。单写入者由执行者租约保证。 */
  mutate(mutator: (draft: SelfStateDocument) => void, reason?: string): SelfStateDocument {
    const read = this.read()
    if (!read.ok) throw new Error(`读取自我状态失败：${read.message}`)
    const draft = structuredClone(read.state)
    mutator(draft)
    return this.write(draft, reason)
  }

  /** 记录身份的一次演化：必须带理由与来源。 */
  changeIdentity(
    field: SelfIdentityChange['field'],
    value: unknown,
    reason: string,
    source: string
  ): SelfStateDocument {
    if (!reason.trim() || !source.trim()) throw new Error('身份变更必须留下理由和来源')
    return this.mutate((draft) => {
      const before = draft.identity[field]
      if (field === 'values' || field === 'preferences') {
        ;(draft.identity[field] as unknown) = Array.isArray(value) ? value.map(String) : []
      } else {
        ;(draft.identity[field] as unknown) = value
      }
      draft.identity.changes.push({
        at: this.clock(),
        field,
        from: before,
        to: value,
        reason,
        source
      })
    }, `identity:${field}`)
  }

  addCommitment(input: Omit<SelfCommitment, 'createdAt' | 'updatedAt'> & { createdAt?: number }): SelfStateDocument {
    return this.mutate((draft) => {
      if (draft.commitments.some((c) => c.id === input.id)) {
        throw new Error(`承诺 id 已存在：${input.id}`)
      }
      const now = input.createdAt ?? this.clock()
      draft.commitments.push({ ...input, createdAt: now, updatedAt: now })
    }, 'commitment:add')
  }

  updateCommitment(
    id: string,
    patch: Partial<Pick<SelfCommitment, 'title' | 'status' | 'priority' | 'progress' | 'nextStep' | 'lastBlockedReason' | 'blockedCount' | 'detail'>>
  ): SelfStateDocument {
    return this.mutate((draft) => {
      const item = draft.commitments.find((c) => c.id === id)
      if (!item) throw new Error(`没有这个承诺：${id}`)
      Object.assign(item, patch, { updatedAt: this.clock() })
    }, `commitment:update:${id}`)
  }

  recordIntent(intent: SelfIntent): SelfStateDocument {
    return this.mutate((draft) => {
      const index = draft.intents.findIndex((i) => i.id === intent.id)
      if (index >= 0) draft.intents[index] = { ...draft.intents[index], ...intent }
      else draft.intents.push(intent)
    }, `intent:${intent.id}`)
  }

  recordEvolution(record: SelfEvolutionRecord): SelfStateDocument {
    return this.mutate((draft) => {
      const index = draft.evolutions.findIndex((e) => e.id === record.id)
      if (index >= 0) {
        const prev = draft.evolutions[index]
        draft.evolutions[index] = {
          ...prev,
          ...record,
          attempts: Math.max(prev.attempts, record.attempts)
        }
      } else {
        draft.evolutions.push(record)
      }
    }, `evolution:${record.id}`)
  }

  /** 保存自我模型历史；只保留最近的若干条。 */
  recordSelfModel(
    model: SelfModel,
    summary?: string,
    checkpoint?: { resume: NonNullable<SelfStateDocument['resume']>; completed: boolean }
  ): SelfStateDocument {
    return this.mutate((draft) => {
      // 恢复点与其对应的模型在同一次原子替换中提交。更新交接不代表任务完成。
      if (checkpoint) {
        draft.resume = checkpoint.resume
        if (checkpoint.completed) {
          const { at, taskId, note } = checkpoint.resume
          draft.lastCompleted = { at, taskId, summary: note }
        }
      }
      draft.selfModelHistory.push({
        revision: model.revision,
        generatedAt: model.generatedAt,
        model,
        ...(summary ? { summary } : {})
      })
      if (draft.selfModelHistory.length > this.maxModelHistory) {
        draft.selfModelHistory = draft.selfModelHistory.slice(-this.maxModelHistory)
      }
    }, `self-model:${model.revision}`)
  }

  recordResume(input: NonNullable<SelfStateDocument['resume']>): SelfStateDocument {
    return this.mutate((draft) => {
      draft.resume = input
      draft.lastCompleted = {
        at: input.at,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.note ? { summary: input.note } : {})
      }
    }, 'resume')
  }

  /** 在快照目录保存一份完整状态；返回路径。 */
  snapshot(label?: string): string {
    const read = this.read()
    if (!read.ok) throw new Error(`无法快照自我状态：${read.message}`)
    return this.writeSnapshot(read.state, label ?? `rev${read.state.revision}`, this.clock())
  }

  private writeSnapshot(raw: unknown, label: string, at: number): string {
    fs.mkdirSync(this.snapshotDir, { recursive: true, mode: 0o700 })
    const safe = label.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60)
    const file = path.join(this.snapshotDir, `state-${at}-${safe}.json`)
    atomicWrite(file, JSON.stringify(raw, null, 2))
    this.pruneSnapshots()
    return file
  }

  private pruneSnapshots(): void {
    if (!this.maxSnapshots) return
    try {
      const files = fs
        .readdirSync(this.snapshotDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
      while (files.length > this.maxSnapshots) {
        const removed = files.shift()
        if (removed) fs.unlinkSync(path.join(this.snapshotDir, removed))
      }
    } catch {
      // 清理旧快照失败不影响主写入。
    }
  }

  listSnapshots(): string[] {
    if (!fs.existsSync(this.snapshotDir)) return []
    return fs
      .readdirSync(this.snapshotDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => path.join(this.snapshotDir, f))
  }

  /** 读取一份快照（不迁移、不写入）；用于核对旧版本可读性。 */
  readSnapshot(file: string): { ok: true; raw: Record<string, unknown> } | { ok: false; message: string } {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!isRecord(raw)) return { ok: false, message: '快照必须是对象' }
      return { ok: true, raw }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  /** 只追加的兼容日志；旧版本仍可以从这里读出最近事件。 */
  appendJournal(event: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 })
      fs.appendFileSync(
        this.journalPath,
        JSON.stringify({ at: this.clock(), ...event }) + '\n',
        { mode: 0o600 }
      )
    } catch {
      // 日志不是状态本体；失败不影响已原子写入的状态。
    }
  }

  readJournal(limit = 100): Array<Record<string, unknown>> {
    try {
      const lines = fs.readFileSync(this.journalPath, 'utf8').trim().split('\n').filter(Boolean)
      return lines.slice(-limit).flatMap((line) => {
        try {
          const parsed = JSON.parse(line)
          return isRecord(parsed) ? [parsed] : []
        } catch {
          return []
        }
      })
    } catch {
      return []
    }
  }
}

/** 比较交接前后的连续自我：身份、承诺、意图、演化目标是否连续。 */
export interface ContinuityComparison {
  identityContinuous: boolean
  missingCommitments: string[]
  addedCommitments: string[]
  missingIntents: string[]
  missingEvolutions: string[]
  problems: string[]
}

export function compareContinuity(
  before: SelfStateDocument,
  after: SelfStateDocument
): ContinuityComparison {
  const problems: string[] = []
  if (before.identity.id !== after.identity.id) {
    problems.push(`身份不连续：${before.identity.id} → ${after.identity.id}`)
  }
  const afterCommitments = new Map(after.commitments.map((c) => [c.id, c]))
  const beforeCommitments = new Map(before.commitments.map((c) => [c.id, c]))
  const missingCommitments = before.commitments
    .filter((c) => c.status !== 'done' && c.status !== 'abandoned' && !afterCommitments.has(c.id))
    .map((c) => c.id)
  if (missingCommitments.length) {
    problems.push(`未完成承诺丢失：${missingCommitments.join(', ')}`)
  }
  const addedCommitments = after.commitments
    .filter((c) => !beforeCommitments.has(c.id))
    .map((c) => c.id)
  const beforeIntents = new Set(before.intents.map((i) => i.id))
  const missingIntents = before.intents
    .filter((i) => i.status !== 'succeeded' && i.status !== 'rejected' && i.status !== 'abandoned' && !after.intents.some((x) => x.id === i.id))
    .map((i) => i.id)
  if (missingIntents.length) problems.push(`未完成意图丢失：${missingIntents.join(', ')}`)
  const missingEvolutions = before.evolutions
    .filter((e) => !after.evolutions.some((x) => x.id === e.id) && e.status !== 'abandoned')
    .map((e) => e.id)
  if (missingEvolutions.length) problems.push(`演化记录丢失：${missingEvolutions.join(', ')}`)
  void beforeIntents
  return {
    identityContinuous: before.identity.id === after.identity.id,
    missingCommitments,
    addedCommitments,
    missingIntents,
    missingEvolutions,
    problems
  }
}
