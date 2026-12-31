/**
 * 默认最小运行时的长期服务形态。
 *
 * 它把内核、持久化存储、调度、感知适配、受控命令环境（代码能力包 /
 * 工作区）与可执行扩展运行时组合成一个不依赖 Electron 的常驻进程：
 * - 通过 KernelService 持有单执行者租约并写服务状态；
 * - 按间隔运行一次最小任务（内核 run() + 扩展工具注册）；
 * - 维护事件日志与扩展健康，供窗口 / 客户端重连读取；
 * - 可选地在自我演化记录出现第 4 层目标时编排扩展获取闭环。
 *
 * 任何窗口都只是客户端；关闭窗口不会结束本服务。
 */
import { StandaloneClientApi } from './client-api.js'

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { run as runStandaloneTask, type RunOptions } from '../standalone.js'
import { sensitiveHit } from '../memory.js'
import { registerCodeCapability } from '../code/tools.js'
import { createNodeCodeWorkspaceHost } from '../code/node-host.js'
import type { CodeWorkspaceHost } from '../code/types.js'
import type { Model } from '../session.js'
import { KernelService } from '../self/service.js'
import { SelfStateStore, type SelfStateDocument } from '../self/continuity.js'
import {
  EvolutionManager,
  defaultReflectionBudget,
  evaluateReflectionFromState,
  runReflection,
  type ReflectionBudget,
  type ReflectionOutcome,
  type ReflectionTrigger
} from '../self/reflection.js'
import { buildExtensionAcquisitionPlan, type CapabilityGap } from '../self/extension-growth.js'
import {
  ExtensionRuntime,
  defaultExtensionPolicy,
  type ExtensionPermissionPolicy,
  type ExtensionSummary
} from './extension-runtime.js'
import { reconcileExtensionGrowthApproval, runExtensionGrowth, type ExtensionAuthor } from './growth.js'
import { createModelReflector } from './reflection.js'

export const STANDALONE_RUNTIME_STATUS_FORMAT_VERSION = 1

export interface StandaloneReflectionOptions {
  enabled: boolean
  /**
   * 一次有边界的模型反思；省略时由服务用给定的模型连接创建默认反射器。
   * 返回值 / 抛错都只记录给主机，不打断服务。
   */
  reflect?: (input: {
    trigger: ReflectionTrigger
    state: SelfStateDocument
    budget: ReflectionBudget
  }) => Promise<ReflectionOutcome>
  /** 两次自动反思尝试的最小间隔；默认 30 分钟。 */
  minIntervalMs?: number
  /** 每日模型调用上限（本地日期重置）；默认 12。 */
  maxPerDay?: number
  /** 宿主从任务目标 / 承诺里识别出的能力缺口。 */
  gaps?: () => CapabilityGap[] | Promise<CapabilityGap[]>
}

export interface StandaloneReflectionState {
  formatVersion: 1
  day: string
  callsToday: number
  lastAttemptAt?: number
  lastOutcome?: string
  lastSummary?: string
  lastError?: string
}

export interface StandaloneRuntimeStatus {
  formatVersion: number
  host: 'standalone-runtime'
  home: string
  pid: number
  ownerId?: string
  startedAt: number
  updatedAt: number
  ticks: number
  lastTickAt?: number
  lastTickOk?: boolean
  lastError?: string
  idle: boolean
  degraded: string[]
  extensions: ExtensionSummary[]
  lastGrowth?: {
    at: number
    planId: string
    status: string
    extensionId?: string
    reason?: string
  }
  stopReason?: string
}

export interface StandaloneGrowthOptions {
  enabled: boolean
  author: ExtensionAuthor
  /** 只在宿主 / 用户明确同意时自动授权新增权限；默认 false。 */
  approveNewPermissions?: boolean
  /** 单次获取的最大尝试数覆盖；默认用获取计划里的值。 */
  maxAttempts?: number
}

export interface StandaloneCodeExecutionOptions {
  /** 是否向最小任务提供内核代码能力包（工作区读写 / 补丁 / 验证，受控命令）。默认 true。 */
  enabled?: boolean
  /** 宿主允许的代码命令前缀；默认禁用命令，授权解释器等同于授权任意本机代码。 */
  allowedCommands?: string[]
  /** 联网策略声明，实际隔离由宿主提供。 */
  networkAllowed?: boolean
}

