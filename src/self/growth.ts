/**
 * 声明式能力增长（Declarative Capability Growth）。
 *
 * 内核负责生成技能、工具声明和能力包变更草稿，计算差异并做结构校验；
 * 不自行安装、不自行启用、不授予权限。把草稿变成真实可调用接口的是
 * 宿主：它先经过统一手脚契约校验，再按安装 / 启停 / 授权流程处理。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import type { Pack } from '../pack.js'
import { parseSkill } from '../skills.js'
import { validateAgentSkill } from '../capability/agent-skills.js'
import { validatePack } from '../pack.js'

export interface SkillGrowthChange {
  kind: 'skill'
  action: 'put' | 'delete'
  name: string
  /** put 时提供完整 SKILL.md 文本。 */
  content?: string
}

export interface ToolGrowthChange {
  kind: 'tool'
  action: 'put' | 'delete'
  name: string
  /** put 时提供声明式工具配方。 */
  recipe?: Pack['tools'][number]
}

export type CapabilityGrowthChange = SkillGrowthChange | ToolGrowthChange

export interface CapabilityGrowthDraft {
  id: string
  intentId?: string
  evolutionId?: string
  title: string
  /** 来自真实观察的依据。 */
  evidence: string[]
  changes: CapabilityGrowthChange[]
  expectedEffect?: string
  risk?: string
  acceptanceCriteria: string[]
  createdAt: number
}

export interface CapabilityPackDiff {
  toolsAdded: string[]
  toolsRemoved: string[]
  toolsChanged: string[]
  skillsAdded: string[]
  skillsRemoved: string[]
  skillsChanged: string[]
}

export interface CapabilityGrowthValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  after?: Pack
  diff?: CapabilityPackDiff
}

const ALLOWED_SOURCES = new Set(['environment', 'list', 'read', 'recall', 'remember', 'adapt'])

function clonePack(pack: Pack): Pack {
  return { tools: structuredClone(pack.tools ?? []), skills: [...(pack.skills ?? [])] }
}

/** 把变更草稿应用到能力包副本上；不写磁盘、不安装。 */
export function applyCapabilityGrowth(before: Pack, changes: CapabilityGrowthChange[]): Pack {
  const after = clonePack(before)
  for (const change of changes) {
    if (change.kind === 'tool') {
      after.tools = after.tools.filter((t) => t.name !== change.name)
      if (change.action === 'put') {
        if (!change.recipe) throw new Error(`工具 ${change.name} 的 put 缺少配方`)
        after.tools.push(structuredClone(change.recipe))
      }
    } else {
      const name = parseSkill(change.content ?? '', false)?.name ?? change.name
      after.skills = after.skills.filter((raw) => {
        const parsed = parseSkill(raw, false)
        return parsed?.name !== change.name && parsed?.name !== name
      })
      if (change.action === 'put') {
        if (!change.content) throw new Error(`技能 ${change.name} 的 put 缺少 SKILL.md 内容`)
        after.skills.push(change.content)
      }
    }
  }
  return after
}

/** 计算两个声明式能力包的差异；只关心工具和技能声明，不涉及授权。 */
export function diffCapabilityPacks(before: Pack, after: Pack): CapabilityPackDiff {
  const diff: CapabilityPackDiff = {
    toolsAdded: [],
    toolsRemoved: [],
    toolsChanged: [],
    skillsAdded: [],
    skillsRemoved: [],
    skillsChanged: []
  }
  const beforeTools = new Map((before.tools ?? []).map((t) => [t.name, JSON.stringify(t)]))
  const afterTools = new Map((after.tools ?? []).map((t) => [t.name, JSON.stringify(t)]))
  for (const [name, text] of afterTools) {
    if (!beforeTools.has(name)) diff.toolsAdded.push(name)
    else if (beforeTools.get(name) !== text) diff.toolsChanged.push(name)
  }
  for (const name of beforeTools.keys()) {
    if (!afterTools.has(name)) diff.toolsRemoved.push(name)
  }
  const skillMap = (pack: Pack): Map<string, string> => {
    const map = new Map<string, string>()
    for (const raw of pack.skills ?? []) {
      const parsed = parseSkill(raw, false)
      if (parsed) map.set(parsed.name, raw)
    }
    return map
  }
  const beforeSkills = skillMap(before)
  const afterSkills = skillMap(after)
  for (const [name, raw] of afterSkills) {
    if (!beforeSkills.has(name)) diff.skillsAdded.push(name)
    else if (beforeSkills.get(name) !== raw) diff.skillsChanged.push(name)
  }
  for (const name of beforeSkills.keys()) {
    if (!afterSkills.has(name)) diff.skillsRemoved.push(name)
  }
  return diff
}

