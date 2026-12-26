/**
 * Agent Plugins 1.1.0 标准导出（只写标准布局：plugin.json + skills/ + mcp.json）。
 *
 * 导出只接受已经按 Agent Skills 校验过的目录和标准的 MCP Server 配置；
 * 知了宿主的配置、授权记录和 hooks 授权不在这里生成。调用方应在传入前
 * 完成宿主到标准字段的映射，并去掉凭证。
 *
 * 和 Context Bundle v1 一样：预览在临时目录构建；写目标时默认不覆盖非空目录；
 * 先在目标父目录的临时目录构建并校验，再原子换入。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PLUGIN_MANIFEST_SCHEMA,
  PLUGIN_MCP_SCHEMA,
  parseAgentPluginManifest,
  parseAgentPluginMcp,
  readAgentPlugin,
  type AgentPluginIssue,
  type AgentPluginManifest,
  type AgentPluginServer
} from './agent-plugins.js'
import { validateAgentSkillDirectory } from './agent-skills.js'
import {
  scanContextBundleSecrets,
  type ContextBundleSecretFinding
} from './context-bundle.js'

export const AGENT_PLUGIN_EXPORT_LIMITS = {
  maxFiles: 2000,
  maxTotalBytes: 100 * 1024 * 1024,
  maxDepth: 12,
  maxSkillFiles: 500,
  maxSkillBytes: 20 * 1024 * 1024
} as const

export interface AgentPluginExportManifestInput {
  name: string
  version?: string
  displayName?: string
  description?: string
  author?: { name?: string; email?: string; url?: string }
  homepage?: string
  repository?: string
  license?: string
  privacyPolicyUrl?: string
  termsOfServiceUrl?: string
  keywords?: string[]
  extensions?: Record<string, unknown>
}

export interface AgentPluginExportSkill {
  /** 带 SKILL.md 的 Agent Skills 目录；必须能通过 validateAgentSkillDirectory。 */
  dir: string
}

export interface AgentPluginExportStdioServer {
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  extensions?: Record<string, unknown>
}

export interface AgentPluginExportHttpServer {
  type: 'streamable-http'
  url: string
  headers?: Record<string, string>
  extensions?: Record<string, unknown>
}

export type AgentPluginExportMcpServer =
  | AgentPluginExportStdioServer
  | AgentPluginExportHttpServer

export interface AgentPluginExportInput {
  manifest: AgentPluginExportManifestInput
  skills?: AgentPluginExportSkill[]
  /** key 是 mcp.json 的 Server 名，value 只放 Agent Plugins 标准字段。 */
  mcpServers?: Record<string, AgentPluginExportMcpServer>
}

