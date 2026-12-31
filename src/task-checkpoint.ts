import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { sensitiveHit } from './memory.js'
import type { SourceMessage } from './routerplusClient.js'
import type { SelfCapabilityActivityEvent } from './self/index.js'

interface InFlight {
  id: string
  name: string
  receipt: string
  readOnly: boolean
  fingerprint?: string
}

interface Checkpoint {
  formatVersion: 1
  taskId: string
  key: string
  round: number
  messages: SourceMessage[]
  activities: SelfCapabilityActivityEvent[]
  inFlight?: InFlight
  applied: string[]
}

const limit = 4 * 1024 * 1024
const filename = (home: string) => path.join(home, 'runtime', 'task-checkpoint.json')
const receiptFile = (home: string, receipt: string) => path.join(home, 'runtime', `effect-${receipt}.json`)

function write(file: string, value: unknown, exclusive = false) {
  const data = JSON.stringify(value)
  if (Buffer.byteLength(data) > limit) throw new Error('任务断点超出容量，保留上次断点')
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomUUID()
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (exclusive) fs.linkSync(tmp, file)
    else fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function read(home: string): Checkpoint | undefined {
  const file = filename(home)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.size > limit) throw new Error('任务断点不是有效文件')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as Checkpoint
  if (doc?.formatVersion !== 1 || typeof doc.taskId !== 'string' || typeof doc.key !== 'string' ||
      !Array.isArray(doc.applied) || !doc.applied.every(item => typeof item === 'string') ||
      !Number.isSafeInteger(doc.round) || doc.round < 0 || !Array.isArray(doc.activities) ||
      !Array.isArray(doc.messages) || !doc.messages.every(m => (m?.role === 'assistant' || m?.role === 'tool') &&
        typeof m.content === 'string') ||
      (doc.inFlight !== undefined && (!/^[a-f0-9-]{36}$/.test(doc.inFlight?.receipt) ||
        typeof doc.inFlight.readOnly !== 'boolean'))) throw new Error('任务断点格式错误，拒绝覆盖')
  return doc
}

export function checkpointStatus(home: string) {
  const doc = read(home)
  if (!doc) return null
  return { taskId: doc.taskId, round: doc.round, pending: doc.inFlight ?? null }
}

/** 只记录人工核对的结果。模型没有这个接口，核对时不调用工具。 */
export function resolveCheckpoint(home: string, receipt: string, outcome: 'applied' | 'not_applied') {
  if (fs.existsSync(path.join(home, '.running'))) throw new Error('任务仍持有运行锁，请等待停止或服务接管')
  const pending = read(home)?.inFlight
  if (!pending || pending.receipt !== receipt || pending.readOnly) throw new Error('待核对操作不匹配')
  if (outcome !== 'applied' && outcome !== 'not_applied') throw new Error('需要 applied 或 not_applied')
  write(receiptFile(home, receipt), { outcome }, true)
}

function safe(text: string) {
  return sensitiveHit(text) ? '（敏感内容已省略）' : text.slice(0, 8192)
}

// 仅恢复对话事实。旧参数不会被交给执行器，系统提示、权限和工具目录每次重新计算。
export class TaskCheckpoint {
  private readonly restored = new Set<string>()
  private constructor(private home: string, readonly state: Checkpoint) {}

  static open(home: string, identity: string[], completed?: string): TaskCheckpoint {
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    const previous = read(home)
    if (previous && previous.taskId !== completed) {
      if (previous.key !== key) throw new Error('当前任务或身份与未完成断点不符，请恢复原任务再继续')
      const checkpoint = new TaskCheckpoint(home, previous)
      checkpoint.reconcile()
      for (const key of previous.applied) checkpoint.restored.add(key)
      return checkpoint
    }
    const state: Checkpoint = { formatVersion: 1, taskId: randomUUID(), key, round: 0, messages: [], activities: [], applied: [] }
    write(filename(home), state)
    return new TaskCheckpoint(home, state)
  }

  private reconcile() {
    const { messages, inFlight } = this.state
    const assistant = [...messages].reverse().find(m => m.role === 'assistant')
    const remaining = assistant?.tool_calls?.slice(messages.length - messages.lastIndexOf(assistant) - 1) ?? []
    if (inFlight && remaining[0]?.id !== inFlight.id) throw new Error('断点调用顺序不一致')
    for (const call of remaining) {
      let content = '上次中断，未执行。请根据当前权限重新规划。'
      if (inFlight && inFlight.id === call.id) {
        if (inFlight.readOnly) content = '上次只读查询中断，结果未知，请重新查询。'
        else {
          const file = receiptFile(this.home, inFlight.receipt)
          if (!fs.existsSync(file)) throw new Error(`工具 ${inFlight.name} 结果待核对，暂停任务。核对编号 ${inFlight.receipt}`)
          const { outcome } = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (!['applied', 'not_applied'].includes(outcome)) throw new Error('核对结果格式错误')
          if (outcome === 'applied' && inFlight.fingerprint) this.state.applied.push(inFlight.fingerprint)
          content = outcome === 'applied' ? '经人工核对，操作已生效，禁止重复执行。' : '经人工核对，操作未生效。'
        }
      }
      messages.push({ role: 'tool', name: call.function.name, tool_call_id: call.id, content })
    }
    delete this.state.inFlight
    write(filename(this.home), this.state)
    if (inFlight) fs.rmSync(receiptFile(this.home, inFlight.receipt), { force: true })
  }

  begin(message: SourceMessage, round: number) {
    this.state.round = round
    this.state.messages.push({
      role: 'assistant', content: safe(String(message.content)),
      tool_calls: message.tool_calls?.map(call => ({
        id: call.id, type: 'function',
        function: { name: call.function.name, arguments: '{}' }
      }))
    })
  }

  before(id: string, name: string, args: Record<string, unknown>, readOnly: boolean): boolean {
    // 只保留参数指纹，防止恢复时换调用编号重复写入。对象键顺序不影响判断。
    const fingerprint = readOnly ? undefined : createHash('sha256').update(
      JSON.stringify([name, args], (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value)
    ).digest('hex')
    const repeated = fingerprint !== undefined && this.restored.has(fingerprint)
    this.state.inFlight = { id, name, readOnly: readOnly || repeated, receipt: randomUUID(), fingerprint }
    write(filename(this.home), this.state)
    return repeated
  }

  after(message: SourceMessage, activity: SelfCapabilityActivityEvent) {
    const fingerprint = this.state.inFlight?.fingerprint
    if (activity.ok && fingerprint && !this.state.applied.includes(fingerprint)) this.state.applied.push(fingerprint)
    this.state.messages.push({ ...message, content: safe(String(message.content)) })
    this.state.activities.push(activity)
    delete this.state.inFlight
    write(filename(this.home), this.state)
  }

  clear() {
    fs.rmSync(filename(this.home), { force: true })
  }
}
