/**
 * 内核自更新：版本槽、清单校验、本地签名 / 验签、状态机与启动选槽。
 *
 * 这是内核自更新机制的唯一权威实现。稳定宿主（桌面应用引导 / 外部监督者）
 * 可以携带一份打包时的固定副本，但只是复用这里的纯状态机与校验规则；
 * 它不依赖当前可替换的内核版本本身，因此坏内核不会破坏回退能力。
 *
 * 内核 bundle 被当作不可信输入：必须通过清单哈希、宿主 API 版本与本机
 * 固定签名钥匙的核验，才能被切换或加载。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const KERNEL_STATE_FORMAT_VERSION = 1
export const KERNEL_MANIFEST_FORMAT_VERSION = 1
/** 稳定宿主与内核 bundle 之间的契约版本；与内核 src/kernel.ts 保持一致。 */
export const KERNEL_HOST_API_VERSION = 1
export const KERNEL_MAX_TRIAL_ATTEMPTS = 2

export interface KernelManifestFile {
  path: string
  size: number
  sha256: string
}

export interface KernelCompatibility {
  hostApi: number
  extensionManifestVersions: number[]
  extensionStateFormatVersions: number[]
  extensionRunnerProtocols: number[]
}

export interface KernelManifest {
  formatVersion: number
  name: string
  kernelVersion: string
  coreVersion: string
  builtAt: string
  apiVersion: number
  compatibility: KernelCompatibility
  sourceDigest: string
  entries: { index: string }
  files: KernelManifestFile[]
  bundled?: boolean
  signature?: { algorithm: 'ed25519'; keyId: string; value: string }
}

export interface KernelSlotRecord {
  id: string
  kernelVersion: string
  coreVersion?: string
  path: string
  status: 'built' | 'trying' | 'active' | 'stable' | 'superseded' | 'failed' | 'quarantined' | 'bundled'
  attempts: number
  createdAt: number
  updatedAt: number
  sourceDigest?: string
  manifestDigest?: string
  apiVersion?: number
  compatibility?: KernelCompatibility
  builtBy?: string
  verifiedAt?: number
  activatedAt?: number
  promotedAt?: number
  lastAttemptAt?: number
  failureReason?: string
}

export interface KernelBuildRecord {
  at: number
  ok: boolean
  stage?: string
  version?: string
  slotId?: string
  reason?: string
  durationMs?: number
  tests?: { ran: boolean; total: number; passed: number; failed: number }
}

export interface KernelState {
  formatVersion: number
  current?: string
  stable?: string
  candidate?: string
  slots: Record<string, KernelSlotRecord>
  lastRollbackReason?: string
  lastBuild?: KernelBuildRecord
  /** 正在观察期内的候选版本；重启后可从状态里看到上次观察是否中断。 */
  observation?: KernelObservation
  updatedAt?: number
}

export interface KernelObservation {
  slotId: string
  startedAt: number
  windowMs: number
  pid: number
}

export interface KernelSelection {
  id: string
  dir: string
  manifest?: KernelManifest
  bundled: boolean
  /** 正在试用候选版本（观察期开始前）。 */
  trial: boolean
  attempt?: number
  rolledBackFrom?: string
  rollbackReason?: string
}

export interface KernelVerification {
  ok: boolean
  manifest?: KernelManifest
  manifestDigest?: string
  errors: string[]
}

export function kernelStateFile(root: string): string {
  return path.join(root, 'state.json')
}

export function kernelSigningKeyFile(root: string): string {
  return path.join(root, 'signing-key.json')
}

export function kernelTrustKeyFile(root: string): string {
  return path.join(root, 'trusted-key.json')
}

