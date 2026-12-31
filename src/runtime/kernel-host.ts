import path from 'node:path'
import { chooseKernelSlot, ensureKernelState, failKernelVersion, promoteKernelCandidate,
  readKernelStateStrict, setKernelObservation, type KernelSelection } from '../self/kernel-update.js'
import { readClientApiDescriptor } from './client-api.js'

export function standaloneKernelRoot(home: string) {
  return path.resolve(home, 'kernel')
}

/** 稳定监督进程每次启动子进程前重新选槽。只执行已验证的 CLI。 */
export function selectStandaloneKernel(home: string, bundled: string): KernelSelection {
  const root = standaloneKernelRoot(home)
  const current = readKernelStateStrict(root)
  if (!current.ok) throw new Error(current.reason)
  if (!current.state) ensureKernelState(root, bundled)
  for (;;) {
    const slot = chooseKernelSlot(root, bundled)
    if (slot.bundled || slot.manifest?.files.some(file => file.path === 'dist/cli.js')) return slot
    failKernelVersion(root, slot.id, '版本槽没有受清单保护的 dist/cli.js')
  }
}

/** 成功运行一个完整任务并通过观察期后才可转正。 */
export function observeStandaloneTrial(home: string, slotId: string, onFailure: (reason: string) => void, windowMs = 60_000) {
  const root = standaloneKernelRoot(home)
  const startedAt = Date.now()
  const state = readKernelStateStrict(root)
  if (!state.ok || state.state?.candidate !== slotId || state.state.slots[slotId]?.status !== 'trying') {
    throw new Error('当前候选与试运行版本不一致')
  }
  setKernelObservation(root, { slotId, startedAt, windowMs, pid: process.pid })
  let healthy = false
  let elapsed = false
  let finished = false
  function tryPromote() {
    if (!healthy || !elapsed || finished) return
    const current = readKernelStateStrict(root)
    if (!current.ok || current.state?.observation?.pid !== process.pid || current.state.candidate !== slotId) return
    finished = true
    const result = promoteKernelCandidate(root, slotId)
    if (!result.ok) throw new Error(result.reason)
  }
  function promote() {
    try { tryPromote() } catch (err) { onFailure(err instanceof Error ? err.message : String(err)) }
  }
  const timer = setTimeout(() => {
    elapsed = true
    promote()
  }, windowMs)
  timer.unref()
  return {
    tick(ok: boolean) { healthy = ok; promote() },
    close() { finished = true; clearTimeout(timer) }
  }
}

/** URL 完全由本机回环地址和端口组成，不向描述文件指定的其它地址发送令牌。 */
async function control(home: string, action: 'stop' | 'restart') {
  const api = readClientApiDescriptor(home)
  if (!api || !Number.isInteger(api.port) || api.port < 1 || api.port > 65535) throw new Error('没有可连接的本地服务')
  const response = await fetch(`http://127.0.0.1:${api.port}/v1/control`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action })
  })
  if (!response.ok || (await response.json() as { accepted?: string }).accepted !== action) {
    throw new Error(action === 'stop' ? '停止请求未被接受' : '请求重启失败，请确认服务由 supervise 启动')
  }
}

export function requestServiceRestart(home: string) {
  return control(home, 'restart')
}

export function requestServiceStop(home: string) {
  return control(home, 'stop')
}
