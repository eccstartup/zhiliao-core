import { ContextManager } from './context.js'
import { ToolRegistry } from './registry.js'
import type { RouterPlusStreamResult, SourceMessage, SourceToolDefinition } from './routerplusClient.js'

export type Model = (messages: SourceMessage[], tools: SourceToolDefinition[], signal: AbortSignal) => Promise<RouterPlusStreamResult>

export class AgentSession extends ContextManager {
  constructor(goal: string, readonly registry = new ToolRegistry()) {
    super({ pinned: [goal] })
  }

  async request(model: Model, signal: AbortSignal, tools: SourceToolDefinition[] = this.registry.list()) {
    signal.throwIfAborted()
    const response = await model(this.messages, tools, signal)
    signal.throwIfAborted()
    return response
  }

  recordAssistant(text: string, calls: RouterPlusStreamResult['toolCalls'] = []) {
    const message: SourceMessage = { role: 'assistant', content: text }
    if (calls.length) {
      message.tool_calls = calls.map(({ id, name, args }) => ({
        id, type: 'function', function: { name, arguments: JSON.stringify(args) }
      }))
    }
    this.messages.push(message)
  }
}