function atomicWrite(file: string, data: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const fd = fs.openSync(tmp, 'wx', mode)
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function safeKernelSlotId(id: string): boolean {
  return /^[A-Za-z0-9._-]{1,120}$/.test(id) && id !== '.' && id !== '..'
}

export function kernelVersionsDir(root: string): string {
  return path.join(root, 'versions')
}

export function kernelSlotDir(root: string, id: string): string {
  if (!safeKernelSlotId(id)) throw new Error(`非法内核版本槽标识：${id}`)
  return path.join(kernelVersionsDir(root), id)
}

export function emptyKernelState(now = Date.now()): KernelState {
  return { formatVersion: KERNEL_STATE_FORMAT_VERSION, slots: {}, updatedAt: now }
}

export function normalizeKernelState(raw: unknown): KernelState | undefined {
  if (!isObject(raw) || raw['formatVersion'] !== KERNEL_STATE_FORMAT_VERSION) return undefined
  const slotsRaw = raw['slots']
  if (!isObject(slotsRaw)) return undefined
  const slots: Record<string, KernelSlotRecord> = {}
  for (const [id, value] of Object.entries(slotsRaw)) {
    if (!safeKernelSlotId(id) || !isObject(value)) continue
    const status = String(value['status'] ?? 'built')
    if (!['built', 'trying', 'active', 'stable', 'superseded', 'failed', 'quarantined', 'bundled'].includes(status)) {
      continue
    }
    slots[id] = {
      id,
      kernelVersion: String(value['kernelVersion'] ?? ''),
      path: String(value['path'] ?? ''),
      status: status as KernelSlotRecord['status'],
      attempts: Number.isFinite(Number(value['attempts'])) ? Math.max(0, Number(value['attempts'])) : 0,
      createdAt: Number.isFinite(Number(value['createdAt'])) ? Number(value['createdAt']) : 0,
      updatedAt: Number.isFinite(Number(value['updatedAt'])) ? Number(value['updatedAt']) : 0,
      ...(typeof value['coreVersion'] === 'string' ? { coreVersion: value['coreVersion'] } : {}),
      ...(typeof value['sourceDigest'] === 'string' ? { sourceDigest: value['sourceDigest'] } : {}),
      ...(typeof value['manifestDigest'] === 'string' ? { manifestDigest: value['manifestDigest'] } : {}),
      ...(typeof value['apiVersion'] === 'number' ? { apiVersion: value['apiVersion'] } : {}),
      ...(isObject(value['compatibility'])
        ? { compatibility: value['compatibility'] as unknown as KernelCompatibility }
        : {}),
      ...(typeof value['builtBy'] === 'string' ? { builtBy: value['builtBy'] } : {}),
      ...(typeof value['verifiedAt'] === 'number' ? { verifiedAt: value['verifiedAt'] } : {}),
      ...(typeof value['activatedAt'] === 'number' ? { activatedAt: value['activatedAt'] } : {}),
      ...(typeof value['promotedAt'] === 'number' ? { promotedAt: value['promotedAt'] } : {}),
      ...(typeof value['lastAttemptAt'] === 'number'
        ? { lastAttemptAt: value['lastAttemptAt'] }
        : {}),
      ...(typeof value['failureReason'] === 'string'
        ? { failureReason: value['failureReason'] }
        : {})
    }
  }
  return {
    formatVersion: KERNEL_STATE_FORMAT_VERSION,
    ...(typeof raw['current'] === 'string' ? { current: raw['current'] } : {}),
    ...(typeof raw['stable'] === 'string' ? { stable: raw['stable'] } : {}),
    ...(typeof raw['candidate'] === 'string' ? { candidate: raw['candidate'] } : {}),
    slots,
    ...(typeof raw['lastRollbackReason'] === 'string'
      ? { lastRollbackReason: raw['lastRollbackReason'] }
      : {}),
    ...(isObject(raw['lastBuild']) ? { lastBuild: raw['lastBuild'] as unknown as KernelBuildRecord } : {}),
    ...(isObject(raw['observation']) &&
    typeof raw['observation']['slotId'] === 'string' &&
    typeof raw['observation']['startedAt'] === 'number' &&
    typeof raw['observation']['windowMs'] === 'number' &&
    typeof raw['observation']['pid'] === 'number'
      ? { observation: raw['observation'] as unknown as KernelObservation }
      : {}),
    ...(typeof raw['updatedAt'] === 'number' ? { updatedAt: raw['updatedAt'] } : {})
  }
}

export function readKernelState(root: string): KernelState | undefined {
  try {
    return normalizeKernelState(JSON.parse(fs.readFileSync(kernelStateFile(root), 'utf8')))
  } catch {
    return undefined
  }
}

export function writeKernelState(root: string, state: KernelState, now = Date.now()): void {
  state.updatedAt = now
  atomicWrite(kernelStateFile(root), `${JSON.stringify(state, null, 2)}\n`)
}

/** 读取但不修改；损坏时返回 undefined，绝不猜测状态。 */
export function readKernelStateStrict(root: string): { ok: true; state?: KernelState } | { ok: false; reason: string } {
  const file = kernelStateFile(root)
  if (!fs.existsSync(file)) return { ok: true }
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    const state = normalizeKernelState(raw)
    if (!state) return { ok: false, reason: '内核版本状态格式未知或损坏，保留原文件不覆盖' }
    return { ok: true, state }
  } catch (err) {
    return { ok: false, reason: `内核版本状态无法解析：${err instanceof Error ? err.message : String(err)}` }
  }
}

