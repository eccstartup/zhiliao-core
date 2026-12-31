/**
 * 长期服务生命周期与单执行者租约。
 *
 * 同一身份在同一时刻只能有一个实际执行者；第二个窗口、第二个宿主或
 * 重启后的进程只能作为客户端连接，或者明确拒绝启动。锁有所有者、
 * 有效期和接管规则，避免把旧进程留下的锁永远当成活进程。
 *
 * 用户明确暂停、停止或退出是有效决定：停止原因会被持久记录，
 * 监督者不能因为“要保持持续运行”而反复拉起。自动恢复只针对意外中断
 * 和更新重启。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const EXECUTOR_LEASE_FORMAT_VERSION = 1
export const SERVICE_STATUS_FORMAT_VERSION = 1

export type ExecutorStopReason = 'user' | 'update' | 'shutdown' | 'error'

export interface ExecutorOwner {
  /** 本进程 / 服务实例的随机 id。 */
  id: string
  pid: number
  host: string
  kernelVersion?: string
  identityId?: string
  startedAt: number
  updatedAt: number
  expiresAt: number
  released: boolean
  stopReason?: ExecutorStopReason
  /** 更新重启时由监督者给出的版本槽，仅用于诊断。 */
  versionSlot?: string
}

export interface ExecutorLeaseFile {
  formatVersion: number
  owner: ExecutorOwner
}

export interface ExecutorLeaseOptions {
  ttlMs?: number
  clock?: () => number
  /** 测试注入：某个 pid 是否仍存在。 */
  pidAlive?: (pid: number) => boolean
  hostname?: () => string
}

export interface ExecutorHolder {
  owner: ExecutorOwner
  active: boolean
  expired: boolean
  pidAlive: boolean
}

export type ExecutorAcquireResult =
  | {
      ok: true
      owner: ExecutorOwner
      /** 接管了过期 / 已退出的旧所有者时给出原因。 */
      takeover?: { previous: ExecutorOwner; reason: string }
    }
  | { ok: false; reason: string; holder: ExecutorHolder }

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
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

export class ExecutorLease {
  readonly lockPath: string
  private readonly clock: () => number
  private readonly pidAlive: (pid: number) => boolean
  private readonly ttlMs: number
  private owner?: ExecutorOwner

  constructor(
    root: string,
    private readonly identity: {
      pid?: number
      kernelVersion?: string
      identityId?: string
      host?: string
      versionSlot?: string
    } = {},
    options: ExecutorLeaseOptions = {}
  ) {
    this.lockPath = path.join(root, 'executor.lock.json')
    this.clock = options.clock ?? (() => Date.now())
    this.pidAlive = options.pidAlive ?? defaultPidAlive
    this.ttlMs = options.ttlMs ?? 30_000
    this.hostname = options.hostname ?? (() => os.hostname())
  }

  private readonly hostname: () => string

  /** 读取当前锁状态，不修改文件。 */
  inspect(): ExecutorHolder | undefined {
    const file = this.readFile()
    if (!file) return undefined
    const now = this.clock()
    const owner = file.owner
    const expired = owner.expiresAt <= now
    const alive = this.pidAlive(owner.pid)
    return {
      owner,
      active: !owner.released && !expired && alive,
      expired,
      pidAlive: alive
    }
  }

