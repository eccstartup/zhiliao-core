import fs from 'node:fs'
import path from 'node:path'
import type { Skill } from './types.js'

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const MAX_SKILL_BYTES = 64 * 1024

export function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { meta: {}, body: raw }
  const meta: Record<string, unknown> = {}
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value: unknown = line.slice(idx + 1).trim()
    if (typeof value === 'string') {
      if (value.startsWith('[') && value.endsWith(']')) {
        value = value
          .slice(1, -1)
          .split(',')
          .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean)
      } else if (/^\d+$/.test(value)) value = Number(value)
      else value = value.replace(/^['"]|['"]$/g, '')
    }
    meta[key] = value
  }
  return { meta, body: m[2] }
}

export function validateSkillName(name: string): boolean {
  return NAME_RE.test(name)
}

export function stringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).filter(Boolean)
  if (typeof v === 'string' && v) return v.split(',').map((x) => x.trim()).filter(Boolean)
  return []
}

export function parseSkill(raw: string, builtin: boolean, dir?: string): Skill | null {
  if (raw.length > MAX_SKILL_BYTES) return null
  const { meta, body } = parseFrontmatter(raw)
  const name = String(meta['name'] ?? '')
  if (!validateSkillName(name)) return null
  const description = String(meta['description'] ?? '').slice(0, 200)
  if (!description) return null
  const updatedAt = dir
    ? (() => {
        try {
          return fs.statSync(path.join(dir, 'SKILL.md')).mtimeMs
        } catch {
          return Date.now()
        }
      })()
    : 0
  return {
    name,
    description,
    version: Number(meta['version'] ?? 1) || 1,
    triggers: stringList(meta['triggers']),
    tools: stringList(meta['tools']),
    risk: (meta['risk'] as Skill['risk']) ?? 'ui',
    builtin,
    updatedAt,
    dir,
    body: body.trim(),
    scripts: []
  }
}