interface SigningKey {
  formatVersion: number
  keyId: string
  algorithm: 'ed25519'
  publicKey: string
  privateKey: string
  createdAt: number
}

export function ensureKernelSigningKey(root: string): { keyId: string; publicKey: string; privateKey: string } {
  const file = kernelSigningKeyFile(root)
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SigningKey>
    if (raw.algorithm === 'ed25519' && raw.publicKey && raw.privateKey && raw.keyId) {
      return { keyId: raw.keyId, publicKey: raw.publicKey, privateKey: raw.privateKey }
    }
  } catch {
    /* 重新生成，但已有损坏文件先归档 */
    if (fs.existsSync(file)) {
      const archive = `${file}.corrupt-${Date.now()}`
      try {
        fs.renameSync(file, archive)
      } catch {
        /* ignore */
      }
    }
  }
  const pair = crypto.generateKeyPairSync('ed25519')
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const keyId = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16)
  const record: SigningKey = {
    formatVersion: 1,
    keyId,
    algorithm: 'ed25519',
    publicKey,
    privateKey,
    createdAt: Date.now()
  }
  atomicWrite(file, `${JSON.stringify(record, null, 2)}\n`, 0o600)
  atomicWrite(
    kernelTrustKeyFile(root),
    `${JSON.stringify({ formatVersion: 1, keyId, algorithm: 'ed25519', publicKey, createdAt: record.createdAt }, null, 2)}\n`
  )
  return { keyId, publicKey, privateKey }
}

export function readKernelTrustKey(
  root: string
): { keyId: string; publicKey: string } | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(kernelTrustKeyFile(root), 'utf8')) as Record<string, unknown>
    if (raw['algorithm'] !== 'ed25519') return undefined
    if (typeof raw['keyId'] !== 'string' || typeof raw['publicKey'] !== 'string') return undefined
    return { keyId: raw['keyId'], publicKey: raw['publicKey'] }
  } catch {
    return undefined
  }
}

function manifestPayload(manifest: Omit<KernelManifest, 'signature'>): string {
  return JSON.stringify(manifest)
}

export function digestKernelManifest(manifest: Omit<KernelManifest, 'signature'>): string {
  return crypto.createHash('sha256').update(manifestPayload(manifest)).digest('hex')
}

/** 用本机固定本地钥匙签名清单；只签名清单，不改变构建产物。 */
export function signKernelManifest(root: string, manifest: KernelManifest): KernelManifest {
  const { signature: _signature, ...unsigned } = manifest
  const key = ensureKernelSigningKey(root)
  const value = crypto.sign(null, Buffer.from(manifestPayload(unsigned)), key.privateKey).toString('base64')
  return {
    ...unsigned,
    signature: { algorithm: 'ed25519', keyId: key.keyId, value }
  }
}