  /** 读取已持久化的停止决定，监督者应据此不自动拉起。 */
  static stoppedReason(root: string): { reason: ExecutorStopReason; owner: ExecutorOwner } | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, 'executor.lock.json'), 'utf8')) as ExecutorLeaseFile
      if (raw?.formatVersion !== EXECUTOR_LEASE_FORMAT_VERSION || !raw.owner) return undefined
      if (raw.owner.released && raw.owner.stopReason) {
        return { reason: raw.owner.stopReason, owner: raw.owner }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** 清除用户主动停止的记录：仅当用户明确要求重新开始服务时调用。 */
  static clearStopIntent(root: string): void {
    const file = path.join(root, 'executor.lock.json')
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as ExecutorLeaseFile
      if (raw.owner?.released) fs.unlinkSync(file)
    } catch {
      /* ignore */
    }
  }

  private readFile(): ExecutorLeaseFile | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as Partial<ExecutorLeaseFile>
      if (
        raw?.formatVersion !== EXECUTOR_LEASE_FORMAT_VERSION ||
        !raw.owner ||
        typeof raw.owner.id !== 'string' ||
        typeof raw.owner.pid !== 'number' ||
        typeof raw.owner.expiresAt !== 'number'
      ) {
        return undefined
      }
      return raw as ExecutorLeaseFile
    } catch {
      return undefined
    }
  }

  /**
   * 申请成为唯一执行者。旧锁过期、进程已退出、或已被用户主动释放时可以接管；
   * 某个身份正在运行中的执行者不会被第二个进程抢占。
   */
  acquire(): ExecutorAcquireResult {
    const now = this.clock()
    for (let attempt = 0; attempt < 3; attempt++) {
      if (fs.existsSync(this.lockPath)) {
        const holder = this.inspect()
        if (holder && holder.active) {
          if (holder.owner.id === this.owner?.id) {
            return this.renew()
          }
          return {
            ok: false,
            reason: `身份已有一个执行者在运行（pid ${holder.owner.pid}，主机 ${holder.owner.host}）；这个进程只能作为客户端连接`,
            holder
          }
        }
        // 旧锁无效 / 过期 / 已释放 / 文件损坏：接管之前记录原因。
        const takeover = holder
          ? {
              previous: holder.owner,
              reason: holder.owner.released
                ? `旧执行者已释放（${holder.owner.stopReason ?? '未说明'}）`
                : holder.expired
                  ? '旧执行者租约已过期'
                  : '旧执行者进程已不存在'
            }
          : undefined
        // 归档损坏或过期的锁，便于审计，不自动删除历史。
        try {
          const archiveDir = path.join(path.dirname(this.lockPath), 'lease-archive')
          fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 })
          const latest = this.inspect()
          if (latest?.active || latest?.owner.id !== holder?.owner.id) continue
          fs.renameSync(
            this.lockPath,
            path.join(archiveDir, `lease-${now}-${crypto.randomUUID().slice(0, 8)}.json`)
          )
        } catch {
          // 竞争者可能已接管，不能删除它刚发布的新锁。
          continue
        }
        const claimed = this.claim(now)
        if (claimed.ok) {
          return takeover ? { ...claimed, takeover } : claimed
        }
        // 与另一个进程竞争创建失败：重试读取。
        continue
      }
      const claimed = this.claim(now)
      if (claimed.ok) return claimed
    }
    const holder = this.inspect()
    return {
      ok: false,
      reason: '无法取得执行者租约：另一个进程正在同时申请',
      holder: holder ?? {
        owner: {
          id: 'unknown',
          pid: 0,
          host: 'unknown',
          startedAt: now,
          updatedAt: now,
          expiresAt: now,
          released: true
        },
        active: false,
        expired: true,
        pidAlive: false
      }
    }
  }

  private claim(now: number): ExecutorAcquireResult {
    const owner: ExecutorOwner = {
      id: crypto.randomUUID(),
      pid: this.identity.pid ?? process.pid,
      host: this.identity.host ?? this.hostname(),
      ...(this.identity.kernelVersion ? { kernelVersion: this.identity.kernelVersion } : {}),
      ...(this.identity.identityId ? { identityId: this.identity.identityId } : {}),
      ...(this.identity.versionSlot ? { versionSlot: this.identity.versionSlot } : {}),
      startedAt: now,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
      released: false
    }
    // 先写完整内容，再原子地独占发布，避免另一进程把半写入的锁当成损坏。
    const pending = `${this.lockPath}.${owner.id}.pending`
    try {
      atomicWrite(pending, JSON.stringify({ formatVersion: EXECUTOR_LEASE_FORMAT_VERSION, owner }, null, 2))
      fs.linkSync(pending, this.lockPath)
    } catch (err) {
      const holder = this.inspect()
      return {
        ok: false,
        reason: `创建执行者租约失败：${err instanceof Error ? err.message : String(err)}`,
        holder: holder ?? {
          owner: {
            id: 'unknown',
            pid: 0,
            host: 'unknown',
            startedAt: now,
            updatedAt: now,
            expiresAt: now,
            released: true
          },
          active: false,
          expired: true,
          pidAlive: false
        }
      }
    } finally {
      try {
        fs.unlinkSync(pending)
      } catch {
        /* 临时文件不影响已发布租约 */
      }
    }
    this.owner = owner
    return { ok: true, owner }
  }

  /** 心跳：只在仍然持有租约时延长有效期。 */
  renew(): ExecutorAcquireResult {
    if (!this.owner) {
      return { ok: false, reason: '尚未持有执行者租约', holder: this.inspect()! }
    }
    const holder = this.inspect()
    if (!holder || holder.owner.id !== this.owner.id) {
      return {
        ok: false,
        reason: '执行者租约已被其它实例接管，本进程不能再写入身份状态',
        holder: holder ?? {
          owner: this.owner,
          active: false,
          expired: true,
          pidAlive: false
        }
      }
    }
    const now = this.clock()
    const next: ExecutorOwner = {
      ...holder.owner,
      updatedAt: now,
      expiresAt: now + this.ttlMs,
      released: false
    }
    delete next.stopReason
    atomicWrite(
      this.lockPath,
      JSON.stringify({ formatVersion: EXECUTOR_LEASE_FORMAT_VERSION, owner: next }, null, 2)
    )
    this.owner = next
    return { ok: true, owner: next }
  }

  /**
   * 释放租约并持久化停止原因。user / shutdown / update 是正常停止，
   * 监督者只在非用户停止时考虑自动恢复。
   */
  release(reason: ExecutorStopReason = 'shutdown'): boolean {
    if (!this.owner) return false
    const holder = this.inspect()
    if (!holder || holder.owner.id !== this.owner.id) {
      this.owner = undefined
      return false
    }
    const now = this.clock()
    const owner: ExecutorOwner = {
      ...holder.owner,
      updatedAt: now,
      expiresAt: now,
      released: true,
      stopReason: reason
    }
    atomicWrite(
      this.lockPath,
      JSON.stringify({ formatVersion: EXECUTOR_LEASE_FORMAT_VERSION, owner }, null, 2)
    )
    this.owner = undefined
    return true
  }
}

