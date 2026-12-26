/**
 * Context Bundle v1：知识、指令、Skills 与用户明确选择成果的薄可携带约定。
 *
 * 目录布局（见 docs/interoperable-context-plan.md §5.5）：
 *
 *   bundle/
 *   ├── context.json
 *   ├── AGENTS.md                    # 可选
 *   ├── skills/<name>/SKILL.md       # 仍是 Agent Skills 目录
 *   ├── knowledge/<id>/source.md
 *   ├── knowledge/<id>/meta.json
 *   └── artifacts/<path>             # 保持原文件
 *
 * 这里只实现“包格式”：读、写、校验、哈希、预览、敏感信息扫描与链接重写。
 * 导入后如何写进 MaterialManager / SkillManager / 任务计划，由宿主决定。
 * 这不是行业标准，也不包含对话历史、Memory、截图 / AX 证据、任务日志、
 * OAuth token 或本机绝对路径凭据。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  validateAgentSkillDirectory,
  type AgentSkillValidation
} from './agent-skills.js'

export const CONTEXT_BUNDLE_FORMAT = 'zhiliao-context-bundle' as const
export const CONTEXT_BUNDLE_VERSION = 1 as const
export const CONTEXT_BUNDLE_MANIFEST = 'context.json' as const

export const CONTEXT_BUNDLE_LIMITS = {
  maxFiles: 2000,
  maxTotalBytes: 100 * 1024 * 1024,
  maxDepth: 12,
  maxInstructionBytes: 256 * 1024,
  maxKnowledgeBytes: 2 * 1024 * 1024,
  maxSkillBytes: 20 * 1024 * 1024,
  maxSkillFiles: 500,
  maxArtifactBytes: 50 * 1024 * 1024,
  maxArtifacts: 200
} as const

/* ------------------------------------------------------------------ types */

export interface ContextBundleSource {
  kind: 'file' | 'web' | 'text'
  /** 源 URL（仅 http/https）；不写本机绝对文件路径。 */
  url?: string
}

export interface ContextBundleManifestInstruction {
  path: 'AGENTS.md'
  sha256: string
  bytes: number
}

export interface ContextBundleManifestFile {
  path: string
  sha256: string
  bytes: number
}

export interface ContextBundleManifestSkill {
  name: string
  path: string
  files: ContextBundleManifestFile[]
}

export interface ContextBundleKnowledgeMeta {
  id: string
  title: string
  source: ContextBundleSource
  tags: string[]
  snapshotAt: number
  contentHash: string
  chars: number
  license?: string
}

export interface ContextBundleManifestKnowledge extends ContextBundleKnowledgeMeta {
  bytes: number
  sourcePath: string
  metaPath: string
}

export interface ContextBundleManifestArtifact {
  path: string
  bytes: number
  sha256: string
}

export interface ContextBundleManifest {
  format: typeof CONTEXT_BUNDLE_FORMAT
  version: typeof CONTEXT_BUNDLE_VERSION
  createdAt: number
  generator?: { name: string; version?: string }
  instructions?: ContextBundleManifestInstruction
  skills: ContextBundleManifestSkill[]
  knowledge: ContextBundleManifestKnowledge[]
  artifacts: ContextBundleManifestArtifact[]
  /** 除 context.json 本身以外的文件数与字节数。 */
  totals: { files: number; bytes: number }
}

export interface ContextBundleIssue {
  scope: 'bundle' | 'instructions' | 'skill' | 'knowledge' | 'artifact'
  path: string
  message: string
  /** 'error' 表示整包不可用；'warning' 表示该组件被跳过或仅提示。 */
  severity: 'error' | 'warning'
}

export interface ContextBundleSecretFinding {
  path: string
  rule: string
  /** 已遮蔽的片段；不要在这里回显原始密钥。 */
  preview: string
}

export interface ContextBundleReadSkill {
  name: string
  path: string
  dir: string
  validation: AgentSkillValidation
  files: ContextBundleManifestFile[]
}

export interface ContextBundleReadKnowledge {
  id: string
  title: string
  source: ContextBundleSource
  tags: string[]
  snapshotAt: number
  contentHash: string
  bytes: number
  license?: string
  content: string
  meta: ContextBundleKnowledgeMeta
}

export interface ContextBundleReadArtifact {
  /** 相对包根的路径，例如 artifacts/report.pdf。 */
  path: string
  /** 相对 artifacts/ 的路径，例如 report.pdf。 */
  relativePath: string
  bytes: number
  sha256: string
  data: Buffer
}

export interface ContextBundleReadOptions {
  maxFiles?: number
  maxTotalBytes?: number
  maxDepth?: number
  maxKnowledgeBytes?: number
  maxArtifactBytes?: number
}

export interface ContextBundleReadResult {
  ok: boolean
  root: string
  manifest?: ContextBundleManifest
  instructions?: {
    path: string
    content: string
    sha256: string
    bytes: number
  }
  skills: ContextBundleReadSkill[]
  knowledge: ContextBundleReadKnowledge[]
  artifacts: ContextBundleReadArtifact[]
  issues: ContextBundleIssue[]
  /** 未被清单声明、因此被跳过的文件（未知组件不静默失败）。 */
  unsupported: string[]
  /** 组件级校验失败、已跳过但包整体可用的条目。 */
  skipped: Array<{
    kind: 'instructions' | 'skill' | 'knowledge' | 'artifact'
    name: string
    reason: string
  }>
  totals: { files: number; bytes: number }
  error?: string
}

export interface ContextBundleExportSkill {
  /** 必须是带 SKILL.md 的 Agent Skills 目录。 */
  dir: string
}

export interface ContextBundleExportKnowledge {
  id?: string
  title: string
  content: string
  source?: ContextBundleSource
  tags?: string[]
  snapshotAt?: number
  license?: string
  /** 可选：宿主手里的原内容哈希（如 Material 快照的 contentHash）；不一致则跳过。 */
  contentHash?: string
}

export interface ContextBundleExportArtifact {
  /** 相对 artifacts/ 的路径，例如 docs/report.md。 */
  path: string
  data?: string | Uint8Array
  /** 与 data 二选一；只读取普通文件，拒绝符号链接。 */
  sourcePath?: string
}

export interface ContextBundleExportInput {
  instructions?: string
  skills?: ContextBundleExportSkill[]
  knowledge?: ContextBundleExportKnowledge[]
  artifacts?: ContextBundleExportArtifact[]
  createdAt?: number
  generator?: { name: string; version?: string }
}

export interface ContextBundleWriteOptions {
  /** 目标目录非空时是否允许替换（默认 false，冲突不覆盖）。 */
  overwrite?: boolean
  /** 已展示 / 确认敏感信息后仍继续导出（默认 false）。 */
  allowSensitive?: boolean
}