function validManifestStructure(raw: unknown): raw is KernelManifest {
  if (!isObject(raw)) return false
  if (raw['formatVersion'] !== KERNEL_MANIFEST_FORMAT_VERSION) return false
  if (raw['name'] !== 'zhiliao-kernel') return false
  if (typeof raw['kernelVersion'] !== 'string' || !raw['kernelVersion']) return false
  if (typeof raw['coreVersion'] !== 'string') return false
  if (typeof raw['builtAt'] !== 'string') return false
  if (typeof raw['apiVersion'] !== 'number') return false
  if (!isObject(raw['entries']) || typeof raw['entries']['index'] !== 'string') return false
  if (!Array.isArray(raw['files'])) return false
  if (!isObject(raw['compatibility'])) return false
  if (typeof raw['compatibility']['hostApi'] !== 'number') return false
  for (const field of [
    'extensionManifestVersions',
    'extensionStateFormatVersions',
    'extensionRunnerProtocols'
  ]) {
    const list = raw['compatibility'][field]
    if (!Array.isArray(list) || !list.every((item) => typeof item === 'number')) return false
  }
  for (const entry of raw['files'] as unknown[]) {
    if (!isObject(entry)) return false
    if (typeof entry['path'] !== 'string' || typeof entry['sha256'] !== 'string') return false
    if (typeof entry['size'] !== 'number') return false
  }
  return true
}

