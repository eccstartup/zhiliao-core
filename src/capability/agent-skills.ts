/**
 * Agent Skills（agentskills.io/specification）规范校验。
 *
 * 旧的知了 Skill 继续走 skills.ts 的宽松解析；这里是“新导入 / 可移植 Skill”的严格入口：
 * - name / description 等标准字段按规范校验；
 * - 知了私有字段（version / triggers / tools / risk）保留在宿主扩展数据里，
 *   不伪装成其它 Agent 能理解的标准字段，也不会写回标准 frontmatter；
 * - allowed-tools 只是提示，不绕过宿主的权限、风险和确认。
 */

import fs from 'node:fs'
import path from 'node:path'
import { MAX_SKILL_BYTES } from '../skills.js'

export interface AgentSkillIssue {
  path: string
  message: string
  severity: 'error' | 'warning'
}

export interface AgentSkillDocument {
  name: string
  description: string
  license?: string
  compatibility?: string
  metadata?: Record<string, string>
  /** 规范里的 allowed-tools 是空格分隔字符串；这里保留拆分后的列表。 */
  allowedTools?: string[]
  body: string
  /** 非标准字段（知了私有提示）只存在于宿主扩展区。 */
  extensions: Record<string, unknown>
}

export interface AgentSkillValidation {
  ok: boolean
  skill?: AgentSkillDocument
  errors: AgentSkillIssue[]
  warnings: AgentSkillIssue[]
  issues: AgentSkillIssue[]
}

export interface ValidateAgentSkillOptions {
  /** Agent Skills 要求 name 与 Skill 目录名一致。 */
  directoryName?: string
}

const STANDARD_FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools'
])

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

interface FrontmatterSplit {
  yaml: string
  body: string
}

export function splitSkillFrontmatter(raw: string): FrontmatterSplit | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return null
  return { yaml: match[1]!, body: match[2]! }
}

function unquote(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

/** 只支持 Agent Skills 所需的小子集 YAML；不引入第三方依赖。 */
function parseScalar(raw: string): unknown {
  const value = raw.trim()
  if (!value) return ''
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return unquote(value)
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map((part) => parseScalar(part))
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function indentOf(line: string): number {
  const m = line.match(/^ */)
  return m ? m[0].length : 0
}

function parseFrontmatterSource(yaml: string): {
  fields: Record<string, unknown>
  issues: string[]
} {
  const lines = yaml.split(/\r?\n/)
  const fields: Record<string, unknown> = {}
  const issues: string[] = []
  let i = 0
  const isIndented = (line: string): boolean => /^\s+\S/.test(line) || line.trim() === ''
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim() || line.trim().startsWith('#')) {
      i++
      continue
    }
    const match = line.match(/^([A-Za-z0-9_-]+):(.*)$/)
    if (!match) {
      issues.push(`无法解析 frontmatter 行：${line.trim().slice(0, 80)}`)
      i++
      continue
    }
    const key = match[1]!
    const rest = match[2]!.trim()
    i++
    if (rest && !/^[|>][+-]?$/.test(rest)) {
      fields[key] = parseScalar(rest)
      continue
    }
    const block: string[] = []
    while (i < lines.length && isIndented(lines[i]!)) {
      block.push(lines[i]!)
      i++
    }
    while (block.length && !block[block.length - 1]!.trim()) block.pop()
    if (!block.length) {
      fields[key] = rest ? '' : {}
      continue
    }
    if (/^[|>][+-]?$/.test(rest)) {
      const baseIndent = Math.min(
        ...block.filter((l) => l.trim()).map((l) => indentOf(l))
      )
      const content = block
        .map((l) => (l.trim() ? l.slice(baseIndent) : ''))
        .join('\n')
      fields[key] = rest.startsWith('>')
        ? content.replace(/(?<!\n)\n(?!\n)/g, ' ').trim()
        : content.replace(/\n$/, '')
      continue
    }
    // 嵌套映射（metadata 等）或缩进列表。
    const nested: Record<string, unknown> = {}
    let isMap = true
    for (const rawLine of block) {
      if (!rawLine.trim()) continue
      if (rawLine.trim().startsWith('- ')) {
        isMap = false
        break
      }
      const inner = rawLine.trim().match(/^([^:]+):(.*)$/)
      if (!inner) {
        isMap = false
        break
      }
      nested[String(parseScalar(inner[1]!))] = parseScalar(inner[2]!)
    }
    fields[key] = isMap
      ? nested
      : block.filter((l) => l.trim()).map((l) => parseScalar(l.trim().replace(/^-\s*/, '')))
  }
  return { fields, issues }
}

function issue(
  errors: AgentSkillIssue[],
  warnings: AgentSkillIssue[],
  path: string,
  message: string,
  severity: 'error' | 'warning'
): void {
  const item: AgentSkillIssue = { path, message, severity }
  if (severity === 'error') errors.push(item)
  else warnings.push(item)
}

/**
 * 按 Agent Skills 规范校验一份 SKILL.md 文本。不修改输入，不写文件。
 */