export interface ContextBundleWriteResult {
  ok: boolean
  root?: string
  manifest?: ContextBundleManifest
  issues: ContextBundleIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

export interface ContextBundleExportPreview {
  ok: boolean
  /** 将写入包内的全部文件（不含 context.json）。 */
  files: Array<{ path: string; bytes: number }>
  manifest?: ContextBundleManifest
  totals: { files: number; bytes: number }
  issues: ContextBundleIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

/* --------------------------------------------------------------- helpers */

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/** 包内相对路径只能是 POSIX 风格、不能越界。 */
function isSafeRelPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 512) return false
  if (value.includes('\0') || value.includes('\\')) return false
  if (value.startsWith('/') || value.endsWith('/')) return false
  if (/[\u0000-\u001f]/.test(value)) return false
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

interface WalkLimits {
  maxFiles: number
  maxBytes: number
  maxDepth: number
}

interface WalkedFile {
  rel: string
  abs: string
  bytes: number
}

function walkTree(
  root: string,
  limits: WalkLimits
): { ok: boolean; error?: string; files: WalkedFile[]; totalBytes: number } {
  const files: WalkedFile[] = []
  let totalBytes = 0
  let realRoot: string
  try {
    realRoot = fs.realpathSync(root)
    if (!fs.statSync(realRoot).isDirectory()) {
      return { ok: false, error: '不是目录', files, totalBytes }
    }
  } catch {
    return { ok: false, error: '目录不存在或不可读', files, totalBytes }
  }
  const walk = (dir: string, rel: string, depth: number): string | null => {
    if (depth > limits.maxDepth) return `目录层数超过 ${limits.maxDepth}`
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return `无法读取目录 ${rel || '.'}`
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) return `不允许符号链接：${childRel}`
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        const error = walk(abs, childRel, depth + 1)
        if (error) return error
      } else if (entry.isFile()) {
        if (files.length >= limits.maxFiles) return `文件数超过 ${limits.maxFiles}`
        let bytes = 0
        try {
          bytes = fs.statSync(abs).size
        } catch {
          return `无法读取文件：${childRel}`
        }
        totalBytes += bytes
        if (totalBytes > limits.maxBytes) return `总大小超过 ${limits.maxBytes} 字节`
        files.push({ rel: childRel, abs, bytes })
      } else {
        return `不支持的条目类型：${childRel}`
      }
    }
    return null
  }
  const error = walk(realRoot, '', 0)
  if (error) return { ok: false, error, files, totalBytes }
  return { ok: true, files, totalBytes }
}

function issue(
  issues: ContextBundleIssue[],
  scope: ContextBundleIssue['scope'],
  at: string,
  message: string,
  severity: ContextBundleIssue['severity'] = 'error'
): void {
  issues.push({ scope, path: at, message, severity })
}

function validSource(value: unknown): ContextBundleSource | null {
  if (!isRecord(value)) return null
  const kind = value['kind']
  if (kind !== 'file' && kind !== 'web' && kind !== 'text') return null
  const source: ContextBundleSource = { kind }
  const url = value['url']
  if (url !== undefined) {
    if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(url)) return null
    source.url = url
  }
  return source
}

/* -------------------------------------------------------- manifest parsing */

function parseManifest(
  raw: unknown
): { manifest?: ContextBundleManifest; error?: string } {
  if (!isRecord(raw)) return { error: 'context.json 必须是 JSON 对象' }
  if (raw['format'] !== CONTEXT_BUNDLE_FORMAT) {
    return { error: `不支持的 context 格式（只支持 ${CONTEXT_BUNDLE_FORMAT}）` }
  }
  if (raw['version'] !== CONTEXT_BUNDLE_VERSION) {
    return { error: `不支持的 Context Bundle 版本（只支持 v${CONTEXT_BUNDLE_VERSION}）` }
  }
  if (!isFiniteNumber(raw['createdAt']) || raw['createdAt'] <= 0) {
    return { error: 'context.json 缺少合法的 createdAt' }
  }
  const createdAt = raw['createdAt']
  let generator: ContextBundleManifest['generator']
  if (raw['generator'] !== undefined) {
    if (!isRecord(raw['generator']) || typeof raw['generator']['name'] !== 'string') {
      return { error: 'context.json 的 generator 无效' }
    }
    generator = { name: raw['generator']['name'] }
    if (typeof raw['generator']['version'] === 'string') {
      generator.version = raw['generator']['version']
    }
  }

  const skills: ContextBundleManifestSkill[] = []
  const skillsRaw = raw['skills'] ?? []
  if (!Array.isArray(skillsRaw)) return { error: 'context.json 的 skills 必须是数组' }
  for (const [index, item] of skillsRaw.entries()) {
    if (!isRecord(item) || typeof item['name'] !== 'string' || typeof item['path'] !== 'string') {
      return { error: `context.json skills[${index}] 缺少 name / path` }
    }
    if (!isSafeRelPath(item['path']) || !isSafeRelPath(`${item['path']}/SKILL.md`)) {
      return { error: `context.json skills[${index}].path 不合法` }
    }
    if (!SAFE_ID.test(item['name'])) {
      return { error: `context.json skills[${index}].name 不合法` }
    }
    if (!Array.isArray(item['files'])) {
      return { error: `context.json skills[${index}].files 必须是数组` }
    }
    const files: ContextBundleManifestFile[] = []
    for (const [fileIndex, file] of (item['files'] as unknown[]).entries()) {
      if (
        !isRecord(file) ||
        !isSafeRelPath(file['path']) ||
        !isSha256(file['sha256']) ||
        !isNonNegativeInt(file['bytes'])
      ) {
        return { error: `context.json skills[${index}].files[${fileIndex}] 无效` }
      }
      files.push({ path: file['path'], sha256: file['sha256'], bytes: file['bytes'] })
    }
    skills.push({
      name: item['name'],
      path: item['path'],
      files
    })
  }

  const knowledge: ContextBundleManifestKnowledge[] = []
  const knowledgeRaw = raw['knowledge'] ?? []
  if (!Array.isArray(knowledgeRaw)) return { error: 'context.json 的 knowledge 必须是数组' }
  for (const [index, item] of knowledgeRaw.entries()) {
    if (!isRecord(item)) return { error: `context.json knowledge[${index}] 必须是对象` }
    const source = validSource(item['source'])
    if (
      typeof item['id'] !== 'string' ||
      !SAFE_ID.test(item['id']) ||
      typeof item['title'] !== 'string' ||
      typeof item['contentHash'] !== 'string' ||
      !isSha256(item['contentHash']) ||
      !isNonNegativeInt(item['bytes']) ||
      !isNonNegativeInt(item['chars']) ||
      !isFiniteNumber(item['snapshotAt']) ||
      !isSafeRelPath(item['sourcePath']) ||
      !isSafeRelPath(item['metaPath']) ||
      !Array.isArray(item['tags']) ||
      !item['tags'].every((tag) => typeof tag === 'string') ||
      !source
    ) {
      return { error: `context.json knowledge[${index}] 字段不完整或不合法` }
    }
    knowledge.push({
      id: item['id'],
      title: item['title'],
      source,
      tags: item['tags'] as string[],
      snapshotAt: item['snapshotAt'],
      contentHash: item['contentHash'],
      chars: item['chars'],
      bytes: item['bytes'],
      sourcePath: item['sourcePath'],
      metaPath: item['metaPath'],
      ...(typeof item['license'] === 'string' ? { license: item['license'] } : {})
    })
  }

  const artifacts: ContextBundleManifestArtifact[] = []
  const artifactsRaw = raw['artifacts'] ?? []
  if (!Array.isArray(artifactsRaw)) return { error: 'context.json 的 artifacts 必须是数组' }
  for (const [index, item] of artifactsRaw.entries()) {
    if (
      !isRecord(item) ||
      !isSafeRelPath(item['path']) ||
      !isSha256(item['sha256']) ||
      !isNonNegativeInt(item['bytes'])
    ) {
      return { error: `context.json artifacts[${index}] 无效` }
    }
    artifacts.push({ path: item['path'], sha256: item['sha256'], bytes: item['bytes'] })
  }

  let instructions: ContextBundleManifestInstruction | undefined
  if (raw['instructions'] !== undefined) {
    const value = raw['instructions']
    if (
      !isRecord(value) ||
      value['path'] !== 'AGENTS.md' ||
      !isSha256(value['sha256']) ||
      !isNonNegativeInt(value['bytes'])
    ) {
      return { error: 'context.json instructions 无效' }
    }
    instructions = { path: 'AGENTS.md', sha256: value['sha256'], bytes: value['bytes'] }
  }

  let totals = { files: 0, bytes: 0 }
  if (raw['totals'] !== undefined) {
    if (
      !isRecord(raw['totals']) ||
      !isNonNegativeInt(raw['totals']['files']) ||
      !isNonNegativeInt(raw['totals']['bytes'])
    ) {
      return { error: 'context.json totals 无效' }
    }
    totals = { files: raw['totals']['files'], bytes: raw['totals']['bytes'] }
  }

  return {
    manifest: {
      format: CONTEXT_BUNDLE_FORMAT,
      version: CONTEXT_BUNDLE_VERSION,
      createdAt,
      ...(generator ? { generator } : {}),
      ...(instructions ? { instructions } : {}),
      skills,
      knowledge,
      artifacts,
      totals
    }
  }
}

