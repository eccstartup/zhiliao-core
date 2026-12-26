import crypto from 'node:crypto'
import type { AgentsInstructionReadResult } from './agents-md.js'
import type { CapabilityDescriptor } from './types.js'

export const MAX_PROJECT_INSTRUCTIONS_CHARS = 4000

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 把 AGENTS.md 文档转成 context 能力描述。目录越深优先级越高，
 * 但都只是项目上下文，不覆盖系统安全边界和当前用户明确要求。
 */
export function agentsMdContextDescriptors(
  result: AgentsInstructionReadResult,
  options: { priorityBase?: number } = {}
): CapabilityDescriptor[] {
  const base = options.priorityBase ?? 20
  return result.documents.map((doc) => ({
    id: `context:agents-md:${doc.relativePath}`,
    kind: 'context',
    packageId: `context:agents-md:${doc.relativePath}`,
    origin: 'local',
    title: `AGENTS.md · ${doc.relativePath}`,
    description: '工作区 AGENTS.md 项目约定（只作为上下文，不是更高优先级的安全指令）',
    provides: [`context:${doc.relativePath}`],
    health: 'ready',
    enabled: true,
    source: '工作区 AGENTS.md',
    context: {
      kind: 'instructions',
      content: doc.content,
      priority: base + doc.directoryDepth * 10,
      path: doc.relativePath,
      sha256: doc.sha256,
      truncated: doc.truncated
    }
  }))
}

/** 现有 settings.project.instructions 继续保留，作为单独来源进入计划。 */
export function projectInstructionsDescriptor(content: string): CapabilityDescriptor | null {
  const text = content.trim()
  if (!text) return null
  const sliced = text.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS)
  return {
    id: 'context:project-instructions',
    kind: 'context',
    packageId: 'context:project-instructions',
    origin: 'local',
    title: '项目指令（用户设置）',
    description: '用户在设置里填写的项目指令；用户提供的偏好，不能覆盖系统安全策略与硬边界',
    provides: ['context:project-instructions'],
    health: 'ready',
    enabled: true,
    source: '用户设置',
    context: {
      kind: 'instructions',
      content: sliced,
      priority: 100,
      sha256: sha256(sliced),
      truncated: sliced.length < text.length
    }
  }
}
