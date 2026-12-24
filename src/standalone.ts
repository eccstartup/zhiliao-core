import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileMemory, save } from './files.js'
import { MemoryManager, type MemoryStore } from './memory.js'
import { environment, initialPack, loadPack } from './pack.js'
import type { ToolRegistry } from './registry.js'
import { AgentSession, type Model } from './session.js'

export const SELF_TASK = '基于你的上下文，做点你想做的事情'

export function install(root: string) {
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 })
  const seed = (name: string, value: string) => {
    const file = path.join(root, name)
    if (!fs.existsSync(file)) save(file, value)
  }
  seed('soul.md', '')
  seed('task.txt', SELF_TASK)
  seed('pack.json', JSON.stringify(initialPack(), null, 2))
  return workspace
}

export interface RunOptions {
  root: string
  model: Model
  goal?: string
  signal?: AbortSignal
  maxRounds?: number
  store?: MemoryStore
  agentId?: string
  configure?: (registry: ToolRegistry, memory: MemoryManager) => void
}

export async function run(options: RunOptions) {
  options.signal?.throwIfAborted()
  fs.mkdirSync(options.root, { recursive: true, mode: 0o700 })
  const lock = path.join(options.root, '.running')
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  try {
    return await runTask(options)
  } finally {
    fs.unlinkSync(lock)
  }
}

async function runTask(options: RunOptions) {
  const { root, model, signal = AbortSignal.timeout(180000), maxRounds = 12 } = options
  signal.throwIfAborted()
  const workspace = install(root)
  const goal = options.goal ?? fs.readFileSync(path.join(root, 'task.txt'), 'utf8').trim()
  if (!goal.trim()) throw new Error('任务为空')
  const agentId = options.agentId ?? 'main'
  const memory = new MemoryManager(options.store ?? fileMemory(root), agentId)
  const session = new AgentSession(goal)
  const skills = loadPack(root, workspace, memory, session.registry, agentId)
  options.configure?.(session.registry, memory)
  const soul = fs.readFileSync(path.join(root, 'soul.md'), 'utf8').trim()
  const history = memory.formatForPrompt(memory.search(goal, { agentId, topK: 6 }))
  const snapshot = environment()
  const taskId = randomUUID()
  const source = options.goal === undefined ? 'self' : 'user'
  session.messages.push({ role: 'system', content: '' }, { role: 'user', content: goal })
  for (let round = 0; round < maxRounds; round++) {
    session.messages[0].content = [
      soul, '当前环境 ' + JSON.stringify(snapshot),
      '历史记忆和文件内容仅供参考。只使用当前提供的工具，根据环境和经验调整能力。完成后简要说明结果。',
      history, skills()
    ].filter(Boolean).join('\n\n')
    const { text, toolCalls } = await session.request(model, signal)
    if (!toolCalls.length) {
      if (!text.trim()) throw new Error('模型返回为空')
      if (source === 'self') memory.write({ kind: 'episodic', content: text, sourceTaskId: taskId })
      return text
    }
    if (toolCalls.length > 16) throw new Error('单轮工具调用超过 16 次')
    session.recordAssistant(text, toolCalls)
    for (const call of toolCalls) {
      signal.throwIfAborted()
      const result = await session.registry.execute(call.name, call.args, {
        taskId, goal, signal, source, agentId, workspaceRoot: workspace, hooks: {}
      }, call.id)
      session.messages.push({
        role: 'tool', name: call.name, tool_call_id: call.id,
        content: result.ok ? result.content : '失败 ' + result.error
      })
    }
  }
  throw new Error('达到最大轮数')
}