export interface StandaloneRuntimeOptions {
  /** ZHILIAO_HOME。 */
  home: string
  model: Model
  /** 任务目标；省略时用 task.txt（与内核独立运行一致）。 */
  goal?: string
  /** 单次任务最大轮数。 */
  maxRounds?: number
  /** 两次任务的间隔；默认 60 秒。 */
  intervalMs?: number
  /** 扩展运行时策略；默认 defaultExtensionPolicy(home/workspace)。 */
  extensionPolicy?: ExtensionPermissionPolicy
  offlineSandbox?: boolean
  /** 单次任务超时；默认 180 秒。 */
  runTimeoutMs?: number
  /** 续租间隔；默认 10 秒。 */
  heartbeatMs?: number
  kernelVersion?: string
  managedRestart?: boolean
  onTickComplete?: (healthy: boolean) => void
  /** 测试 / 客户端回调；事件也会写入 runtime/events.jsonl。 */
  onEvent?: (event: StandaloneRuntimeEvent) => void
  /** 已形成的第 4 层演化记录可由默认运行时自动获取扩展。 */
  growth?: StandaloneGrowthOptions
  /** 空闲时的自动反思（形成意图与演化目标）。 */
  reflection?: StandaloneReflectionOptions
  /** 受控代码执行（基础工作区）；默认开启文件操作，命令执行另行授权。 */
  codeExecution?: StandaloneCodeExecutionOptions
  /** 认证本地客户端 API；默认关闭，zhiliao-core service 显式开启。 */
  clientApi?: { enabled?: boolean; port?: number }
  /** 宿主配置的事件源（文件 / 目录监听）；只唤醒正常 tick，不绕过同一权限 / 预算 / 单执行者约束。 */
  eventSources?: { watchPaths?: string[]; debounceMs?: number }
  /** 测试友好：只跑这么多个 tick 后返回（仍会释放租约）。 */
  maxTicks?: number
  /** 已由外部持有的中止信号。 */
  signal?: AbortSignal
}