function safeRelative(rel: string): boolean {
  return typeof rel === 'string' && !/[\\:\0]/.test(rel) &&
    rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/**
 * 核验一个用户区版本槽：清单结构 → 宿主 API 兼容 → 逐文件哈希 → 本机钥匙签名。
 * 任何一步失败都拒绝加载，并给出可展示的原因。
 */
export function verifyKernelSlot(root: string, id: string, slotDir: string): KernelVerification {
  const errors: string[] = []
  const manifestFile = path.join(slotDir, 'manifest.json')
  let raw: unknown
  try {
    if (!fs.lstatSync(slotDir).isDirectory()) return { ok: false, errors: ['内核槽不是普通目录'] }
    const stat = fs.lstatSync(manifestFile)
    if (!stat.isFile()) return { ok: false, errors: ['manifest.json 不是普通文件'] }
    raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  } catch (err) {
    return { ok: false, errors: [`没有可读取的 manifest.json：${err instanceof Error ? err.message : String(err)}`] }
  }
  if (!validManifestStructure(raw)) return { ok: false, errors: ['内核清单格式无效'] }
  const manifest = raw as KernelManifest
  if (manifest.apiVersion !== KERNEL_HOST_API_VERSION || manifest.compatibility.hostApi !== KERNEL_HOST_API_VERSION) {
    errors.push(
      `内核 API 版本 ${manifest.apiVersion} / 宿主契约 ${manifest.compatibility.hostApi} 与当前宿主 ${KERNEL_HOST_API_VERSION} 不兼容`
    )
  }
  if (!safeRelative(manifest.entries.index)) errors.push('内核入口路径非法')
  const rootReal = (() => {
    try {
      return fs.realpathSync(slotDir)
    } catch {
      return path.resolve(slotDir)
    }
  })()
  const listed = new Set<string>()
  for (const file of manifest.files) {
    if (!safeRelative(file.path)) {
      errors.push(`清单包含非法路径：${file.path}`)
      continue
    }
    if (listed.has(file.path)) errors.push(`清单路径重复：${file.path}`)
    listed.add(file.path)
    const absolute = path.join(slotDir, file.path)
    try {
      const stat = fs.lstatSync(absolute)
      if (!stat.isFile()) {
        errors.push(`版本文件不是普通文件：${file.path}`)
        continue
      }
      const real = fs.realpathSync(absolute)
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        errors.push(`版本文件越出槽目录：${file.path}`)
        continue
      }
      if (stat.size !== file.size) errors.push(`版本文件大小不符：${file.path}`)
      const digest = crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')
      if (digest !== file.sha256) errors.push(`版本文件哈希不符：${file.path}`)
    } catch {
      errors.push(`版本文件缺失：${file.path}`)
    }
  }
  // 桌面加载器可以直接加载 dist 下的子模块，入口通过校验并不足够。
  const checkDirectory = (dir: string): void => {
    for (const item of fs.readdirSync(path.join(slotDir, dir), { withFileTypes: true })) {
      const rel = dir + '/' + item.name
      if (item.isDirectory()) checkDirectory(rel)
      else if (!item.isFile() || !listed.has(rel)) errors.push(`未受清单保护的版本文件：${rel}`)
    }
  }
  try {
    if (!fs.lstatSync(path.join(slotDir, 'dist')).isDirectory()) errors.push('dist 不是普通目录')
    else checkDirectory('dist')
    // 早期桌面槽只列出 JS 文件。仅兼容固定的 ESM 标记，禁止额外解析规则。
    if (!listed.has('package.json')) {
      const pkg = path.join(slotDir, 'package.json')
      if (!fs.lstatSync(pkg).isFile() || fs.readFileSync(pkg, 'utf8').trim() !== '{"type":"module"}') {
        errors.push('package.json 没有出现在清单里')
      }
    }
  } catch {
    errors.push('无法检查版本目录')
  }
  if (!listed.has(manifest.entries.index)) {
    errors.push('入口文件没有出现在清单里')
  }
  if (!fs.existsSync(path.join(slotDir, manifest.entries.index))) {
    errors.push('入口文件不存在')
  }
  if (errors.length) return { ok: false, errors }
  const { signature, ...unsigned } = manifest
  if (!signature || signature.algorithm !== 'ed25519' || typeof signature.keyId !== 'string' || typeof signature.value !== 'string') {
    return { ok: false, errors: ['内核清单缺少本地签名'] }
  }
  const trust = readKernelTrustKey(root)
  if (!trust) return { ok: false, errors: ['本机还没有内核信任钥匙，拒绝加载未验证版本'] }
  if (trust.keyId !== signature.keyId) {
    return { ok: false, errors: ['内核清单签名钥匙与本机信任钥匙不一致'] }
  }
  let valid = false
  try {
    valid = crypto.verify(
      null,
      Buffer.from(manifestPayload(unsigned)),
      trust.publicKey,
      Buffer.from(signature.value, 'base64')
    )
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, errors: ['内核清单签名校验失败'] }
  return { ok: true, manifest, manifestDigest: digestKernelManifest(unsigned), errors: [] }
}

function markSlotFailed(
  state: KernelState,
  id: string | undefined,
  reason: string,
  now: number,
  status: KernelSlotRecord['status'] = 'failed'
): void {
  if (id && state.slots[id]) {
    state.slots[id] = {
      ...state.slots[id]!,
      status,
      failureReason: reason,
      updatedAt: now
    }
  }
  if (state.candidate === id) delete state.candidate
  state.lastRollbackReason = reason
  state.updatedAt = now
}

/**
 * 决定本次启动加载哪个内核版本槽。若候选版本连续尝试失败或清单无效，
 * 在这里就回退到上一稳定版本并持久记录原因（不加载坏版本）。
 */
