/**
 * 最小独立进程监督入口。
 *
 * 它运行在内核服务进程之外，负责启动、保活、识别崩溃，并在监督者自己
 * 被要求停止时把信号传给子进程。用户主动停止（停止原因 user / update）
 * 不会被自动重新拉起——这是用户决定，不是崩溃。
 *
 * 这不是桌面应用的版本槽监督者；内核 / 软件升级仍由外部更新器负责。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ExecutorLease } from '../self/service.js'

export interface StandaloneSupervisorOptions {
  home: string
  /** 启动服务进程的命令与参数（例如 [node, cli.js, 'service']）。 */
  command: string[]
  /** 受管 CLI 在每次启动前验签选槽，普通嵌入宿主保持原有更新停止语义。 */
  selectLaunch?: () => { command: string[]; env?: Record<string, string> }
  cwd?: string
  env?: Record<string, string>
  /** 子进程退出后的重启间隔；默认 3 秒。 */
  restartDelayMs?: number
  /** 连续失败重启上限；默认 5（达到后停下，避免无限重启风暴）。 */
  maxRestarts?: number
  /** 外部停止信号。 */
  signal?: AbortSignal
  /** 测试注入。 */
  spawnProcess?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess
  onEvent?: (event: { type: 'start' | 'exit' | 'restart' | 'stop' | 'give-up'; at: number; detail?: string }) => void
}

export interface StandaloneSupervisorResult {
  ok: boolean
  restarts: number
  reason: string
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

function appendEvent(home: string, event: Record<string, unknown>): void {
  try {
    const file = path.join(path.resolve(home), 'runtime', 'supervisor-events.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 })
  } catch {
    /* ignore */
  }
}

/**
 * 启动并守护最小运行时服务。返回时所有子进程已退出。
 */
export async function runStandaloneSupervisor(
  options: StandaloneSupervisorOptions
): Promise<StandaloneSupervisorResult> {
  if (!options.command[0]) return { ok: false, restarts: 0, reason: '没有要启动的命令' }
  const home = path.resolve(options.home)
  const leaseRoot = path.join(home, 'kernel-service')
  const restartDelayMs = options.restartDelayMs ?? 3000
  const maxRestarts = options.maxRestarts ?? 5
  const stop = new AbortController()
  const onStop = () => stop.abort()
  options.signal?.addEventListener('abort', onStop, { once: true })
  if (options.signal?.aborted) stop.abort()
  let restarts = 0
  let reason = 'normal'
  let consecutiveFailures = 0
  const emit = (type: 'start' | 'exit' | 'restart' | 'stop' | 'give-up', detail?: string) => {
    const event = { type, at: Date.now(), ...(detail ? { detail } : {}) }
    appendEvent(home, event)
    try {
      options.onEvent?.(event)
    } catch {
      /* ignore */
    }
  }
  try {
    while (!stop.signal.aborted) {
      const launch = options.selectLaunch?.()
      const [command, ...args] = launch?.command ?? options.command
      if (!command) throw new Error('没有要启动的命令')
      emit('start', command)
      const childOptions = {
        cwd: options.cwd ?? home,
        env: { ...process.env, ...options.env, ...launch?.env, ZHILIAO_HOME: home },
        stdio: 'inherit' as const
      }
      const child = options.spawnProcess
        ? options.spawnProcess(command, args, childOptions)
        : spawn(command, args, childOptions)
      const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        let settled = false
        const finish = (code: number | null, signal: string | null) => {
          if (settled) return
          settled = true
          stop.signal.removeEventListener('abort', terminate)
          resolve({ code, signal })
        }
        child.once('exit', (code, signal) => finish(code, signal))
        child.once('error', () => finish(null, null))
        const terminate = () => {
          try {
            child.kill('SIGTERM')
          } catch {
            /* ignore */
          }
        }
        if (stop.signal.aborted) terminate()
        else stop.signal.addEventListener('abort', terminate, { once: true })
      })
      emit('exit', `code=${exit.code ?? 'null'} signal=${exit.signal ?? 'null'}`)
      if (stop.signal.aborted) {
        reason = 'stopped-by-signal'
        break
      }
      // 用户明确停止后监督者不应再拉起服务。
      const stopped = ExecutorLease.stoppedReason(leaseRoot)
      if (stopped?.reason === 'update' && options.selectLaunch && stopped.owner.pid === child.pid) {
        emit('restart', '更新交接完成，重新选择已验证的版本')
        consecutiveFailures = 0
        continue
      }
      if (stopped && (stopped.reason === 'user' || stopped.reason === 'update') &&
          (child.pid === undefined || stopped.owner.pid === child.pid)) {
        reason = stopped.reason === 'user' ? 'user-stop' : 'update-stop'
        emit('stop', reason)
        break
      }
      restarts += 1
      consecutiveFailures = exit.code === 0 ? 0 : consecutiveFailures + 1
      if (restarts > maxRestarts || consecutiveFailures > maxRestarts) {
        reason = `重启次数达到上限（${maxRestarts}）`
        emit('give-up', reason)
        break
      }
      emit('restart', `第 ${restarts} 次，${restartDelayMs}ms 后`)
      await wait(restartDelayMs, stop.signal)
      if (stop.signal.aborted) reason = 'stopped-by-signal'
    }
  } finally {
    options.signal?.removeEventListener('abort', onStop)
  }
  return { ok: reason === 'normal' || reason === 'stopped-by-signal' || reason === 'user-stop' || reason === 'update-stop', restarts, reason }
}
