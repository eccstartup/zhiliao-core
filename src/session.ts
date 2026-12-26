import { ContextManager } from './context.js'
import { ToolRegistry } from './registry.js'
import type { TaskCapabilityPlan } from './capability/types.js'
import type { RouterPlusStreamResult, SourceMessage, SourceToolDefinition } from './routerplusClient.js'

export type Model = (messages: SourceMessage[], tools: SourceToolDefinition[], signal: AbortSignal) => Promise<RouterPlusStreamResult>

export class AgentSession extends ContextManager {
  /**
   * 任务级能力计划。设置后，request() 默认只把计划里的工具交给模型；
   * 没有计划时保持旧行为（Registry 里的全部工具）。
   */
  capabilityPlan?: TaskCapabilityPlan

  constructor(goal: string, readonly registry = new ToolRegistry()) {
    super({ pinned: [goal] })
  }

  setCapabilityPlan(plan: TaskCapabilityPlan): this {
    this.capabilityPlan = plan
    return this
  }

  async request(model: Model, signal: AbortSignal, tools?: SourceToolDefinition[]) {
    signal.throwIfAborted()
    const visible =
      tools ??
      (this.capabilityPlan
        ? this.registry.list().filter((spec) => this.capabilityPlan!.tools.includes(spec.name))
        : this.registry.list())
    const response = await model(this.messages, visible, signal)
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