export function chooseKernelSlot(
  root: string,
  defaultDir: string,
  options: { now?: number; persist?: boolean } = {}
): KernelSelection {
  const now = options.now ?? Date.now()
  const persist = options.persist !== false
  const bundled = (rolledBackFrom?: string, rollbackReason?: string): KernelSelection => ({
    id: 'bundled',
    dir: defaultDir,
    bundled: true,
    trial: false,
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
    ...(rollbackReason ? { rollbackReason } : {})
  })
  const state = readKernelState(root)
  if (!state) return bundled()
  let write = false
  let rolledBackFrom: string | undefined
  let rollbackReason: string | undefined
  const id = state.candidate
  if (id && safeKernelSlotId(id)) {
    const record = state.slots[id]
    if (!record || record.status === 'failed' || record.status === 'quarantined' || record.status === 'superseded') {
      const reason = record?.failureReason ?? `候选版本 ${id} 不可用`
      state.lastRollbackReason = reason
      delete state.candidate
      if (record) {
        state.slots[id] = { ...record, status: 'failed', failureReason: reason, updatedAt: now }
      }
      rolledBackFrom = id
      rollbackReason = reason
      write = true
    } else if (record.attempts >= KERNEL_MAX_TRIAL_ATTEMPTS) {
      const reason = `候选内核 ${record.kernelVersion || id} 连续 ${record.attempts} 次启动未完成观察期，已回退上一稳定版本`
      markSlotFailed(state, id, reason, now, 'quarantined')
      rolledBackFrom = id
      rollbackReason = reason
      write = true
    } else {
      const dir = kernelSlotDir(root, id)
      const verified = verifyKernelSlot(root, id, dir)
      if (!verified.ok) {
        const reason = `候选内核 ${id} 校验失败：${verified.errors.join('；')}`
        markSlotFailed(state, id, reason, now, 'failed')
        rolledBackFrom = id
        rollbackReason = reason
        write = true
      } else {
        const attempts = record.attempts + 1
        state.slots[id] = {
          ...record,
          status: 'trying',
          attempts,
          lastAttemptAt: now,
          updatedAt: now,
          ...(verified.manifest ? { kernelVersion: verified.manifest.kernelVersion } : {})
        }
        write = true
        if (persist && write) writeKernelState(root, state, now)
        return {
          id,
          dir,
          ...(verified.manifest ? { manifest: verified.manifest } : {}),
          bundled: false,
          trial: true,
          attempt: attempts
        }
      }
    }
  }
  // 没有候选（或候选刚被回退）：加载当前稳定版本。
  for (const candidateId of [state.current, state.stable]) {
    if (!candidateId || !safeKernelSlotId(candidateId)) continue
    if (candidateId === 'bundled') continue
    if (!state.slots[candidateId]) continue
    const dir = kernelSlotDir(root, candidateId)
    const verified = verifyKernelSlot(root, candidateId, dir)
    if (verified.ok) {
      if (persist && write) writeKernelState(root, state, now)
      return {
        id: candidateId,
        dir,
        ...(verified.manifest ? { manifest: verified.manifest } : {}),
        bundled: false,
        trial: false,
        ...(rolledBackFrom ? { rolledBackFrom } : {}),
        ...(rollbackReason ? { rollbackReason } : {})
      }
    }
    const reason = `内核版本 ${candidateId} 校验失败：${verified.errors.join('；')}`
    state.slots[candidateId] = {
      ...state.slots[candidateId]!,
      status: 'failed',
      failureReason: reason,
      updatedAt: now
    }
    state.lastRollbackReason = reason
    write = true
    if (state.current === candidateId) delete state.current
    if (state.stable === candidateId) delete state.stable
  }
  if (persist && write) writeKernelState(root, state, now)
  return bundled(rolledBackFrom, rollbackReason)
}

/** 标记任意版本槽失败；若它曾是候选 / 当前 / 稳定版本同时清除引用，交给选槽回退。 */
export function failKernelVersion(
  root: string,
  id: string,
  reason: string,
  options: { now?: number; quarantined?: boolean } = {}
): void {
  const state = readKernelState(root)
  if (!state) return
  const now = options.now ?? Date.now()
  const record = state.slots[id]
  if (record) {
    state.slots[id] = {
      ...record,
      status: options.quarantined ? 'quarantined' : 'failed',
      failureReason: reason,
      updatedAt: now
    }
  }
  if (state.candidate === id) delete state.candidate
  if (state.current === id) delete state.current
  if (state.stable === id) delete state.stable
  state.lastRollbackReason = reason
  writeKernelState(root, state, now)
}

