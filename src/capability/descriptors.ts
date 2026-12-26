import type { Skill, ToolSpec } from '../types.js'
import type { CapabilityDescriptor } from './types.js'

type ToolIdentity = Pick<ToolSpec, 'name' | 'source' | 'server'>

function isMcp(tool: ToolIdentity): boolean {
  return tool.source === 'mcp'
}

function isCustom(tool: ToolIdentity): boolean {
  return tool.source === 'custom'
}

/** 全局唯一的能力 id：带上提供方 / 命名空间，不能只用工具的短名。 */
export function toolCapabilityId(tool: ToolIdentity): string {
  if (isMcp(tool) && tool.server) return `mcp:${tool.server}:tool:${tool.name}`
  if (isMcp(tool)) return `mcp:tool:${tool.name}`
  if (isCustom(tool)) return `custom:tool:${tool.name}`
  return `builtin:tool:${tool.name}`
}

export function toolPackageId(tool: ToolIdentity): string {
  if (isMcp(tool)) return `mcp:${tool.server ?? '*'}`
  if (isCustom(tool)) return 'local:custom-tools'
  if (tool.source === 'memory') return 'builtin:memory'
  return 'builtin:tools'
}

export function toolOrigin(tool: ToolIdentity): 'builtin' | 'local' {
  return isMcp(tool) || isCustom(tool) ? 'local' : 'builtin'
}

const SOURCE_LABEL: Record<ToolSpec['source'], string> = {
  builtin: '内置工具',
  skill: '内置 Skill 工具',
  memory: '内置记忆工具',
  mcp: 'MCP 配置',
  custom: '自定义工具配置'
}

/** 把 ToolRegistry 里已经注册的 ToolSpec 翻译成目录条目。 */
export function registryToolDescriptors(specs: ToolSpec[]): CapabilityDescriptor[] {
  return specs.map((spec) => ({
    id: toolCapabilityId(spec),
    kind: 'tool',
    packageId: toolPackageId(spec),
    origin: toolOrigin(spec),
    title: spec.title || spec.name,
    description: spec.description,
    provides: [spec.name],
    health: 'ready',
    enabled: true,
    source: SOURCE_LABEL[spec.source] ?? spec.source,
    tool: {
      name: spec.name,
      risk: spec.risk,
      source: spec.source,
      ...(spec.server ? { server: spec.server } : {})
    }
  }))
}

/**
 * Skills 的目录适配。传入的 skills 应当是“全部已知 Skill”（含被停用的），
 * enabled 判断由调用方给出，这样停用的条目也能进入目录并解释禁用原因。
 */
export function skillDescriptors(
  skills: Skill[],
  isEnabled: (name: string) => boolean = () => true
): CapabilityDescriptor[] {
  return skills.map((skill) => {
    const enabled = isEnabled(skill.name)
    return {
      id: `skill:${skill.name}`,
      kind: 'skill',
      packageId: skill.builtin ? 'builtin:skills' : `local:skill:${skill.name}`,
      origin: skill.builtin ? 'builtin' : 'local',
      version: String(skill.version),
      title: skill.name,
      description: skill.description,
      provides: [skill.name],
      requires: skill.tools.length ? skill.tools.map((t) => `tool:${t}`) : undefined,
      keywords: skill.triggers.length ? skill.triggers : undefined,
      health: enabled ? 'ready' : 'disabled',
      enabled,
      disabledReason: enabled ? undefined : '用户已停用这个 Skill',
      source: skill.builtin ? '内置 Skill' : '用户 Skills 目录'
    }
  })
}