export interface AgentPluginExportPreview {
  ok: boolean
  files: Array<{ path: string; bytes: number }>
  totals: { files: number; bytes: number }
  manifest?: AgentPluginManifest
  skills: string[]
  mcpServers: string[]
  issues: AgentPluginIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

export interface AgentPluginExportWriteOptions {
  /** 目标目录非空时是否允许替换（默认 false，冲突不覆盖）。 */
  overwrite?: boolean
  /** 已展示 / 确认敏感信息后仍继续导出（默认 false）。 */
  allowSensitive?: boolean
}

export interface AgentPluginExportWriteResult {
  ok: boolean
  root?: string
  files: Array<{ path: string; bytes: number }>
  totals: { files: number; bytes: number }
  manifest?: AgentPluginManifest
  skills: string[]
  mcpServers: string[]
  issues: AgentPluginIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

interface WalkFile {
  rel: string
  abs: string
  bytes: number
}

interface WalkResult {
  ok: boolean
  files: WalkFile[]
  totalBytes: number
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('\\')) return false
  const parts = rel.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

function walkTree(
  root: string,
  limits: { maxFiles: number; maxBytes: number; maxDepth: number }
): WalkResult {
  const files: WalkFile[] = []
  let totalBytes = 0
  let realRoot: string
  try {
    realRoot = fs.realpathSync(root)
    if (!fs.statSync(realRoot).isDirectory()) {
      return { ok: false, files, totalBytes, error: '不是目录' }
    }
  } catch {
    return { ok: false, files, totalBytes, error: '目录不存在或不可读' }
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
  if (error) return { ok: false, files, totalBytes, error }
  return { ok: true, files, totalBytes }
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function manifestObject(input: AgentPluginExportManifestInput): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    $schema: PLUGIN_MANIFEST_SCHEMA,
    name: input.name
  }
  const stringFields = [
    'version',
    'displayName',
    'description',
    'homepage',
    'repository',
    'license',
    'privacyPolicyUrl',
    'termsOfServiceUrl'
  ] as const
  for (const field of stringFields) {
    const value = input[field]
    if (value !== undefined) raw[field] = value
  }
  if (input.author !== undefined) raw['author'] = input.author
  if (input.keywords !== undefined) raw['keywords'] = input.keywords
  if (input.extensions !== undefined) raw['extensions'] = input.extensions
  return raw
}

function serverToJson(server: AgentPluginServer): Record<string, unknown> {
  if (server.type === 'stdio') {
    return {
      type: 'stdio',
      command: server.command,
      ...(server.args.length ? { args: [...server.args] } : {}),
      ...(Object.keys(server.env).length ? { env: { ...server.env } } : {}),
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.extensions ? { extensions: server.extensions } : {})
    }
  }
  return {
    type: server.type,
    url: server.url,
    ...(Object.keys(server.headers).length ? { headers: { ...server.headers } } : {}),
    ...(server.extensions ? { extensions: server.extensions } : {})
  }
}

interface BuildResult {
  files: Array<{ path: string; bytes: number }>
  totals: { files: number; bytes: number }
  manifest?: AgentPluginManifest
  skills: string[]
  mcpServers: string[]
  issues: AgentPluginIssue[]
  skipped: string[]
  sensitive: ContextBundleSecretFinding[]
  error?: string
}

function buildStage(stageDir: string, input: AgentPluginExportInput): BuildResult {
  const issues: AgentPluginIssue[] = []
  const skipped: string[] = []
  const skills: string[] = []
  const mcpServers: string[] = []
  const manifestInput = isRecord(input.manifest)
    ? (input.manifest as unknown as AgentPluginExportManifestInput)
    : ({ name: '' } as AgentPluginExportManifestInput)
  const parsedManifest = parseAgentPluginManifest(manifestObject(manifestInput))
  issues.push(...parsedManifest.issues, ...parsedManifest.warnings)
  if (!parsedManifest.manifest) {
    const message = parsedManifest.issues.find((item) => item.severity === 'error')?.message
    return {
      files: [],
      totals: { files: 0, bytes: 0 },
      skills,
      mcpServers,
      issues,
      skipped,
      sensitive: [],
      error: message ?? 'plugin.json 未通过 Agent Plugins 校验'
    }
  }
  writeJson(path.join(stageDir, 'plugin.json'), manifestObject(manifestInput))

  let totalFiles = 0
  let totalBytes = 0
  const seenSkills = new Set<string>()
  for (const skill of Array.isArray(input.skills) ? input.skills : []) {
    if (!skill || typeof skill.dir !== 'string' || !skill.dir.trim()) {
      skipped.push('Skill 目录为空')
      continue
    }
    let dir: string
    try {
      dir = fs.realpathSync(path.resolve(skill.dir))
    } catch {
      skipped.push(`Skill 目录不可读：${skill.dir}`)
      continue
    }
    const validation = validateAgentSkillDirectory(dir)
    if (!validation.ok || !validation.skill) {
      const reason = validation.errors.map((item) => item.message).join('；') || '校验失败'
      skipped.push(`Skill 无效：${path.basename(dir)}（${reason}）`)
      continue
    }
    const name = validation.skill.name
    if (seenSkills.has(name)) {
      skipped.push(`Skill 重名：${name}`)
      continue
    }
    const walked = walkTree(dir, {
      maxFiles: AGENT_PLUGIN_EXPORT_LIMITS.maxSkillFiles,
      maxBytes: AGENT_PLUGIN_EXPORT_LIMITS.maxSkillBytes,
      maxDepth: AGENT_PLUGIN_EXPORT_LIMITS.maxDepth
    })
    if (!walked.ok) {
      skipped.push(`Skill「${name}」不可导出：${walked.error ?? '未知错误'}`)
      continue
    }
    if (walked.files.some((file) => !isSafeRelPath(file.rel))) {
      skipped.push(`Skill「${name}」包含不安全的文件名`)
      continue
    }
    if (
      totalFiles + walked.files.length > AGENT_PLUGIN_EXPORT_LIMITS.maxFiles ||
      totalBytes + walked.totalBytes > AGENT_PLUGIN_EXPORT_LIMITS.maxTotalBytes
    ) {
      skipped.push(`Skill「${name}」超过导出的文件数 / 大小上限`)
      continue
    }
    seenSkills.add(name)
    skills.push(name)
    totalFiles += walked.files.length
    totalBytes += walked.totalBytes
    for (const file of walked.files) {
      const target = path.join(stageDir, 'skills', name, ...file.rel.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const data = fs.readFileSync(file.abs)
      fs.writeFileSync(target, data)
      try {
        fs.chmodSync(target, fs.statSync(file.abs).mode & 0o777)
      } catch {
        /* 权限位保留失败不影响内容导出 */
      }
    }
  }

  const rawServers = isRecord(input.mcpServers) ? input.mcpServers : {}
  if (Object.keys(rawServers).length > 0) {
    const parsed = parseAgentPluginMcp(
      {
        $schema: PLUGIN_MCP_SCHEMA,
        mcpServers: rawServers
      },
      {
        pluginRoot: stageDir,
        pluginData: path.join(stageDir, '.plugin-data')
      }
    )
    for (const item of parsed.warnings) issues.push(item)
    const validNames = new Set(parsed.servers.map((server) => server.name))
    for (const name of Object.keys(rawServers)) {
      if (!validNames.has(name)) {
        const reasons = parsed.issues
          .filter((item) => item.path === `mcp.json#${name}`)
          .map((item) => item.message)
        skipped.push(`MCP Server「${name}」未通过 Agent Plugins 校验：${reasons.join('；') || '无效配置'}`)
      }
    }
    for (const issue of parsed.issues) {
      const serverName = issue.path.startsWith('mcp.json#') ? issue.path.slice('mcp.json#'.length) : null
      if (serverName && validNames.has(serverName)) continue
      if (issue.severity === 'error' && serverName) {
        issues.push({ ...issue, severity: 'warning' })
      } else {
        issues.push(issue)
      }
    }
    if (parsed.servers.length) {
      const out: Record<string, unknown> = {}
      for (const server of parsed.servers) {
        mcpServers.push(server.name)
        out[server.name] = serverToJson(server)
      }
      writeJson(path.join(stageDir, 'mcp.json'), {
        $schema: PLUGIN_MCP_SCHEMA,
        mcpServers: out
      })
    }
  }

  if (!skills.length && !mcpServers.length) {
    return {
      files: [],
      totals: { files: 0, bytes: 0 },
      manifest: parsedManifest.manifest,
      skills,
      mcpServers,
      issues,
      skipped,
      sensitive: [],
      error: '没有可导出的内容（Skills、MCP Server 均为空或全部被跳过）'
    }
  }

  const read = readAgentPlugin(stageDir)
  if (!read.accepted) {
    return {
      files: [],
      totals: { files: 0, bytes: 0 },
      manifest: parsedManifest.manifest,
      skills,
      mcpServers,
      issues,
      skipped,
      sensitive: [],
      error: read.issues.find((item) => item.severity === 'error')?.message ?? '导出的包未通过 Agent Plugins 校验'
    }
  }

  const walked = walkTree(stageDir, {
    maxFiles: AGENT_PLUGIN_EXPORT_LIMITS.maxFiles,
    maxBytes: AGENT_PLUGIN_EXPORT_LIMITS.maxTotalBytes,
    maxDepth: AGENT_PLUGIN_EXPORT_LIMITS.maxDepth
  })
  if (!walked.ok) {
    return {
      files: [],
      totals: { files: 0, bytes: 0 },
      manifest: parsedManifest.manifest,
      skills,
      mcpServers,
      issues,
      skipped,
      sensitive: [],
      error: walked.error ?? '导出目录不可读'
    }
  }
  const files = walked.files.map((file) => ({ path: file.rel, bytes: file.bytes }))
  const entries = walked.files.map((file) => ({
    path: file.rel,
    data: fs.readFileSync(file.abs)
  }))
  const sensitive = scanContextBundleSecrets(entries)
  return {
    files,
    totals: { files: files.length, bytes: walked.totalBytes },
    manifest: parsedManifest.manifest,
    skills,
    mcpServers,
    issues,
    skipped,
    sensitive
  }
}

/** 只读导出预览：在系统临时目录构建一次并校验。 */
export function previewAgentPluginExport(input: AgentPluginExportInput): AgentPluginExportPreview {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiliao-agent-plugin-preview-'))
  const stage = path.join(parent, 'plugin')
  try {
    fs.mkdirSync(stage)
    const built = buildStage(stage, input)
    const hasError = Boolean(built.error) || built.issues.some((item) => item.severity === 'error')
    return {
      ok: !hasError,
      files: built.files,
      totals: built.totals,
      ...(built.manifest ? { manifest: built.manifest } : {}),
      skills: built.skills,
      mcpServers: built.mcpServers,
      issues: built.issues,
      skipped: built.skipped,
      sensitive: built.sensitive,
      ...(built.error ? { error: built.error } : {})
    }
  } finally {
    try {
      fs.rmSync(parent, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/**
 * 写出 Agent Plugins 1.1.0 目录。
 * 默认不覆盖已有非空目录；检测到敏感信息时默认拒绝，需先展示 findings 再用 allowSensitive 明确继续。
 */
export function writeAgentPluginExport(
  targetDir: string,
  input: AgentPluginExportInput,
  options: AgentPluginExportWriteOptions = {}
): AgentPluginExportWriteResult {
  const empty = {
    ok: false,
    files: [] as Array<{ path: string; bytes: number }>,
    totals: { files: 0, bytes: 0 },
    skills: [] as string[],
    mcpServers: [] as string[],
    issues: [] as AgentPluginIssue[],
    skipped: [] as string[],
    sensitive: [] as ContextBundleSecretFinding[]
  }
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    return { ...empty, error: '没有指定导出目录' }
  }
  const target = path.resolve(targetDir)
  let targetExists = false
  let targetEmpty = true
  try {
    const stat = fs.statSync(target)
    targetExists = true
    if (!stat.isDirectory()) return { ...empty, error: '目标路径不是目录' }
    targetEmpty = fs.readdirSync(target).length === 0
  } catch {
    /* 目标不存在 */
  }
  if (targetExists && !targetEmpty && !options.overwrite) {
    return {
      ...empty,
      error: '目标目录已存在且非空；默认不覆盖，请选择空目录或明确允许替换'
    }
  }

  const parent = path.dirname(target)
  let stage: string
  try {
    fs.mkdirSync(parent, { recursive: true })
    stage = fs.mkdtempSync(path.join(parent, '.zhiliao-agent-plugin-'))
  } catch (err) {
    return {
      ...empty,
      error: err instanceof Error ? err.message : String(err)
    }
  }
  try {
    const built = buildStage(stage, input)
    if (built.error) {
      return {
        ...empty,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: built.error
      }
    }
    const fatal = built.issues.find((item) => item.severity === 'error')
    if (fatal) {
      return {
        ...empty,
        issues: built.issues,
        skipped: built.skipped,
        sensitive: built.sensitive,
        error: fatal.message
      }
    }
    if (built.sensitive.length && !options.allowSensitive) {
      return {
        ...empty,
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
      files: built.files,
      totals: built.totals,
      ...(built.manifest ? { manifest: built.manifest } : {}),
      skills: built.skills,
      mcpServers: built.mcpServers,
      issues: built.issues,
      skipped: built.skipped,
      sensitive: built.sensitive
    }
  } catch (err) {
    return {
      ...empty,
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