/**
 * 候选版本在启动阶段（加载 / 自检）失败时调用：标记失败、清除候选，
 * 使下一次选择回到稳定版本。
 */
export function failKernelCandidate(
  root: string,
  id: string,
  reason: string,
  options: { now?: number; quarantined?: boolean } = {}
): void {
  const state = readKernelState(root)
  if (!state) return
  const now = options.now ?? Date.now()
  const record = state.slots[id]
  if (record) {
    state.slots[id] = {
      ...record,
      status: options.quarantined ? 'quarantined' : 'failed',
      failureReason: reason,
      updatedAt: now
    }
  }
  if (state.candidate === id) delete state.candidate
  state.lastRollbackReason = reason
  writeKernelState(root, state, now)
}

/** 初始化 / 读取版本状态；默认把随应用携带的 bundled 内核记为当前稳定版本。 */
export function ensureKernelState(
  root: string,
  defaultDir: string,
  now = Date.now()
): KernelState {
  const existing = readKernelState(root)
  if (existing) return existing
  const state: KernelState = {
    formatVersion: KERNEL_STATE_FORMAT_VERSION,
    current: 'bundled',
    stable: 'bundled',
    slots: {
      bundled: {
        id: 'bundled',
        kernelVersion: 'bundled',
        path: defaultDir,
        status: 'bundled',
        attempts: 0,
        createdAt: now,
        updatedAt: now
      }
    },
    updatedAt: now
  }
  writeKernelState(root, state, now)
  return state
}

export interface KernelSlotRegistration {
  id?: string
  kernelVersion: string
  coreVersion?: string
  path: string
  sourceDigest?: string
  manifestDigest?: string
  apiVersion?: number
  compatibility?: KernelCompatibility
  builtBy?: string
  verifiedAt?: number
  status?: KernelSlotRecord['status']
}

/** 登记一个刚构建 / 已验证的版本槽（只追加，不覆盖已有槽目录）。 */
export function registerKernelSlot(
  root: string,
  input: KernelSlotRegistration,
  build?: KernelBuildRecord,
  now = Date.now()
): KernelSlotRecord {
  const state = ensureKernelState(root, input.path, now)
  const id = input.id ?? `k-${now}-${crypto.randomBytes(3).toString('hex')}`
  if (!safeKernelSlotId(id)) throw new Error(`非法内核版本槽标识：${id}`)
  const existing = state.slots[id]
  const record: KernelSlotRecord = {
    ...(existing ?? {}),
    id,
    kernelVersion: input.kernelVersion,
    path: input.path,
    status: input.status ?? existing?.status ?? 'built',
    attempts: existing?.attempts ?? 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...(input.coreVersion ? { coreVersion: input.coreVersion } : {}),
    ...(input.sourceDigest ? { sourceDigest: input.sourceDigest } : {}),
    ...(input.manifestDigest ? { manifestDigest: input.manifestDigest } : {}),
    ...(typeof input.apiVersion === 'number' ? { apiVersion: input.apiVersion } : {}),
    ...(input.compatibility ? { compatibility: input.compatibility } : {}),
    ...(input.builtBy ? { builtBy: input.builtBy } : {}),
    ...(typeof input.verifiedAt === 'number' ? { verifiedAt: input.verifiedAt } : {})
  }
  state.slots[id] = record
  if (build) state.lastBuild = build
  writeKernelState(root, state, now)
  return record
}

export interface KernelActivationResult {
  ok: boolean
  reason?: string
  previousStable?: string
  candidate?: string
}

/**
 * 激活一个已验证版本槽：保留当前稳定版本，登记候选并等待下一次启动试用。
 * 不原地覆盖当前运行版本；真正的切换由宿主重启后加载候选完成。
 */