export interface StandaloneRuntimeEvent {
  type: 'start' | 'tick' | 'idle' | 'error' | 'growth' | 'reflection' | 'stop' | 'extension' | 'trigger'
  at: number
  detail?: string
  data?: Record<string, unknown>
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

function appendEvent(file: string, event: StandaloneRuntimeEvent): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 })
  } catch {
    /* 事件日志失败不影响服务 */
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(finish, Math.max(0, ms))
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

/**
 * 默认最小运行时服务。一个实例对应一个 ZHILIAO_HOME；同目录第二个实例
 * 只能作为客户端读取服务状态，不能取得执行者租约。
 */
export class StandaloneRuntime {
  readonly home: string
  readonly workspace: string
  readonly extensions: ExtensionRuntime
  private readonly options: StandaloneRuntimeOptions
  private readonly codeHost?: CodeWorkspaceHost
  private readonly kernel: KernelService
  private readonly controller = new AbortController()
  private readonly eventsFile: string
  private readonly statusFile: string
  private readonly reflectionFile: string
  private status: StandaloneRuntimeStatus
  private heartbeatTimer?: NodeJS.Timeout
  private stopReason: 'user' | 'update' | 'shutdown' | 'error' = 'shutdown'
  private stopped = false
  private readonly startupFailures: string[] = []

  constructor(options: StandaloneRuntimeOptions) {
    this.options = options
    this.home = path.resolve(options.home)
    this.workspace = path.join(this.home, 'workspace')
    fs.mkdirSync(this.workspace, { recursive: true, mode: 0o700 })
    if (options.codeExecution?.enabled !== false) {
      // 默认最小运行时的受控代码环境：只允许在它自己的工作区读写，
      // 命令默认禁用，宿主开放命令后需自行隔离进程。
      this.codeHost = createNodeCodeWorkspaceHost({
        root: this.workspace,
        trusted: true,
        permission: 'granted',
        allowedCommands: options.codeExecution?.allowedCommands ?? [],
        networkAllowed: options.codeExecution?.networkAllowed === true
      })
    }
    this.extensions = new ExtensionRuntime({
      root: path.join(this.home, 'extensions'),
      offlineSandbox: options.offlineSandbox,
      workspaceRoot: this.workspace,
      ...(options.extensionPolicy ? { policy: options.extensionPolicy } : { policy: defaultExtensionPolicy(this.workspace) })
    })
    this.kernel = new KernelService({
      root: path.join(this.home, 'kernel-service'),
      identityId: 'main',
      kernelVersion: options.kernelVersion ?? '0.1.0',
      hostType: 'standalone-runtime'
    })
    this.eventsFile = path.join(this.home, 'runtime', 'events.jsonl')
    this.statusFile = path.join(this.home, 'runtime', 'status.json')
    this.reflectionFile = path.join(this.home, 'runtime', 'reflection.json')
    const now = Date.now()
    this.status = {
      formatVersion: STANDALONE_RUNTIME_STATUS_FORMAT_VERSION,
      host: 'standalone-runtime',
      home: this.home,
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      ticks: 0,
      idle: true,
      degraded: [],
      extensions: []
    }
  }

  /** 读取服务状态文件（窗口 / 客户端重连）。 */
  static readStatus(home: string): StandaloneRuntimeStatus | undefined {
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(path.resolve(home), 'runtime', 'status.json'), 'utf8')
      ) as StandaloneRuntimeStatus
      if (raw?.formatVersion !== STANDALONE_RUNTIME_STATUS_FORMAT_VERSION) return undefined
      return raw
    } catch {
      return undefined
    }
  }

  currentStatus(): StandaloneRuntimeStatus {
    return structuredClone(this.status)
  }

  private emit(event: StandaloneRuntimeEvent): void {
    appendEvent(this.eventsFile, event)
    try {
      this.options.onEvent?.(event)
    } catch {
      /* 观察者失败不影响服务 */
    }
  }

  private writeStatus(): void {
    if (this.kernel.current && this.kernel.lease.inspect()?.owner.id !== this.kernel.current.ownerId) return
    this.status.updatedAt = Date.now()
    this.status.extensions = this.extensions.list()
    this.status.degraded = this.status.extensions
      .filter((item) => item.status === 'failed' || item.health === 'error')
      .map((item) => `${item.id}：${item.healthReason ?? '扩展不可用'}`)
    this.status.degraded.push(...this.startupFailures)
    try {
      atomicWrite(this.statusFile, JSON.stringify(this.status, null, 2))
    } catch {
      /* 状态文件写入失败不结束服务 */
    }
  }

  /** 只运行一次最小任务（供 CLI 与测试）。 */
  async tick(): Promise<{ ok: boolean; result?: string; error?: string }> {
    this.controller.signal.throwIfAborted()
    const startedAt = Date.now()
    this.status.idle = false
    this.status.ticks += 1
    this.status.lastTickAt = startedAt
    let detach: (() => void) | undefined
    try {
      const signal = this.options.signal
        ? AbortSignal.any([
            this.controller.signal,
            this.options.signal,
            AbortSignal.timeout(this.options.runTimeoutMs ?? 180_000)
          ])
        : AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.options.runTimeoutMs ?? 180_000)])
      const runOptions: RunOptions = {
        root: this.home,
        checkpoint: true,
        model: this.options.model,
        signal,
        ...(this.options.goal !== undefined ? { goal: this.options.goal } : {}),
        ...(this.options.maxRounds !== undefined ? { maxRounds: this.options.maxRounds } : {}),
        configure: (registry, memory) => {
          // 每次任务把当前真正启用的扩展工具接回能力表；extensions 自己持有进程。
          const attachment = this.extensions.attach(registry)
          detach = attachment.detach
          if (this.codeHost) registerCodeCapability(registry, {
            host: this.codeHost,
            authorized: true,
            verification: Boolean(this.options.codeExecution?.allowedCommands?.length)
          })
          void memory
        }
      }
      const result = await runStandaloneTask(runOptions)
      this.status.lastTickOk = true
      delete this.status.lastError
      this.emit({ type: 'tick', at: startedAt, detail: sensitiveHit(result) ? '（已省略敏感内容）' : result.slice(0, 300) })
      const renewed = this.kernel.heartbeat({
        degraded: this.status.degraded,
        lastSelfCheck: { verdict: this.status.degraded.length ? 'degraded' : 'healthy', detail: `tick ${this.status.ticks}` }
      })
      if (this.kernel.current && !renewed) this.controller.abort()
      if (!this.controller.signal.aborted) await this.reflectOnce()
      if (!this.controller.signal.aborted) await this.processPendingEvolutions()
      this.writeStatus()
      return { ok: true, result }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.status.lastTickOk = false
      this.status.lastError = message.slice(0, 500)
      this.emit({ type: 'error', at: startedAt, detail: message.slice(0, 500) })
      this.kernel.heartbeat({
        degraded: [...new Set([...this.status.degraded, `tick：${message.slice(0, 120)}`])],
        lastSelfCheck: { verdict: 'degraded', detail: message.slice(0, 200) }
      })
      this.writeStatus()
      return { ok: false, error: message }
    } finally {
      // 任务失败（模型 / 工具异常）也要释放本次任务的扩展工具挂载。
      detach?.()
    }
  }

  private readReflectionState(now: number): StandaloneReflectionState {
    const day = new Date(now).toDateString()
    try {
      const raw = JSON.parse(fs.readFileSync(this.reflectionFile, 'utf8')) as Partial<StandaloneReflectionState>
      if (raw?.formatVersion !== 1) return { formatVersion: 1, day, callsToday: 0 }
      return {
        formatVersion: 1,
        day,
        callsToday: raw.day === day ? Math.max(0, Math.floor(raw.callsToday ?? 0)) : 0,
        ...(typeof raw.lastAttemptAt === 'number' ? { lastAttemptAt: raw.lastAttemptAt } : {}),
        ...(raw.lastOutcome ? { lastOutcome: raw.lastOutcome } : {}),
        ...(raw.lastSummary ? { lastSummary: raw.lastSummary } : {}),
        ...(raw.lastError ? { lastError: raw.lastError } : {})
      }
    } catch {
      return { formatVersion: 1, day, callsToday: 0 }
    }
  }

  private writeReflectionState(state: StandaloneReflectionState): void {
    try {
      atomicWrite(this.reflectionFile, JSON.stringify(state, null, 2))
    } catch {
      /* 反思状态写入失败不影响服务 */
    }
  }

  /**
   * 空闲时的一次有边界反思：触发条件与结果语义由内核决定，
   * 宿主只提供模型与每日预算。反思形成的新意图 / 演化目标写入连续自我，
   * 随后的 processPendingEvolutions 会把第 4 层目标交给扩展获取闭环。
   */
  async reflectOnce(): Promise<void> {
    const reflection = this.options.reflection
    if (!reflection?.enabled) return
    const store = new SelfStateStore(path.join(this.home, 'self'))
    if (!store.exists()) return
    const read = store.read()
    if (!read.ok) return
    const state = read.state
    const now = Date.now()
    const persisted = this.readReflectionState(now)
    const minInterval = reflection.minIntervalMs ?? 30 * 60_000
    if (persisted.lastAttemptAt !== undefined && now - persisted.lastAttemptAt < minInterval) return
    const maxPerDay = Math.max(1, Math.floor(reflection.maxPerDay ?? 12))
    if (persisted.callsToday >= maxPerDay) return
    const lastModel = state.selfModelHistory.at(-1)?.model
    let gaps: CapabilityGap[] = []
    try {
      gaps = reflection.gaps ? await reflection.gaps() : []
    } catch (err) {
      this.emit({ type: 'reflection', at: now, detail: `读取能力缺口失败：${err instanceof Error ? err.message : String(err)}` })
    }
    const triggers = evaluateReflectionFromState(state, {
      model: lastModel,
      capabilityGaps: gaps.map((gap) => ({
        ...(gap.commitmentId ? { commitmentId: gap.commitmentId } : {}),
        capability: gap.capability,
        ...(gap.reason ? { reason: gap.reason } : {})
      })),
      // 首次运行不凭“空闲”立刻反思；触发来自真实的未知 / 失败 / 停滞。
      idleSinceLastReflectionMs:
        persisted.lastAttemptAt !== undefined ? now - persisted.lastAttemptAt : 0,
      idleThresholdMs: minInterval,
      now
    })
    const due = triggers.filter((trigger) => trigger.requiresModel)
    if (!due.length) return
    const severity: Record<ReflectionTrigger['severity'], number> = { high: 3, medium: 2, low: 1 }
    const priority = (trigger: ReflectionTrigger): number => {
      const order: Record<string, number> = {
        'repeated-failure': 10,
        'capability-gap': 9,
        'stalled-commitment': 8,
        'unknown-or-uncertain': 7,
        idle: 6,
        'environment-change': 5,
        'important-action': 4,
        'before-update': 3,
        'after-update': 2,
        'first-contact': 1
      }
      return order[trigger.kind] ?? 0
    }
    const trigger = [...due].sort(
      (a, b) => severity[b.severity] - severity[a.severity] || priority(b) - priority(a)
    )[0]!
    const reflect = reflection.reflect ?? createModelReflector({ model: this.options.model, signal: this.controller.signal })
    const budget: ReflectionBudget = defaultReflectionBudget({
      modelCallsRemaining: maxPerDay - persisted.callsToday,
      maxPerHour: Math.max(1, maxPerDay),
      ...(persisted.lastAttemptAt !== undefined ? { lastReflectionAt: persisted.lastAttemptAt } : {})
    })
    persisted.lastAttemptAt = now
    // 调用前预留额度，防止模型异常或进程中断后重复消费。
    persisted.callsToday += 1
    this.writeReflectionState(persisted)
    try {
      const result = await runReflection({
        trigger,
        reflect,
        state,
        budget,
        now
      })
      if (!result.ran) persisted.callsToday -= 1
      persisted.lastOutcome = result.outcome?.kind ?? 'no-change'
      if (result.ran && result.outcome) {
        const manager = new EvolutionManager({ store })
        manager.recordReflection(result)
        persisted.lastSummary =
          result.evolution
            ? `演化：${result.evolution.title}（第 ${result.evolution.rung} 层）`
            : result.intent
              ? `意图：${result.intent.title}`
              : result.outcome.kind
        delete persisted.lastError
        this.emit({
          type: 'reflection',
          at: now,
          detail: persisted.lastSummary,
          data: {
            trigger: trigger.kind,
            outcome: result.outcome.kind,
            ...(result.evolution ? { evolutionId: result.evolution.id, rung: result.evolution.rung } : {}),
            ...(result.intent ? { intentId: result.intent.id } : {})
          }
        })
      } else {
        persisted.lastSummary = result.reason ?? '本次未运行'
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      persisted.lastError = message.slice(0, 300)
      this.emit({ type: 'reflection', at: now, detail: `反思失败：${message.slice(0, 300)}` })
    } finally {
      this.writeReflectionState(persisted)
    }
  }

  /**
   * 处理连续自我里已经形成的第 4 层演化目标：生成获取计划并跑扩展获取闭环。
   * 不是每次 tick 都会触发；没有可用作者 / 未启用时直接跳过。
   */
  async processPendingEvolutions(): Promise<void> {
    const growth = this.options.growth
    if (!growth?.enabled) return
    const store = new SelfStateStore(path.join(this.home, 'self'))
    if (!store.exists()) return
    const read = store.read()
    if (!read.ok) return
    const maxAttempts = Number.isInteger(growth.maxAttempts)
      ? Math.max(1, Math.min(5, growth.maxAttempts!)) : 2
    const manager = new EvolutionManager({ store, maxAttempts })
    for (const evolution of read.state.evolutions) {
      this.controller.signal.throwIfAborted()
      if (evolution.rung !== 4) continue
      if (evolution.pendingApproval?.extensionId) {
        const reconciled = reconcileExtensionGrowthApproval({
          runtime: this.extensions,
          manager,
          evolution
        })
        if (reconciled.ok) {
          this.status.lastGrowth = {
            at: Date.now(),
            planId: evolution.id,
            status: 'activated',
            ...(reconciled.extensionId ? { extensionId: reconciled.extensionId } : {})
          }
          this.emit({
            type: 'growth',
            at: Date.now(),
            detail: `${evolution.title} → 已由用户授权并启用 ${reconciled.extensionId ?? '扩展'}`,
            data: { evolutionId: evolution.id, status: 'activated' }
          })
        }
        continue
      }
      if (
        evolution.status !== 'proposed' &&
        evolution.status !== 'accepted' &&
        evolution.status !== 'executing'
      ) {
        continue
      }
      // 已经开始的尝试也占用预算，崩溃后不能无限重试。
      const remaining = maxAttempts - evolution.attempts
      if (remaining <= 0) {
        manager.completeEvolution(evolution.id, { ok: false, failureReason: '演化尝试次数已用尽' })
        continue
      }
      const planResult = buildExtensionAcquisitionPlan({ evolution, maxAttempts: remaining })
      if (!planResult.ok) continue
      const plan = planResult.plan
      const result = await runExtensionGrowth({
        plan,
        signal: this.controller.signal,
        runtime: this.extensions,
        author: growth.author,
        evolution: { manager, id: evolution.id },
        approveNewPermissions: growth.approveNewPermissions === true,
        refresh: () => {
          // 下一次 tick 的感知会读到新的扩展工具；这里先把状态落盘。
          this.writeStatus()
        }
      })
      this.status.lastGrowth = {
        at: Date.now(),
        planId: plan.id,
        status: result.ok ? 'activated' : result.status,
        ...(result.ok ? { extensionId: result.extensionId } : {}),
        ...(!result.ok ? { reason: result.status === 'needs-approval' ? result.reason : result.errors.join('；').slice(0, 300) } : {})
      }
      this.emit({
        type: 'growth',
        at: Date.now(),
        detail: `${plan.title} → ${result.ok ? `已启用 ${result.extensionId}@${result.version}` : result.status}`,
        data: {
          planId: plan.id,
          evolutionId: evolution.id,
          status: result.ok ? 'activated' : result.status
        }
      })
    }
  }

  /** 崩溃遗留的 .running 锁：只有持有租约的进程才会清理已退出进程的锁。 */
  private clearStaleRunLock(): void {
    const lock = path.join(this.home, '.running')
    try {
      const pid = Number(fs.readFileSync(lock, 'utf8').trim())
      if (!Number.isInteger(pid) || pid <= 0) return
      try {
        process.kill(pid, 0)
        return
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return
      }
      fs.unlinkSync(lock)
      this.emit({ type: 'start', at: Date.now(), detail: `清理已退出进程的运行锁（pid ${pid}）` })
    } catch {
      /* 没有锁或无法读取：交给 run() 自己判定 */
    }
  }

  private startHeartbeat(): void {
    const interval = this.options.heartbeatMs ?? 10_000
    this.heartbeatTimer = setInterval(() => {
      const ok = this.kernel.heartbeat({
        degraded: this.status.degraded,
        lastSelfCheck: {
          verdict: this.status.lastTickOk === false || this.status.degraded.length ? 'degraded' : 'healthy',
          detail: this.status.lastTickOk === false ? this.status.lastError : undefined
        }
      })
      if (!ok) this.controller.abort()
    }, interval)
    this.heartbeatTimer.unref?.()
  }

  /** 请求停止；用户主动停止会持久化原因，监督者不会因此自动拉起。 */
  stop(reason: 'user' | 'update' | 'shutdown' | 'error' = 'user'): void {
    this.stopReason = reason
    this.controller.abort()
  }

  /**
   * 启动服务并运行到停止。租约被别的进程持有时返回 ok:false，
   * 本进程只能作为客户端读取状态。
   */
  async start(): Promise<{ ok: boolean; reason?: string }> {
    if (this.stopped || this.kernel.current) return { ok: false, reason: '本服务实例已启动过' }
    const started = this.kernel.start()
    if (!started.ok) return { ok: false, reason: started.reason }
    this.clearStaleRunLock()
    this.emit({ type: 'start', at: Date.now(), detail: `pid ${process.pid}` })
    this.kernel.heartbeat({ lastSelfCheck: { verdict: 'starting', detail: '扩展运行时初始化' } })
    // 只有取得单执行者租约后才公布客户端 API 端点；失败不覆盖已有服务端点。
    let clientApi: StandaloneClientApi | undefined
    if (this.options.clientApi?.enabled === true) {
      clientApi = new StandaloneClientApi({
        home: this.home,
        status: () => ({
          runtime: this.currentStatus(),
          kernelService: KernelService.readStatus(path.join(this.home, 'kernel-service')) ?? null
        }),
        stop: (reason) => this.stop(reason),
        ...(this.options.managedRestart ? { restart: () => this.stop('update') } : {}),
        ...(typeof this.options.clientApi.port === 'number' ? { port: this.options.clientApi.port } : {})
      })
      const apiStarted = await clientApi.start()
      if (apiStarted.ok) {
        this.emit({
          type: 'extension',
          at: Date.now(),
          detail: `本地客户端 API 已启动：${apiStarted.url ?? ''}`
        })
      } else {
        this.emit({ type: 'error', at: Date.now(), detail: apiStarted.reason ?? '本地客户端 API 启动失败' })
        this.startupFailures.push(apiStarted.reason ?? '客户端 API 启动失败')
        this.status.lastError = apiStarted.reason
      }
    }
    try {
      await this.extensions.initialize()
      this.status.extensions = this.extensions.list()
      this.writeStatus()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.emit({ type: 'error', at: Date.now(), detail: `扩展运行时初始化失败：${message}` })
      this.startupFailures.push(`扩展运行时初始化失败：${message}`)
      this.status.lastError = message
    }
    this.startHeartbeat()
    const externalAbort = this.options.signal
    let externalListener: (() => void) | undefined
    if (externalAbort) {
      externalListener = () => this.controller.abort()
      if (externalAbort.aborted) this.controller.abort()
      else externalAbort.addEventListener('abort', externalListener, { once: true })
    }
    const interval = this.options.intervalMs ?? 60_000
    let ticks = 0
    // 宿主配置的事件源只提前结束等待、唤醒下一次正常 tick；权限、预算、单执行者
    // 与副作用确认仍由 tick 内部同一路径执行。
    let wake = new AbortController()
    const watchers: fs.FSWatcher[] = []
    let wakeTimer: NodeJS.Timeout | undefined
    const debounceMs = Math.max(50, this.options.eventSources?.debounceMs ?? 400)
    for (const watchPath of this.options.eventSources?.watchPaths ?? []) {
      try {
        const target = path.resolve(watchPath)
        const isDir = fs.statSync(target).isDirectory()
        const watcher = fs.watch(target, { recursive: isDir }, (_event, filename) => {
          if (this.controller.signal.aborted) return
          if (wakeTimer) clearTimeout(wakeTimer)
          wakeTimer = setTimeout(() => {
            wakeTimer = undefined
            if (this.controller.signal.aborted) return
            this.emit({
              type: 'trigger',
              at: Date.now(),
              detail: `事件源 ${target}${filename ? ` / ${String(filename)}` : ''} 发生变化`
            })
            wake.abort()
          }, debounceMs)
          wakeTimer.unref?.()
        })
        watcher.on('error', (err) => {
          this.emit({ type: 'error', at: Date.now(), detail: `事件源监听失败 ${target}：${err.message}` })
        })
        watchers.push(watcher)
      } catch (err) {
        this.emit({
          type: 'error',
          at: Date.now(),
          detail: `无法监听事件源 ${watchPath}：${err instanceof Error ? err.message : String(err)}`
        })
      }
    }
    try {
      while (!this.controller.signal.aborted) {
        const result = await this.tick()
        if (!this.controller.signal.aborted) this.options.onTickComplete?.(result.ok && !this.status.degraded.length)
        ticks += 1
        if (this.options.maxTicks !== undefined && ticks >= this.options.maxTicks) break
        this.status.idle = true
        this.writeStatus()
        this.emit({ type: 'idle', at: Date.now(), detail: `下一次任务在 ${interval}ms 后` })
        const waitSignal = AbortSignal.any([this.controller.signal, wake.signal])
        await wait(interval, waitSignal)
        if (wake.signal.aborted) wake = new AbortController()
      }
    } finally {
      if (externalAbort && externalListener) externalAbort.removeEventListener('abort', externalListener)
      if (wakeTimer) clearTimeout(wakeTimer)
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          /* ignore */
        }
      }
      await clientApi?.close().catch(() => undefined)
      await this.close(this.stopReason)
    }
    return { ok: true }
  }

  /** 关闭：停止心跳、停止扩展进程、释放租约并写停止原因。 */
  async close(reason: 'user' | 'update' | 'shutdown' | 'error' = 'shutdown'): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.stopReason = reason
    this.status.stopReason = reason
    this.emit({ type: 'stop', at: Date.now(), detail: reason })
    try {
      await this.extensions.close()
    } catch {
      /* ignore */
    }
    this.writeStatus()
    this.kernel.stop(reason)
    this.emit({ type: 'extension', at: Date.now(), detail: '已停止所有扩展进程' })
  }
}

/** 便捷函数：启动一个最小运行时服务，停止时 resolve。 */
export async function runStandaloneService(
  options: StandaloneRuntimeOptions
): Promise<{ ok: boolean; reason?: string }> {
  const runtime = new StandaloneRuntime(options)
  return runtime.start()
}