/* ------------------------------------------------------------ secret scan */

interface SecretRule {
  rule: string
  regex: RegExp
}

const SECRET_RULES: SecretRule[] = [
  { rule: 'private-key', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
  {
    rule: 'provider-api-key',
    regex:
      /(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/g
  },
  { rule: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi },
  {
    rule: 'credential-assignment',
    regex:
      /(?<![A-Za-z0-9])(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization)\b\s*[:=]\s*["']?([A-Za-z0-9._~+/-]{8,})["']?/gi
  }
]

function redactedSnippet(rule: string, matched: string): string {
  if (rule === 'private-key') return '-----BEGIN … PRIVATE KEY-----'
  if (rule === 'bearer-token') return 'Bearer ***'
  const sep = matched.search(/[:=]/)
  if (sep > 0) return `${matched.slice(0, sep + 1)}***`
  return `${matched.slice(0, 4)}…（${matched.length} chars）`
}

/** 扫描任意文本，返回已遮蔽的敏感信息发现。不是安全边界，只是导出前提示。 */
export function scanContextBundleText(
  text: string,
  at = ''
): ContextBundleSecretFinding[] {
  const out: ContextBundleSecretFinding[] = []
  const seen = new Set<string>()
  for (const { rule, regex } of SECRET_RULES) {
    regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(text))) {
      const preview = redactedSnippet(rule, match[0])
      const key = `${rule}\u0000${preview}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ path: at, rule, preview })
      if (out.length >= 100) return out
    }
  }
  return out
}

/** 扫描一组文件（字符串或字节）里的敏感信息；二进制 / 含 NUL 的文件跳过。 */
export function scanContextBundleSecrets(
  entries: Array<{ path: string; data: string | Uint8Array }>
): ContextBundleSecretFinding[] {
  const out: ContextBundleSecretFinding[] = []
  for (const entry of entries) {
    const buffer = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data)
    if (buffer.includes(0)) continue
    if (buffer.length > 4 * 1024 * 1024) {
      // 不静默跳过：大文本未扫描也属于“需要用户明确确认”的发现。
      // 否则带密钥的大文件会绕过默认的敏感信息导出拦截。
      out.push({
        path: entry.path,
        rule: 'unscanned-large-file',
        preview: '文件超过 4MB，未扫描敏感信息；继续导出需要显式确认'
      })
      continue
    }
    out.push(...scanContextBundleText(buffer.toString('utf8'), entry.path))
    if (out.length >= 200) break
  }
  return out
}

/* -------------------------------------------------------------- read */

export function readContextBundle(
  rootDir: string,
  options: ContextBundleReadOptions = {}
): ContextBundleReadResult {
  const root = path.resolve(rootDir)
  const issues: ContextBundleIssue[] = []
  const unsupported: string[] = []
  const skipped: ContextBundleReadResult['skipped'] = []
  const empty: ContextBundleReadResult = {
    ok: false,
    root,
    skills: [],
    knowledge: [],
    artifacts: [],
    issues,
    unsupported,
    skipped,
    totals: { files: 0, bytes: 0 }
  }

  const limits: WalkLimits = {
    // maxFiles 统计的是内容文件（manifest.totals.files 不计 context.json）；
    // walkTree 会把 context.json 也算进去，所以读取时预留 one extra slot。
    maxFiles: (options.maxFiles ?? CONTEXT_BUNDLE_LIMITS.maxFiles) + 1,
    maxBytes: options.maxTotalBytes ?? CONTEXT_BUNDLE_LIMITS.maxTotalBytes,
    maxDepth: options.maxDepth ?? CONTEXT_BUNDLE_LIMITS.maxDepth
  }
  const walk = walkTree(root, limits)
  if (!walk.ok) {
    issue(issues, 'bundle', '.', walk.error ?? '目录不可读')
    return { ...empty, error: walk.error ?? '目录不可读' }
  }
  const fileByRel = new Map(walk.files.map((file) => [file.rel, file]))
  const manifestFile = fileByRel.get(CONTEXT_BUNDLE_MANIFEST)
  if (!manifestFile) {
    issue(issues, 'bundle', CONTEXT_BUNDLE_MANIFEST, '缺少 context.json')
    return { ...empty, error: '缺少 context.json' }
  }
  let rawManifest: unknown
  try {
    rawManifest = JSON.parse(fs.readFileSync(manifestFile.abs, 'utf8'))
  } catch {
    issue(issues, 'bundle', CONTEXT_BUNDLE_MANIFEST, 'context.json 不是合法的 JSON')
    return { ...empty, error: 'context.json 不是合法的 JSON' }
  }
  const parsed = parseManifest(rawManifest)
  if (!parsed.manifest) {
    issue(issues, 'bundle', CONTEXT_BUNDLE_MANIFEST, parsed.error ?? 'context.json 无效')
    return { ...empty, error: parsed.error ?? 'context.json 无效' }
  }
  const manifest = parsed.manifest

  // 重新计算 totals 并核对（不计 context.json 本身）。
  let computedFiles = 0
  let computedBytes = 0
  for (const file of walk.files) {
    if (file.rel === CONTEXT_BUNDLE_MANIFEST) continue
    computedFiles++
    computedBytes += file.bytes
  }

  const allowed = new Set<string>([CONTEXT_BUNDLE_MANIFEST])
  let instructions: ContextBundleReadResult['instructions']
  const skills: ContextBundleReadSkill[] = []
  const knowledge: ContextBundleReadKnowledge[] = []
  const artifacts: ContextBundleReadArtifact[] = []

  const verifyFile = (
    rel: string,
    expectedBytes: number,
    expectedSha: string,
    scope: ContextBundleIssue['scope']
  ): WalkedFile | null => {
    if (!isSafeRelPath(rel)) {
      issue(issues, scope, rel || '.', '清单中的路径不合法')
      return null
    }
    allowed.add(rel)
    const file = fileByRel.get(rel)
    if (!file) {
      issue(issues, scope, rel, '清单声明的文件不存在')
      return null
    }
    if (file.bytes !== expectedBytes) {
      issue(issues, scope, rel, `文件大小与清单不一致（清单 ${expectedBytes}，实际 ${file.bytes}）`)
      return null
    }
    let actual: string
    try {
      actual = sha256(fs.readFileSync(file.abs))
    } catch {
      issue(issues, scope, rel, '文件不可读')
      return null
    }
    if (actual !== expectedSha) {
      issue(issues, scope, rel, 'sha256 与清单不一致（内容被修改或损坏）')
      return null
    }
    return file
  }

  if (manifest.instructions) {
    const entry = manifest.instructions
    if (entry.bytes > CONTEXT_BUNDLE_LIMITS.maxInstructionBytes) {
      issue(issues, 'instructions', entry.path, 'AGENTS.md 超过大小上限，已跳过', 'warning')
      allowed.add(entry.path)
      skipped.push({ kind: 'instructions', name: entry.path, reason: 'AGENTS.md 超过大小上限' })
    } else {
      const file = verifyFile(entry.path, entry.bytes, entry.sha256, 'instructions')
      if (file) {
        instructions = {
          path: entry.path,
          content: fs.readFileSync(file.abs, 'utf8'),
          sha256: entry.sha256,
          bytes: entry.bytes
        }
      }
    }
  }

  for (const entry of manifest.skills) {
    const prefix = `${entry.path}/`
    if (entry.path !== `skills/${entry.name}`) {
      issue(issues, 'skill', entry.path, 'Skill 路径必须是 skills/<name>')
      continue
    }
    let filesOk = true
    for (const f of entry.files) {
      if (!f.path.startsWith(prefix)) {
        issue(issues, 'skill', f.path, 'Skill 声明的文件不在自己的目录里')
        filesOk = false
        continue
      }
      if (!verifyFile(f.path, f.bytes, f.sha256, 'skill')) filesOk = false
    }
    if (!filesOk) continue
    const declared = new Set(entry.files.map((f) => f.path))
    const extraFiles = walk.files
      .filter((file) => file.rel.startsWith(prefix) && !declared.has(file.rel))
      .map((file) => file.rel)
    if (extraFiles.length) {
      issue(
        issues,
        'skill',
        entry.path,
        `Skill「${entry.name}」目录里有未在清单中声明的文件，已跳过：${extraFiles.slice(0, 3).join('、')}`,
        'warning'
      )
      skipped.push({ kind: 'skill', name: entry.name, reason: '目录里有未声明的文件' })
      continue
    }
    const validation = validateAgentSkillDirectory(path.join(root, entry.path))
    if (!validation.ok) {
      const reason = validation.errors.map((item) => item.message).join('；') || 'Agent Skill 校验失败'
      issue(issues, 'skill', entry.path, `Skill「${entry.name}」校验失败，已跳过：${reason}`, 'warning')
      skipped.push({ kind: 'skill', name: entry.name, reason })
      continue
    }
    skills.push({
      name: entry.name,
      path: entry.path,
      dir: path.join(root, entry.path),
      validation,
      files: entry.files
    })
  }

  for (const entry of manifest.knowledge) {
    const maxBytes = options.maxKnowledgeBytes ?? CONTEXT_BUNDLE_LIMITS.maxKnowledgeBytes
    if (entry.sourcePath !== `knowledge/${entry.id}/source.md`) {
      issue(issues, 'knowledge', entry.sourcePath, '知识快照路径必须是 knowledge/<id>/source.md')
      continue
    }
    if (entry.metaPath !== `knowledge/${entry.id}/meta.json`) {
      issue(issues, 'knowledge', entry.metaPath, '知识元数据路径必须是 knowledge/<id>/meta.json')
      continue
    }
    if (entry.bytes > maxBytes) {
      issue(issues, 'knowledge', entry.sourcePath, '知识快照超过大小上限，已跳过', 'warning')
      allowed.add(entry.sourcePath)
      allowed.add(entry.metaPath)
      skipped.push({ kind: 'knowledge', name: entry.id, reason: '知识快照超过大小上限' })
      continue
    }
    const sourceFile = verifyFile(entry.sourcePath, entry.bytes, entry.contentHash, 'knowledge')
    if (!sourceFile) continue
    const metaFile = fileByRel.get(entry.metaPath)
    if (!metaFile) {
      allowed.add(entry.metaPath)
      issue(issues, 'knowledge', entry.metaPath, '知识元数据文件不存在')
      continue
    }
    allowed.add(entry.metaPath)
    let metaRaw: unknown
    try {
      metaRaw = JSON.parse(fs.readFileSync(metaFile.abs, 'utf8'))
    } catch {
      issue(issues, 'knowledge', entry.metaPath, 'meta.json 不是合法的 JSON')
      continue
    }
    const metaSource = isRecord(metaRaw) ? validSource(metaRaw['source']) : null
    if (
      !isRecord(metaRaw) ||
      metaRaw['id'] !== entry.id ||
      metaRaw['title'] !== entry.title ||
      metaRaw['contentHash'] !== entry.contentHash ||
      metaRaw['snapshotAt'] !== entry.snapshotAt ||
      !metaSource ||
      JSON.stringify(metaSource) !== JSON.stringify(entry.source) ||
      !Array.isArray(metaRaw['tags']) ||
      JSON.stringify(metaRaw['tags']) !== JSON.stringify(entry.tags)
    ) {
      issue(issues, 'knowledge', entry.metaPath, 'meta.json 与 context.json 不一致')
      continue
    }
    const content = fs.readFileSync(sourceFile.abs, 'utf8')
    if (content.includes('\u0000')) {
      issue(issues, 'knowledge', entry.sourcePath, '知识快照不是文本，已跳过', 'warning')
      skipped.push({ kind: 'knowledge', name: entry.id, reason: '知识快照不是文本' })
      continue
    }
    const meta: ContextBundleKnowledgeMeta = {
      id: entry.id,
      title: entry.title,
      source: entry.source,
      tags: [...entry.tags],
      snapshotAt: entry.snapshotAt,
      contentHash: entry.contentHash,
      chars: entry.chars,
      ...(entry.license ? { license: entry.license } : {})
    }
    knowledge.push({
      id: entry.id,
      title: entry.title,
      source: entry.source,
      tags: [...entry.tags],
      snapshotAt: entry.snapshotAt,
      contentHash: entry.contentHash,
      bytes: entry.bytes,
      ...(entry.license ? { license: entry.license } : {}),
      content,
      meta
    })
  }

  for (const entry of manifest.artifacts) {
    if (!entry.path.startsWith('artifacts/')) {
      issue(issues, 'artifact', entry.path, '成果路径必须在 artifacts/ 下')
      continue
    }
    if (entry.bytes > (options.maxArtifactBytes ?? CONTEXT_BUNDLE_LIMITS.maxArtifactBytes)) {
      issue(issues, 'artifact', entry.path, '成果文件超过大小上限，已跳过', 'warning')
      allowed.add(entry.path)
      skipped.push({
        kind: 'artifact',
        name: entry.path,
        reason: '成果文件超过大小上限'
      })
      continue
    }
    const file = verifyFile(entry.path, entry.bytes, entry.sha256, 'artifact')
    if (!file) continue
    artifacts.push({
      path: entry.path,
      relativePath: entry.path.slice('artifacts/'.length),
      bytes: entry.bytes,
      sha256: entry.sha256,
      data: fs.readFileSync(file.abs)
    })
  }

  for (const file of walk.files) {
    if (!allowed.has(file.rel)) unsupported.push(file.rel)
  }
  if (unsupported.length) {
    issue(
      issues,
      'bundle',
      '.',
      `有 ${unsupported.length} 个文件未被清单声明，已跳过（${unsupported.slice(0, 5).join('、')}${unsupported.length > 5 ? '…' : ''}）`,
      'warning'
    )
  }
  const totals = { files: computedFiles, bytes: computedBytes }
  if (
    manifest.totals.files !== totals.files ||
    manifest.totals.bytes !== totals.bytes
  ) {
    issue(
      issues,
      'bundle',
      CONTEXT_BUNDLE_MANIFEST,
      `totals 与包内实际文件不一致（清单 ${manifest.totals.files} 个 / ${manifest.totals.bytes} 字节，实际 ${totals.files} 个 / ${totals.bytes} 字节）`,
      'warning'
    )
  }

  const error = issues.find((item) => item.severity === 'error')
  if (error) {
    return {
      ...empty,
      manifest,
      issues,
      unsupported,
      skipped,
      totals,
      error: error.message
    }
  }
  return {
    ok: true,
    root,
    manifest,
    ...(instructions ? { instructions } : {}),
    skills,
    knowledge,
    artifacts,
    issues,
    unsupported,
    skipped,
    totals
  }
}

/* ---------------------------------------------------------- export build */

interface BuiltBundle {
  manifest: ContextBundleManifest
  issues: ContextBundleIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

function uniqueKnowledgeId(
  preferred: string | undefined,
  contentHash: string,
  used: Set<string>
): string | null {
  if (preferred !== undefined) {
    if (!SAFE_ID.test(preferred) || used.has(preferred)) return null
    return preferred
  }
  const base = `k-${contentHash.slice(0, 10)}`
  if (!used.has(base)) return base
  for (let index = 2; index < 1000; index++) {
    const candidate = `${base}-${index}`
    if (!used.has(candidate)) return candidate
  }
  return null
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function buildStage(stageDir: string, input: ContextBundleExportInput): BuiltBundle {
  const issues: ContextBundleIssue[] = []
  const skipped: string[] = []
  fs.mkdirSync(stageDir, { recursive: true })
  const manifest: ContextBundleManifest = {
    format: CONTEXT_BUNDLE_FORMAT,
    version: CONTEXT_BUNDLE_VERSION,
    createdAt:
      isFiniteNumber(input.createdAt) && input.createdAt > 0 ? input.createdAt : Date.now(),
    ...(input.generator && typeof input.generator.name === 'string'
      ? {
          generator: {
            name: input.generator.name,
            ...(typeof input.generator.version === 'string'
              ? { version: input.generator.version }
              : {})
          }
        }
      : {}),
    skills: [],
    knowledge: [],
    artifacts: [],
    totals: { files: 0, bytes: 0 }
  }

  if (typeof input.instructions === 'string' && input.instructions.trim()) {
    const buffer = Buffer.from(input.instructions, 'utf8')
    if (buffer.length > CONTEXT_BUNDLE_LIMITS.maxInstructionBytes) {
      issue(issues, 'instructions', 'AGENTS.md', '指令超过大小上限，已跳过', 'warning')
      skipped.push('AGENTS.md（超过大小上限）')
    } else {
      fs.writeFileSync(path.join(stageDir, 'AGENTS.md'), buffer)
      manifest.instructions = {
        path: 'AGENTS.md',
        sha256: sha256(buffer),
        bytes: buffer.length
      }
    }
  }

  const skillNames = new Set<string>()
  for (const skill of input.skills ?? []) {
    let dir: string
    try {
      dir = fs.realpathSync(path.resolve(skill.dir))
    } catch {
      issue(issues, 'skill', skill.dir, 'Skill 目录不存在或不可读，已跳过', 'warning')
      skipped.push(`Skill 目录不可读：${skill.dir}`)
      continue
    }
    const validation = validateAgentSkillDirectory(dir)
    if (!validation.ok || !validation.skill) {
      const reason = validation.errors.map((item) => item.message).join('；') || '校验失败'
      issue(issues, 'skill', dir, `Skill 校验失败，已跳过：${reason}`, 'warning')
      skipped.push(`Skill 无效：${path.basename(dir)}（${reason}）`)
      continue
    }
    const name = validation.skill.name
    if (skillNames.has(name)) {
      issue(issues, 'skill', dir, `同名 Skill「${name}」重复，已跳过`, 'warning')
      skipped.push(`Skill 重名：${name}`)
      continue
    }
    const walk = walkTree(dir, {
      maxFiles: CONTEXT_BUNDLE_LIMITS.maxSkillFiles,
      maxBytes: CONTEXT_BUNDLE_LIMITS.maxSkillBytes,
      maxDepth: CONTEXT_BUNDLE_LIMITS.maxDepth
    })
    if (!walk.ok) {
      issue(issues, 'skill', dir, `Skill 目录不可导出：${walk.error ?? '未知错误'}`, 'warning')
      skipped.push(`Skill「${name}」：${walk.error ?? '不可导出'}`)
      continue
    }
    if (walk.files.some((file) => !isSafeRelPath(file.rel))) {
      issue(issues, 'skill', dir, `Skill「${name}」包含不能安全写进包的文件名，已跳过`, 'warning')
      skipped.push(`Skill「${name}」包含不安全的文件名`)
      continue
    }
    skillNames.add(name)
    const files: ContextBundleManifestFile[] = []
    for (const file of walk.files) {
      const buffer = fs.readFileSync(file.abs)
      const target = path.join(stageDir, 'skills', name, ...file.rel.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, buffer)
      files.push({
        path: `skills/${name}/${file.rel}`,
        sha256: sha256(buffer),
        bytes: buffer.length
      })
    }
    manifest.skills.push({ name, path: `skills/${name}`, files })
  }

  const knowledgeIds = new Set<string>()
  for (const entry of input.knowledge ?? []) {
    if (typeof entry.content !== 'string' || !entry.content.trim()) {
      issue(issues, 'knowledge', entry.id ?? entry.title ?? '?', '知识正文为空，已跳过', 'warning')
      skipped.push(`知识正文为空：${entry.title ?? '?'}`)
      continue
    }
    const buffer = Buffer.from(entry.content, 'utf8')
    if (buffer.length > CONTEXT_BUNDLE_LIMITS.maxKnowledgeBytes) {
      issue(
        issues,
        'knowledge',
        entry.id ?? entry.title ?? '?',
        '知识快照超过大小上限，已跳过',
        'warning'
      )
      skipped.push(`知识快照超过大小上限：${entry.title ?? '?'}`)
      continue
    }
    if (buffer.includes(0)) {
      issue(issues, 'knowledge', entry.id ?? entry.title ?? '?', '知识正文包含二进制内容，已跳过', 'warning')
      skipped.push(`知识正文不是文本：${entry.title ?? '?'}`)
      continue
    }
    const contentHash = sha256(buffer)
    if (entry.contentHash && entry.contentHash !== contentHash) {
      issue(
        issues,
        'knowledge',
        entry.id ?? entry.title ?? '?',
        '知识正文哈希与声明的快照哈希不一致，已跳过',
        'warning'
      )
      skipped.push(`知识哈希不一致：${entry.title ?? '?'}`)
      continue
    }
    const id = uniqueKnowledgeId(entry.id, contentHash, knowledgeIds)
    if (!id) {
      issue(issues, 'knowledge', entry.id ?? entry.title ?? '?', '知识 id 不合法或重复，已跳过', 'warning')
      skipped.push(`知识 id 不合法或重复：${entry.id ?? entry.title ?? '?'}`)
      continue
    }
    const source = entry.source === undefined ? { kind: 'text' as const } : validSource(entry.source)
    if (!source) {
      issue(issues, 'knowledge', entry.id ?? entry.title ?? '?', '知识来源字段不合法，已跳过', 'warning')
      skipped.push(`知识来源不合法：${entry.title ?? '?'}`)
      continue
    }
    const tags = Array.isArray(entry.tags)
      ? entry.tags
          .filter((tag): tag is string => typeof tag === 'string')
          .map((tag) => tag.trim())
          .filter(Boolean)
          .slice(0, 12)
      : []
    const snapshotAt =
      isFiniteNumber(entry.snapshotAt) && entry.snapshotAt > 0 ? entry.snapshotAt : manifest.createdAt
    const title = (typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : '未命名资料').slice(0, 240)
    const license =
      typeof entry.license === 'string' && entry.license.trim() ? entry.license.trim().slice(0, 200) : undefined
    const meta: ContextBundleKnowledgeMeta = {
      id,
      title,
      source,
      tags,
      snapshotAt,
      contentHash,
      chars: entry.content.length,
      ...(license ? { license } : {})
    }
    knowledgeIds.add(id)
    const dir = path.join(stageDir, 'knowledge', id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'source.md'), buffer)
    writeJson(path.join(dir, 'meta.json'), meta)
    manifest.knowledge.push({
      ...meta,
      bytes: buffer.length,
      sourcePath: `knowledge/${id}/source.md`,
      metaPath: `knowledge/${id}/meta.json`
    })
  }

  const artifactPaths = new Set<string>()
  if ((input.artifacts ?? []).length > CONTEXT_BUNDLE_LIMITS.maxArtifacts) {
    issue(
      issues,
      'artifact',
      'artifacts',
      `成果文件数量超过上限 ${CONTEXT_BUNDLE_LIMITS.maxArtifacts}，超出部分已跳过`,
      'warning'
    )
  }
  for (const [index, artifact] of (input.artifacts ?? []).entries()) {
    if (index >= CONTEXT_BUNDLE_LIMITS.maxArtifacts) {
      skipped.push(`成果超过数量上限：${artifact.path}`)
      continue
    }
    if (!isSafeRelPath(artifact.path)) {
      issue(issues, 'artifact', String(artifact.path), '成果路径不合法，已跳过', 'warning')
      skipped.push(`成果路径不合法：${String(artifact.path)}`)
      continue
    }
    if (artifactPaths.has(artifact.path)) {
      issue(issues, 'artifact', artifact.path, '成果路径重复，已跳过', 'warning')
      skipped.push(`成果路径重复：${artifact.path}`)
      continue
    }
    let data: Buffer | null = null
    try {
      if (artifact.data !== undefined) {
        data = typeof artifact.data === 'string' ? Buffer.from(artifact.data, 'utf8') : Buffer.from(artifact.data)
      } else if (typeof artifact.sourcePath === 'string') {
        const stat = fs.lstatSync(artifact.sourcePath)
        if (stat.isSymbolicLink()) throw new Error('不能是符号链接')
        if (!stat.isFile()) throw new Error('不是普通文件')
        data = fs.readFileSync(artifact.sourcePath)
      } else {
        throw new Error('缺少 data 或 sourcePath')
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      issue(issues, 'artifact', artifact.path, `成果文件不可读取：${reason}`, 'warning')
      skipped.push(`成果不可读取：${artifact.path}（${reason}）`)
      continue
    }
    if (data.length > CONTEXT_BUNDLE_LIMITS.maxArtifactBytes) {
      issue(issues, 'artifact', artifact.path, '成果文件超过大小上限，已跳过', 'warning')
      skipped.push(`成果超过大小上限：${artifact.path}`)
      continue
    }
    artifactPaths.add(artifact.path)
    const target = path.join(stageDir, 'artifacts', ...artifact.path.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
    manifest.artifacts.push({
      path: `artifacts/${artifact.path}`,
      bytes: data.length,
      sha256: sha256(data)
    })
  }

  const built = walkTree(stageDir, {
    maxFiles: CONTEXT_BUNDLE_LIMITS.maxFiles,
    maxBytes: CONTEXT_BUNDLE_LIMITS.maxTotalBytes,
    maxDepth: CONTEXT_BUNDLE_LIMITS.maxDepth
  })
  if (!built.ok) {
    return {
      manifest,
      issues,
      skipped,
      sensitive: [],
      error: built.error ?? '导出内容超过大小上限'
    }
  }
  manifest.totals = { files: built.files.length, bytes: built.totalBytes }

  const sensitive: ContextBundleSecretFinding[] = []
  for (const file of built.files) {
    try {
      const buffer = fs.readFileSync(file.abs)
      if (buffer.includes(0)) continue
      if (buffer.length > 4 * 1024 * 1024) {
        sensitive.push({
          path: file.rel,
          rule: 'unscanned-large-file',
          preview: '文件超过 4MB，未扫描敏感信息；继续导出需要显式确认'
        })
        continue
      }
      sensitive.push(...scanContextBundleText(buffer.toString('utf8'), file.rel))
    } catch {
      /* 扫描失败不阻断，写包时会再读一次 */
    }
  }

  writeJson(path.join(stageDir, CONTEXT_BUNDLE_MANIFEST), manifest)
  return { manifest, issues, skipped, sensitive }
}

/** 只读导出预览：在系统临时目录里按规定布局构建一次，返回将写入的文件、哈希与敏感扫描结果。 */
export function previewContextBundleExport(
  input: ContextBundleExportInput
): ContextBundleExportPreview {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiliao-context-preview-'))
  const stage = path.join(parent, 'bundle')
  try {
    const built = buildStage(stage, input)
    if (built.error) {
      return {
        ok: false,
        files: [],
        manifest: built.manifest,
        totals: built.manifest.totals,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: built.error
      }
    }
    const walk = walkTree(stage, {
      maxFiles: CONTEXT_BUNDLE_LIMITS.maxFiles,
      maxBytes: CONTEXT_BUNDLE_LIMITS.maxTotalBytes,
      maxDepth: CONTEXT_BUNDLE_LIMITS.maxDepth
    })
    const files = walk.files
      .filter((file) => file.rel !== CONTEXT_BUNDLE_MANIFEST)
      .map((file) => ({ path: file.rel, bytes: file.bytes }))
    const error = built.issues.find((item) => item.severity === 'error')
    return {
      ok: !error,
      files,
      manifest: built.manifest,
      totals: built.manifest.totals,
      issues: built.issues,
      skipped: built.skipped,
      sensitive: built.sensitive,
      ...(error ? { error: error.message } : {})
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
}

/**
 * 把白名单输入写成 Context Bundle v1 目录。
 * 默认不覆盖已有非空目录；检测到敏感信息时默认拒绝，需先展示 findings 再用 allowSensitive 明确继续。
 * 先在目标父目录的临时目录完成，全部成功后再原子换入。
 */
export function writeContextBundle(
  targetDir: string,
  input: ContextBundleExportInput,
  options: ContextBundleWriteOptions = {}
): ContextBundleWriteResult {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    return { ok: false, issues: [], skipped: [], sensitive: [], error: '没有指定导出目录' }
  }
  const target = path.resolve(targetDir)
  let targetExists = false
  let targetEmpty = true
  try {
    const stat = fs.statSync(target)
    targetExists = true
    if (!stat.isDirectory()) {
      return { ok: false, issues: [], skipped: [], sensitive: [], error: '目标路径不是目录' }
    }
    targetEmpty = fs.readdirSync(target).length === 0
  } catch {
    /* 目标不存在 */
  }
  if (targetExists && !targetEmpty && !options.overwrite) {
    return {
      ok: false,
      issues: [],
      skipped: [],
      sensitive: [],
      error: '目标目录已存在且非空；默认不覆盖，请选择空目录或明确允许替换'
    }
  }

  const parent = path.dirname(target)
  let stage: string
  try {
    fs.mkdirSync(parent, { recursive: true })
    stage = fs.mkdtempSync(path.join(parent, '.zhiliao-context-bundle-'))
  } catch (err) {
    return {
      ok: false,
      issues: [],
      skipped: [],
      sensitive: [],
      error: err instanceof Error ? err.message : String(err)
    }
  }
  try {
    const built = buildStage(stage, input)
    if (built.error) {
      return {
        ok: false,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: built.error
      }
    }
    if (
      !built.manifest.instructions &&
      built.manifest.skills.length === 0 &&
      built.manifest.knowledge.length === 0 &&
      built.manifest.artifacts.length === 0
    ) {
      return {
        ok: false,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: '没有可导出的内容（指令、Skills、知识、成果均为空或全部被跳过）'
      }
    }
    const fatal = built.issues.find((item) => item.severity === 'error')
    if (fatal) {
      return {
        ok: false,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: fatal.message
      }
    }
    if (built.sensitive.length && !options.allowSensitive) {
      return {
        ok: false,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: `检测到 ${built.sensitive.length} 处可能的敏感信息，已停止导出；请先核对后再明确允许`
      }
    }

    let backup: string | null = null
    if (targetExists) {
      if (targetEmpty) {
        fs.rmdirSync(target)
      } else {
        backup = `${target}.backup-${Date.now()}`
        fs.renameSync(target, backup)
      }
    }
    try {
      fs.renameSync(stage, target)
    } catch (err) {
      if (backup) {
        try {
          fs.renameSync(backup, target)
        } catch {
          /* ignore restore failure */
        }
      }
      throw err
    }
    if (backup) {
      try {
        fs.rmSync(backup, { recursive: true, force: true })
      } catch {
        /* 备份清理失败不影响导出 */
      }
    }
    return {
      ok: true,
      root: target,
      manifest: built.manifest,
      issues: built.issues,
      skipped: built.skipped,
      sensitive: built.sensitive
    }
  } catch (err) {
    return {
      ok: false,
      issues: [],
      skipped: [],
      sensitive: [],
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    try {
      fs.rmSync(stage, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------ link rewrite */

export interface ContextBundleLinkTarget {
  /** 导出前文档里引用的绝对路径（或工作区相对路径）。 */
  path: string
  /** 包内目标路径，相对包根，例如 artifacts/report.pdf。 */
  bundlePath: string
  /** 可选：优先使用的外部来源 URL。 */
  sourceUrl?: string
}

export interface ContextBundleRewriteOptions {
  /** 当前文档相对包根的位置，例如 knowledge/k1/source.md；省略按包根计算。 */
  from?: string
  links: ContextBundleLinkTarget[]
  workspaceRoot?: string
  /** 若提供：包内目标不存在时记为待解决链接，不改写。 */
  exists?: (bundlePath: string) => boolean
}

export interface ContextBundleRewriteResult {
  text: string
  unresolved: Array<{ target: string; reason: string }>
  rewritten: number
}

function splitSuffix(target: string): { bare: string; suffix: string } {
  const hash = target.indexOf('#')
  const query = target.indexOf('?')
  const candidates = [hash, query].filter((value) => value >= 0)
  if (!candidates.length) return { bare: target, suffix: '' }
  const index = Math.min(...candidates)
  return { bare: target.slice(0, index), suffix: target.slice(index) }
}

function relativeBundleLink(fromDir: string, bundlePath: string): string {
  const rel = path.posix.relative(fromDir === '.' ? '' : fromDir, bundlePath)
  return rel || path.posix.basename(bundlePath)
}

/**
 * 把文档里的本地绝对路径 Markdown 链接改写成包内相对路径（或源 URL）。
 * 不修改代码块 / 行内代码；映射不到或越出包根的链接保留原样并记入 unresolved，
 * 不静默伪造目标。
 */
export function rewriteContextBundleLinks(
  text: string,
  options: ContextBundleRewriteOptions
): ContextBundleRewriteResult {
  const from = typeof options.from === 'string' ? options.from.replace(/^\.\//, '') : ''
  const fromDir = from.includes('/') ? path.posix.dirname(from) : '.'
  const map = new Map<string, ContextBundleLinkTarget>()
  for (const link of options.links ?? []) {
    try {
      map.set(path.resolve(options.workspaceRoot ?? '', link.path), link)
    } catch {
      /* ignore invalid path */
    }
  }
  const unresolved: Array<{ target: string; reason: string }> = []
  const seen = new Set<string>()
  const note = (target: string, reason: string): void => {
    const key = `${target}\u0000${reason}`
    if (seen.has(key)) return
    seen.add(key)
    unresolved.push({ target, reason })
  }
  let rewritten = 0

  const rewritePart = (part: string): string =>
    part.replace(
      /(!?\[[^\]]*\]\(\s*)(<[^>]*>|[^)\s]+)(\s*(?:"[^"]*"|'[^']*'|\([^)]*\))?\s*\))/g,
      (whole, head: string, rawTarget: string, tail: string) => {
        const bracketed = rawTarget.startsWith('<') && rawTarget.endsWith('>')
        const target = bracketed ? rawTarget.slice(1, -1) : rawTarget
        if (
          /^(?:https?:|mailto:|tel:|data:|#)/i.test(target) ||
          target.startsWith('//') ||
          target === ''
        ) {
          return whole
        }
        const { bare, suffix } = splitSuffix(target)
        if (!bare) return whole
        const isAbsolute = bare.startsWith('/') || /^[A-Za-z]:[\\/]/.test(bare)
        if (!isAbsolute) {
          const normalized = path.posix.normalize(
            fromDir === '.' ? bare : path.posix.join(fromDir, bare)
          )
          if (normalized === '..' || normalized.startsWith('../')) {
            note(target, '相对链接越出包根')
            return whole
          }
          if (options.exists && !options.exists(normalized)) {
            note(target, '目标不在包内')
            return whole
          }
          return whole
        }
        let decoded = bare
        try {
          decoded = decodeURIComponent(bare)
        } catch {
          /* keep raw */
        }
        const linked = map.get(path.resolve(bare)) ?? map.get(path.resolve(decoded))
        if (!linked) {
          note(target, '链接指向绝对路径，但不在可导出文件中')
          return whole
        }
        let replacement: string
        if (linked.sourceUrl) {
          replacement = linked.sourceUrl
        } else {
          if (options.exists && !options.exists(linked.bundlePath)) {
            note(target, '映射目标不在包内')
            return whole
          }
          if (!isSafeRelPath(linked.bundlePath)) {
            note(target, '映射目标路径不合法')
            return whole
          }
          replacement = relativeBundleLink(fromDir, linked.bundlePath)
        }
        rewritten++
        const wrapped = /[\s()<>]/.test(replacement) || bracketed ? `<${replacement}${suffix}>` : replacement + suffix
        return `${head}${wrapped}${tail}`
      }
    )

  let fence: { marker: string; length: number } | null = null
  const out: string[] = []
  for (const line of text.split('\n')) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (!fence && fenceMatch) {
      const marker = fenceMatch[1]![0]!
      const info = fenceMatch[2] ?? ''
      // CommonMark：反引号围栏的 info string 里不能含反引号。
      if (marker !== '`' || !info.includes('`')) {
        fence = { marker, length: fenceMatch[1]!.length }
        out.push(line)
        continue
      }
    } else if (fence && fenceMatch) {
      const marker = fenceMatch[1]![0]!
      const closing = fenceMatch[2] ?? ''
      // 关闭围栏必须同字符、长度不短于开启围栏，且后面只有空白；
      // 否则像四反引号块里展示三反引号示例时会把代码块提前结束。
      if (marker === fence.marker && fenceMatch[1]!.length >= fence.length && closing.trim() === '') {
        fence = null
      }
      out.push(line)
      continue
    }
    if (fence) {
      out.push(line)
      continue
    }
    // 保护行内代码：只在非代码片段里改写链接。
    const pieces = line.split(/(`+[^`]*`+)/g)
    out.push(pieces.map((piece) => (piece.startsWith('`') ? piece : rewritePart(piece))).join(''))
  }
  return { text: out.join('\n'), unresolved, rewritten }
}