export interface KernelServiceStatus {
  formatVersion: number
  identityId: string
  kernelVersion: string
  hostType: string
  ownerId: string
  pid: number
  startedAt: number
  updatedAt: number
  /** 当前版本 / 上一稳定版本 / 候选状态与最近回退原因由监督者写入这里供界面显示。 */
  currentVersion?: string
  stableVersion?: string
  candidate?: { version?: string; status: string; note?: string }
  lastRollbackReason?: string
  degraded: string[]
  lastSelfCheck?: { verdict: string; detail?: string }
  runningTasks?: Array<{ id: string; title: string; status?: string }>
  userStopped?: boolean
  stopReason?: ExecutorStopReason
}

export interface KernelServiceOptions {
  root: string
  identityId: string
  kernelVersion: string
  hostType: string
  ttlMs?: number
  clock?: () => number
  pidAlive?: (pid: number) => boolean
  pid?: number
  host?: string
}

export interface KernelServiceStartResult {
  ok: boolean
  lease?: ExecutorLease
  owner?: ExecutorOwner
  reason?: string
  holder?: ExecutorHolder
}

/**
 * 长期内核服务的进程外壳：持有单执行者租约、写服务状态与心跳。
 * 窗口只是连接到它的客户端，拥有自己的生命周期。
 */
export class KernelService {
  readonly root: string
  readonly statusPath: string
  readonly lease: ExecutorLease
  private status?: KernelServiceStatus
  private started = false
  private owner?: ExecutorOwner

  constructor(private readonly options: KernelServiceOptions) {
    this.root = options.root
    this.statusPath = path.join(options.root, 'service-status.json')
    this.lease = new ExecutorLease(
      options.root,
      {
        pid: options.pid,
        kernelVersion: options.kernelVersion,
        identityId: options.identityId,
        host: options.host
      },
      {
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.pidAlive ? { pidAlive: options.pidAlive } : {})
      }
    )
  }

  get current(): KernelServiceStatus | undefined {
    return this.status
  }

  start(): KernelServiceStartResult {
    if (this.started) {
      return { ok: true, lease: this.lease, ...(this.owner ? { owner: this.owner } : {}) }
    }
    const acquired = this.lease.acquire()
    if (!acquired.ok) return { ok: false, reason: acquired.reason, holder: acquired.holder }
    this.owner = acquired.owner
    const now = this.options.clock?.() ?? Date.now()
    this.status = {
      formatVersion: SERVICE_STATUS_FORMAT_VERSION,
      identityId: this.options.identityId,
      kernelVersion: this.options.kernelVersion,
      hostType: this.options.hostType,
      ownerId: acquired.owner.id,
      pid: acquired.owner.pid,
      startedAt: now,
      updatedAt: now,
      degraded: []
    }
    this.started = true
    this.writeStatus()
    return { ok: true, lease: this.lease, owner: acquired.owner }
  }

  /** 心跳：续租并更新当前状态。租约丢失时返回 false，调用方应停止写入身份。 */
  heartbeat(
    patch: Partial<Pick<KernelServiceStatus, 'degraded' | 'lastSelfCheck' | 'candidate' | 'currentVersion' | 'stableVersion' | 'lastRollbackReason' | 'runningTasks'>> = {}
  ): boolean {
    if (!this.started || !this.status) return false
    const renewed = this.lease.renew()
    if (!renewed.ok) {
      this.status.userStopped = true
      return false
    }
    const now = this.options.clock?.() ?? Date.now()
    this.status = {
      ...this.status,
      ...patch,
      updatedAt: now,
      degraded: patch.degraded ?? this.status.degraded
    }
    this.writeStatus()
    return true
  }

  /** 用户主动停止 / 更新 / 退出：持久化停止原因，供监督者区分自动恢复。 */
  stop(reason: ExecutorStopReason = 'shutdown'): void {
    if (!this.started || !this.status) return
    if (!this.owner || this.lease.inspect()?.owner.id !== this.owner.id) {
      this.started = false
      this.owner = undefined
      return
    }
    const now = this.options.clock?.() ?? Date.now()
    this.status = {
      ...this.status,
      updatedAt: now,
      userStopped: reason === 'user',
      stopReason: reason
    }
    try {
      this.writeStatus()
    } finally {
      this.lease.release(reason)
      this.owner = undefined
      this.started = false
    }
  }

  private writeStatus(): void {
    if (!this.status) return
    atomicWrite(this.statusPath, JSON.stringify(this.status, null, 2))
  }

  /** 读取服务状态（窗口 / 界面重连时使用）。 */
  static readStatus(root: string): KernelServiceStatus | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, 'service-status.json'), 'utf8')) as KernelServiceStatus
      if (raw?.formatVersion !== SERVICE_STATUS_FORMAT_VERSION) return undefined
      return raw
    } catch {
      return undefined
    }
  }
}