export function activateKernelSlot(
  root: string,
  slotId: string,
  now = Date.now()
): KernelActivationResult {
  if (!safeKernelSlotId(slotId)) return { ok: false, reason: `非法内核版本槽标识：${slotId}` }
  const state = readKernelState(root)
  if (!state) return { ok: false, reason: '内核版本状态不存在，先初始化默认内核' }
  if (state.candidate === slotId) {
    return { ok: true, previousStable: state.stable ?? 'bundled', candidate: slotId }
  }
  if (state.candidate) {
    return {
      ok: false,
      reason: `已有候选版本 ${state.candidate} 在观察期；先完成观察或回滚，再激活新的版本`
    }
  }
  const record = state.slots[slotId]
  if (!record) return { ok: false, reason: `没有这个内核版本槽：${slotId}` }
  if (record.status === 'failed' || record.status === 'quarantined') {
    return { ok: false, reason: `版本槽 ${slotId} 已被标记失败，不能激活` }
  }
  if (state.current === slotId) return { ok: false, reason: `内核 ${slotId} 已经是当前稳定版本` }
  const dir = kernelSlotDir(root, slotId)
  const verified = verifyKernelSlot(root, slotId, dir)
  if (!verified.ok) {
    state.slots[slotId] = {
      ...record,
      status: 'failed',
      failureReason: `激活前校验失败：${verified.errors.join('；')}`,
      updatedAt: now
    }
    writeKernelState(root, state, now)
    return { ok: false, reason: `版本槽 ${slotId} 校验失败：${verified.errors.join('；')}` }
  }
  const previousStable = state.current ?? state.stable ?? 'bundled'
  state.stable = previousStable
  state.candidate = slotId
  state.slots[slotId] = {
    ...record,
    status: 'built',
    attempts: 0,
    activatedAt: now,
    verifiedAt: now,
    updatedAt: now
  }
  delete state.observation
  writeKernelState(root, state, now)
  return { ok: true, previousStable, candidate: slotId }
}

/** 观察期结束，把候选提升为新的当前 / 稳定版本。只有候选自己才能被提升。 */
export function promoteKernelCandidate(
  root: string,
  slotId: string,
  now = Date.now()
): { ok: boolean; reason?: string } {
  const state = readKernelState(root)
  if (!state) return { ok: false, reason: '内核版本状态不存在' }
  if (state.candidate !== slotId) {
    return { ok: false, reason: `内核 ${slotId} 不是当前候选版本，拒绝提升` }
  }
  const record = state.slots[slotId]
  if (!record) return { ok: false, reason: `没有这个内核版本槽：${slotId}` }
  if (record.status !== 'trying' && state.observation?.slotId !== slotId) return { ok: false, reason: '候选版本尚未试运行' }
  const verified = verifyKernelSlot(root, slotId, kernelSlotDir(root, slotId))
  if (!verified.ok) {
    const reason = `提升前校验失败：${verified.errors.join('；')}`
    failKernelCandidate(root, slotId, reason, { now })
    return { ok: false, reason }
  }
  state.stable = slotId
  state.current = slotId
  delete state.candidate
  delete state.observation
  state.slots[slotId] = {
    ...record,
    status: 'active',
    promotedAt: now,
    updatedAt: now
  }
  writeKernelState(root, state, now)
  return { ok: true }
}

/** 回滚候选到上一稳定版本并记录原因；不删除失败版本，便于诊断。 */
export function rollbackKernelCandidate(
  root: string,
  reason: string,
  now = Date.now()
): { ok: boolean; rolledBackFrom?: string; reason?: string } {
  const state = readKernelState(root)
  if (!state) return { ok: false, reason: '内核版本状态不存在' }
  const candidate = state.candidate
  if (!candidate) return { ok: false, reason: '没有正在试用的候选版本' }
  failKernelCandidate(root, candidate, reason, { now, quarantined: false })
  return { ok: true, rolledBackFrom: candidate, reason }
}

export function setKernelObservation(
  root: string,
  observation: KernelObservation | undefined,
  now = Date.now()
): void {
  const state = readKernelState(root)
  if (!state) return
  if (observation) state.observation = observation
  else delete state.observation
  writeKernelState(root, state, now)
}