/** 单个技能变更的结构校验（标准 Agent Skills 规范）。 */
export function validateSkillGrowth(
  change: SkillGrowthChange
): { ok: boolean; errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(change.name)) {
    errors.push('技能名只能是小写字母、数字和连字符，最多 64 个字符')
  }
  if (change.action === 'put') {
    if (!change.content) {
      errors.push('put 技能必须提供完整 SKILL.md 内容')
    } else {
      const validation = validateAgentSkill(change.content)
      if (!validation.ok) {
        errors.push(...validation.errors.map((e) => `${e.path}：${e.message}`))
      }
      warnings.push(...validation.warnings.map((w) => `${w.path}：${w.message}`))
      const parsed = parseSkill(change.content, false)
      if (!parsed) errors.push('技能内容无法解析（需要 frontmatter 中的 name 和 description）')
      else if (parsed.name !== change.name) {
        errors.push(`技能名不一致：${change.name} 与 SKILL.md 中的 ${parsed.name}`)
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings }
}

/**
 * 校验一份声明式能力增长草稿：结构、重名、命名空间、大小上限和安全边界。
 * 通过校验只表示“可以交给宿主按装流程处理”，不表示已经安装或已授权。
 */
export function validateCapabilityGrowth(
  before: Pack,
  draft: CapabilityGrowthDraft
): CapabilityGrowthValidation {
  const errors: string[] = []
  const warnings: string[] = []
  if (!draft.title.trim()) errors.push('增长草稿必须有标题')
  if (!draft.evidence?.some((e) => e.trim())) errors.push('增长草稿必须有真实观察依据')
  if (!draft.changes?.length) errors.push('增长草稿没有任何变更')
  if (!draft.acceptanceCriteria?.some((c) => c.trim())) errors.push('增长草稿必须有验收标准')
  for (const change of draft.changes ?? []) {
    if (change.kind === 'skill') {
      const check = validateSkillGrowth(change)
      errors.push(...check.errors)
      warnings.push(...check.warnings)
    } else if (change.kind === 'tool') {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(change.name)) {
        errors.push(`工具名无效：${change.name}`)
      }
      if (change.action === 'put') {
        const recipe = change.recipe
        if (!recipe) {
          errors.push(`工具 ${change.name} 的 put 缺少配方`)
          continue
        }
        if (recipe.name !== change.name) errors.push(`工具名不一致：${change.name} 与配方中的 ${recipe.name}`)
        if (!recipe.description?.trim()) errors.push(`工具 ${recipe.name} 缺少说明`)
        if (!ALLOWED_SOURCES.has(String(recipe.source))) {
          errors.push(`工具 ${recipe.name} 使用了不受支持的数据源 ${String(recipe.source)}；声明式工具只能使用宿主提供的数据源`)
        }
        if (recipe.limit !== undefined && (!Number.isInteger(recipe.limit) || recipe.limit < 1)) {
          errors.push(`工具 ${recipe.name} 的 limit 必须是正整数`)
        }
        // 增长草稿不能凭空声明执行权限、凭据或外部动作。
        const extras = Object.keys(recipe).filter(
          (key) => !['name', 'description', 'source', 'file', 'contains', 'limit'].includes(key)
        )
        if (extras.length) {
          errors.push(`工具 ${recipe.name} 含有声明式工具不支持的字段：${extras.join(', ')}；如果需要新执行接口，应由宿主按手脚契约提供`)
        }
      }
    } else {
      errors.push(`未知的增长变更类型：${String((change as { kind?: string }).kind)}`)
    }
  }
  let after: Pack | undefined
  let diff: CapabilityPackDiff | undefined
  if (!errors.length) {
    try {
      after = applyCapabilityGrowth(before, draft.changes)
      validatePack(after)
      // 额外检查：技能全部可由标准校验器识别。
      for (const raw of after.skills) {
        const check = validateAgentSkill(raw)
        if (!check.ok) {
          errors.push(...check.errors.map((e) => `能力包技能：${e.message}`))
        }
      }
      diff = diffCapabilityPacks(before, after)
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    ...(after ? { after } : {}),
    ...(diff ? { diff } : {})
  }
}

/** 创建一份空的能力增长草稿。 */
export function createCapabilityGrowthDraft(input: {
  title: string
  evidence: string[]
  changes: CapabilityGrowthChange[]
  expectedEffect?: string
  risk?: string
  acceptanceCriteria: string[]
  intentId?: string
  evolutionId?: string
  now?: number
}): CapabilityGrowthDraft {
  return {
    id: `growth_${crypto.randomUUID()}`,
    ...(input.intentId ? { intentId: input.intentId } : {}),
    ...(input.evolutionId ? { evolutionId: input.evolutionId } : {}),
    title: input.title,
    evidence: input.evidence,
    changes: input.changes,
    ...(input.expectedEffect ? { expectedEffect: input.expectedEffect } : {}),
    ...(input.risk ? { risk: input.risk } : {}),
    acceptanceCriteria: input.acceptanceCriteria,
    createdAt: input.now ?? Date.now()
  }
}

export interface HostGrowthApplication {
  draftId: string
  title: string
  after: Pack
  diff: CapabilityPackDiff
  /** 宿主仍需按安装 / 启用 / 授权流程处理；内核不认为已经生效。 */
  requiresHostApply: true
  grantsPermissions: false
  warnings: string[]
}

/**
 * 准备交给宿主的应用请求。它只输出声明式能力包与差异；
 * 安装、启用、权限授予仍由宿主完成。内核不写宿主的能力文件。
 */
export function prepareHostGrowthApplication(
  before: Pack,
  draft: CapabilityGrowthDraft
): { ok: true; application: HostGrowthApplication } | { ok: false; errors: string[]; warnings: string[] } {
  const validation = validateCapabilityGrowth(before, draft)
  if (!validation.ok || !validation.after || !validation.diff) {
    return { ok: false, errors: validation.errors, warnings: validation.warnings }
  }
  return {
    ok: true,
    application: {
      draftId: draft.id,
      title: draft.title,
      after: validation.after,
      diff: validation.diff,
      requiresHostApply: true,
      grantsPermissions: false,
      warnings: validation.warnings
    }
  }
}

/**
 * 把当前能力包和增长草稿保存到宿主提供的位置，作为可审阅、可回退的变更记录。
 * 不覆盖宿主正在使用的能力文件，也不启用任何新能力。
 */
export function persistGrowthDraft(root: string, draft: CapabilityGrowthDraft): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const file = `${root}/${draft.id}.json`
  fs.writeFileSync(file, JSON.stringify(draft, null, 2), { mode: 0o600 })
  return file
}