export function validateAgentSkill(
  raw: string,
  options: ValidateAgentSkillOptions = {}
): AgentSkillValidation {
  const errors: AgentSkillIssue[] = []
  const warnings: AgentSkillIssue[] = []
  const done = (skill?: AgentSkillDocument): AgentSkillValidation => {
    const issues = [...errors, ...warnings]
    return { ok: errors.length === 0 && Boolean(skill), ...(skill ? { skill } : {}), errors, warnings, issues }
  }

  if (raw.length > MAX_SKILL_BYTES) {
    issue(errors, warnings, 'SKILL.md', `SKILL.md 超过 ${MAX_SKILL_BYTES} 字符的宿主上限`, 'error')
    return done()
  }
  const split = splitSkillFrontmatter(raw)
  if (!split) {
    issue(errors, warnings, 'frontmatter', '缺少 YAML frontmatter（--- ... ---）', 'error')
    return done()
  }
  const parsed = parseFrontmatterSource(split.yaml)
  for (const message of parsed.issues) issue(errors, warnings, 'frontmatter', message, 'error')
  const fields = parsed.fields

  const extensions: Record<string, unknown> = {}
  for (const key of Object.keys(fields)) {
    if (!STANDARD_FIELDS.has(key)) extensions[key] = fields[key]
  }
  if (Object.keys(extensions).length) {
    warnings.push({
      path: 'frontmatter',
      message: `非 Agent Skills 标准字段已放入宿主扩展区，不会写回标准字段：${Object.keys(extensions).join('、')}`,
      severity: 'warning'
    })
  }

  const name = fields['name']
  if (typeof name !== 'string' || !name.trim()) {
    issue(errors, warnings, 'name', 'name 必填，且必须是字符串', 'error')
  } else {
    if (name.length > 64) issue(errors, warnings, 'name', 'name 最多 64 个字符', 'error')
    if (!SKILL_NAME_RE.test(name)) {
      issue(errors, warnings, 'name', 'name 只能用小写字母、数字和连字符，且不能以连字符开头 / 结尾', 'error')
    }
    if (options.directoryName !== undefined && options.directoryName !== name) {
      issue(errors, warnings, 'name', `name 必须与 Skill 目录名一致（目录：${options.directoryName}）`, 'error')
    }
  }

  const description = fields['description']
  if (typeof description !== 'string' || !description.trim()) {
    issue(errors, warnings, 'description', 'description 必填，且必须是非空字符串', 'error')
  } else if (description.length > 1024) {
    issue(errors, warnings, 'description', 'description 最多 1024 个字符', 'error')
  }

  const license = fields['license']
  if (license !== undefined && typeof license !== 'string') {
    issue(errors, warnings, 'license', 'license 必须是字符串', 'error')
  }
  const compatibility = fields['compatibility']
  if (compatibility !== undefined) {
    if (typeof compatibility !== 'string') {
      issue(errors, warnings, 'compatibility', 'compatibility 必须是字符串', 'error')
    } else if (compatibility.length > 500) {
      issue(errors, warnings, 'compatibility', 'compatibility 最多 500 个字符', 'error')
    }
  }

  let metadata: Record<string, string> | undefined
  if (fields['metadata'] !== undefined) {
    const rawMeta = fields['metadata']
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
      issue(errors, warnings, 'metadata', 'metadata 必须是字符串键值映射', 'error')
    } else {
      metadata = {}
      for (const [k, v] of Object.entries(rawMeta as Record<string, unknown>)) {
        if (typeof v !== 'string') {
          issue(errors, warnings, `metadata.${k}`, 'metadata 的值必须是字符串（数字、布尔请加引号）', 'error')
        } else {
          metadata[k] = v
        }
      }
    }
  }

  let allowedTools: string[] | undefined
  if (fields['allowed-tools'] !== undefined) {
    const rawTools = fields['allowed-tools']
    if (typeof rawTools !== 'string') {
      issue(errors, warnings, 'allowed-tools', 'allowed-tools 必须是空格分隔的字符串', 'error')
    } else {
      allowedTools = rawTools.split(/\s+/).filter(Boolean)
    }
  }

  const body = split.body.trim()
  if (!body) issue(errors, warnings, 'body', 'SKILL.md 正文不能为空', 'error')

  if (errors.length) return done()
  return done({
    name: name as string,
    description: description as string,
    ...(typeof license === 'string' ? { license } : {}),
    ...(typeof compatibility === 'string' ? { compatibility } : {}),
    ...(metadata ? { metadata } : {}),
    ...(allowedTools ? { allowedTools } : {}),
    body,
    extensions
  })
}

/**
 * 从 Skill 目录读取并校验 SKILL.md。dir 中的 SKILL.md 必须是普通文件，
 * 解析后的真实路径必须仍在 dir 内（拒绝越界符号链接）。
 */
export function validateAgentSkillDirectory(dir: string): AgentSkillValidation {
  const target = path.join(dir, 'SKILL.md')
  const errors: AgentSkillIssue[] = []
  const warnings: AgentSkillIssue[] = []
  const fail = (message: string, at = 'SKILL.md'): AgentSkillValidation => {
    const e: AgentSkillIssue = { path: at, message, severity: 'error' }
    errors.push(e)
    return { ok: false, errors, warnings, issues: [...errors, ...warnings] }
  }
  try {
    const dirReal = fs.realpathSync(dir)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(target)
    } catch {
      return fail('目录里没有 SKILL.md')
    }
    if (stat.isDirectory()) return fail('SKILL.md 必须是普通文件')
    const real = fs.realpathSync(target)
    const rel = path.relative(dirReal, real)
    if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
      return fail('SKILL.md 的符号链接指向 Skill 目录之外')
    }
    if (!fs.statSync(real).isFile()) return fail('SKILL.md 必须是普通文件')
    const raw = fs.readFileSync(real, 'utf8')
    return validateAgentSkill(raw, { directoryName: path.basename(dir) })
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}
