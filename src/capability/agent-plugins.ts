/**
 * Agent Plugins 1.1.0 只读解析与预览（不安装、不执行）。
 *
 * 固定位置：plugin.json / skills/ / mcp.json / hooks.json。
 * 本版支持 Skills 与 MCP；hooks 这里只做存在性报告。执行由桌面端受控子集
 * （agent-plugin-hooks / hook-runtime）在用户逐项授权后进行；不碰此处的预览。
 * 所有校验用本地固定规则，不联网拉 schema。
 *
 * 注意：解析结果是“可移植声明”，不是知了运行时对象。宿主需要把它映射成
 * 自己的安装记录 / MCP 配置（默认停用），再交给能力目录与 Resolver。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  validateAgentSkillDirectory,
  type AgentSkillValidation
} from './agent-skills.js'

export const AGENT_PLUGINS_VERSION = '1.1.0'
export const PLUGIN_MANIFEST_SCHEMA =
  'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
export const PLUGIN_MCP_SCHEMA =
  'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json'

export type PluginComponentScope = 'plugin' | 'skill' | 'mcp' | 'hooks' | 'component'

export interface AgentPluginIssue {
  scope: PluginComponentScope
  path: string
  message: string
  severity: 'error' | 'warning'
}

export interface AgentPluginManifest {
  schema: string
  name: string
  displayName?: string
  version?: string
  description?: string
  author?: { name?: string; email?: string; url?: string }
  homepage?: string
  repository?: string
  license?: string
  privacyPolicyUrl?: string
  termsOfServiceUrl?: string
  keywords?: string[]
  extensions?: Record<string, unknown>
  /** 规范要求：未知顶层字段报告并忽略，不赋予语义。 */
  unknownFields: string[]
}

export interface AgentPluginStdioServer {
  name: string
  type: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  extensions?: Record<string, unknown>
}

export interface AgentPluginHttpServer {
  name: string
  type: 'streamable-http' | 'sse'
  url: string
  headers: Record<string, string>
  extensions?: Record<string, unknown>
}

export type AgentPluginServer = AgentPluginStdioServer | AgentPluginHttpServer

export interface AgentPluginSkillPreview {
  /** skills/<目录名> 的目录名。 */
  directoryName: string
  /** 相对插件根的 SKILL.md 路径（POSIX）。 */
  path: string
  validation: AgentSkillValidation
}

export interface AgentPluginPreview {
  /** 插件清单是否通过校验；false = 拒绝整个插件。 */
  accepted: boolean
  root: string
  manifest?: AgentPluginManifest
  skills: AgentPluginSkillPreview[]
  mcpServers: AgentPluginServer[]
  hooks: { present: boolean; supported: false; message?: string }
  /** 组件级失败（不影响其它组件，但要在预览里如实展示）。 */
  issues: AgentPluginIssue[]
  warnings: AgentPluginIssue[]
  /** 不支持 / 未纳入的组件说明。 */
  unsupported: string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((v) => typeof v === 'string')
}

const MANIFEST_STRING_FIELDS = [
  'displayName',
  'version',
  'description',
  'homepage',
  'repository',
  'license',
  'privacyPolicyUrl',
  'termsOfServiceUrl'
] as const

export function validatePluginName(name: string): string | null {
  if (name.length < 1 || name.length > 64) return '插件名长度必须在 1–64 之间'
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name)) {
    return '插件名只能用小写字母、数字、连字符和点，且首尾必须是字母或数字'
  }
  if (name.includes('--') || name.includes('..')) return '插件名不能包含连续的 -- 或 ..'
  return null
}

/**
 * 校验 plugin.json 对象。返回 errors 非空即拒绝插件（未知顶层字段只是 warning）。
 */
export function parseAgentPluginManifest(raw: unknown): {
  manifest?: AgentPluginManifest
  issues: AgentPluginIssue[]
  warnings: AgentPluginIssue[]
} {
  const issues: AgentPluginIssue[] = []
  const warnings: AgentPluginIssue[] = []
  const fail = (message: string): never => {
    issues.push({ scope: 'plugin', path: 'plugin.json', message, severity: 'error' })
    throw new Error(message)
  }
  try {
    if (!isObject(raw)) fail('plugin.json 必须是 JSON 对象')
    const obj = raw as Record<string, unknown>
    if (obj['$schema'] !== PLUGIN_MANIFEST_SCHEMA) {
      fail(`不支持的 $schema（本客户端固定支持 ${PLUGIN_MANIFEST_SCHEMA}）`)
    }
    const name = obj['name']
    if (typeof name !== 'string' || !name.trim()) fail('plugin.json 缺少必填字段 name')
    const nameError = validatePluginName(name as string)
    if (nameError) fail(nameError)
    const allowed = new Set([
      '$schema',
      'name',
      ...MANIFEST_STRING_FIELDS,
      'author',
      'keywords',
      'extensions'
    ])
    const unknownFields: string[] = []
    for (const key of Object.keys(obj)) {
      if (allowed.has(key)) continue
      unknownFields.push(key)
      warnings.push({
        scope: 'plugin',
        path: 'plugin.json',
        message: `未知顶层字段 ${key} 已忽略`,
        severity: 'warning'
      })
    }
    const manifest: AgentPluginManifest = {
      schema: PLUGIN_MANIFEST_SCHEMA,
      name: name as string,
      unknownFields
    }
    for (const field of MANIFEST_STRING_FIELDS) {
      const value = obj[field]
      if (value === undefined) continue
      if (typeof value !== 'string') fail(`${field} 必须是字符串`)
      manifest[field] = value as string
    }
    if (obj['author'] !== undefined) {
      const author = obj['author']
      if (!isObject(author)) fail('author 必须是对象')
      const authorObj = author as Record<string, unknown>
      for (const [k, v] of Object.entries(authorObj)) {
        if (!['name', 'email', 'url'].includes(k)) fail(`author 只允许 name / email / url，发现 ${k}`)
        if (typeof v !== 'string') fail(`author.${k} 必须是字符串`)
      }
      manifest.author = authorObj as AgentPluginManifest['author']
    }
    if (obj['keywords'] !== undefined) {
      if (!isStringArray(obj['keywords'])) fail('keywords 必须是字符串数组')
      manifest.keywords = obj['keywords'] as string[]
    }
    if (obj['extensions'] !== undefined) {
      if (!isObject(obj['extensions'])) fail('extensions 必须是对象')
      manifest.extensions = obj['extensions'] as Record<string, unknown>
    }
    return { manifest, issues, warnings }
  } catch {
    return { issues, warnings }
  }
}

function expandVariables(value: string, vars: { pluginRoot: string; pluginData: string }): string {
  return value
    .replace(/\$\{PLUGIN_ROOT\}/g, vars.pluginRoot)
    .replace(/\$\{PLUGIN_DATA\}/g, vars.pluginData)
}

function isWithin(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

interface PathContext {
  pluginRoot: string
  pluginData: string
}

/** cwd / command 等路径按 Agent Plugins 规则解析；不满足时返回错误文案。 */
function resolvePluginPathField(
  value: string,
  ctx: PathContext,
  kind: 'cwd' | 'command'
): { resolved?: string; error?: string } {
  if (value === '${PLUGIN_ROOT}' || value === '${PLUGIN_DATA}') {
    return { resolved: value === '${PLUGIN_ROOT}' ? ctx.pluginRoot : ctx.pluginData }
  }
  if (value.startsWith('${PLUGIN_ROOT}/') || value.startsWith('${PLUGIN_DATA}/')) {
    const data = value.startsWith('${PLUGIN_DATA}')
    const base = data ? ctx.pluginData : ctx.pluginRoot
    const rest = value.slice(data ? '${PLUGIN_DATA}'.length : '${PLUGIN_ROOT}'.length)
    const resolved = path.resolve(base, `.${rest}`)
    if (!isWithin(base, resolved)) return { error: `${kind} 越过了允许的根目录` }
    return { resolved }
  }
  if (value.startsWith('./')) {
    const resolved = path.resolve(ctx.pluginRoot, value)
    if (!isWithin(ctx.pluginRoot, resolved)) return { error: `${kind} 越过了插件根目录` }
    return { resolved }
  }
  if (kind === 'command') {
    if (/\s/.test(value)) return { error: 'command 必须是单个可执行文件名，不能是 shell 命令' }
    if (value.includes('/') || value.includes('\\')) {
      return { error: 'command 只能是 bare executable name，或以 ./ 开头的插件内相对路径' }
    }
    return { resolved: value }
  }
  return { error: 'cwd 必须是 ./ 相对路径，或以 ${PLUGIN_ROOT} / ${PLUGIN_DATA} 开头' }
}

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost') return true
  return (
    /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname === '::1' ||
    hostname === '[::1]'
  )
}

function validateHttpUrl(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'url 不是合法的绝对 URL'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'url 必须是 http(s)'
  if (url.username || url.password) return 'url 不能包含用户信息'
  if (url.hash) return 'url 不能包含 fragment'
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return '非 loopback 的 MCP 端点必须使用 HTTPS'
  }
  return null
}

const STDIO_FIELDS = new Set(['type', 'command', 'args', 'env', 'cwd', 'extensions'])
const HTTP_FIELDS = new Set(['type', 'url', 'headers', 'extensions'])

/**
 * 校验 mcp.json。每个 server 独立失败（错误按 server 报告），不影响其它 server。
 * pathContext 用占位数据目录校验 ${PLUGIN_DATA}，默认 root 下的虚拟目录。
 */
export function parseAgentPluginMcp(
  raw: unknown,
  paths: { pluginRoot: string; pluginData?: string }
): {
  servers: AgentPluginServer[]
  issues: AgentPluginIssue[]
  warnings: AgentPluginIssue[]
} {
  const issues: AgentPluginIssue[] = []
  const warnings: AgentPluginIssue[] = []
  const err = (server: string | null, message: string): void => {
    issues.push({ scope: 'mcp', path: server ? `mcp.json#${server}` : 'mcp.json', message, severity: 'error' })
  }
  const ctx: PathContext = {
    pluginRoot: path.resolve(paths.pluginRoot),
    pluginData: path.resolve(paths.pluginData ?? path.join(paths.pluginRoot, '.plugin-data'))
  }
  const servers: AgentPluginServer[] = []
  if (!isObject(raw)) {
    err(null, 'mcp.json 必须是 JSON 对象')
    return { servers, issues, warnings }
  }
  const topKeys = Object.keys(raw)
  let fatal = false
  if (topKeys.some((k) => k !== '$schema' && k !== 'mcpServers')) {
    err(null, 'mcp.json 顶层只允许 $schema 与 mcpServers')
    fatal = true
  }
  if (raw['$schema'] !== PLUGIN_MCP_SCHEMA) {
    err(null, `不支持的 mcp.json $schema（本客户端固定支持 ${PLUGIN_MCP_SCHEMA}）`)
    fatal = true
  }
  if (!isObject(raw['mcpServers'])) {
    err(null, 'mcpServers 必须是对象')
    return { servers, issues, warnings }
  }
  if (fatal) return { servers, issues, warnings }
  for (const [name, value] of Object.entries(raw['mcpServers'] as Record<string, unknown>)) {
    const failServer = (message: string): void => err(name, message)
    if (!isObject(value)) {
      failServer('Server 配置必须是对象')
      continue
    }
    const type = value['type']
    if (type === 'stdio') {
      let bad = false
      for (const key of Object.keys(value)) {
        if (!STDIO_FIELDS.has(key)) {
          failServer(`stdio Server 不允许字段 ${key}`)
          bad = true
        }
      }
      if (bad) continue
      const command = value['command']
      if (typeof command !== 'string' || !command.trim()) {
        failServer('stdio Server 需要非空 command')
        continue
      }
      const resolved = resolvePluginPathField(command, ctx, 'command')
      if (resolved.error) {
        failServer(`command：${resolved.error}`)
        continue
      }
      const args = value['args']
      if (args !== undefined && !isStringArray(args)) {
        failServer('args 必须是字符串数组')
        continue
      }
      const env = value['env']
      if (env !== undefined && !isStringMap(env)) {
        failServer('env 必须是字符串键值对象')
        continue
      }
      const cwd = value['cwd']
      if (cwd !== undefined) {
        if (typeof cwd !== 'string') {
          failServer('cwd 必须是字符串')
          continue
        }
        if (resolvePluginPathField(cwd, ctx, 'cwd').error) {
          failServer(`cwd：${resolvePluginPathField(cwd, ctx, 'cwd').error}`)
          continue
        }
      }
      if (value['extensions'] !== undefined && !isObject(value['extensions'])) {
        failServer('extensions 必须是对象')
        continue
      }
      servers.push({
        name,
        type: 'stdio',
        command,
        args: Array.isArray(args) ? [...(args as string[])] : [],
        env: isStringMap(env) ? { ...env } : {},
        ...(typeof cwd === 'string' ? { cwd } : {}),
        ...(isObject(value['extensions'])
          ? { extensions: value['extensions'] as Record<string, unknown> }
          : {})
      })
      continue
    }
    if (type === 'streamable-http' || type === 'sse') {
      let bad = false
      for (const key of Object.keys(value)) {
        if (!HTTP_FIELDS.has(key)) {
          failServer(`HTTP Server 不允许字段 ${key}`)
          bad = true
        }
      }
      if (bad) continue
      const url = value['url']
      if (typeof url !== 'string') {
        failServer('HTTP Server 需要 url')
        continue
      }
      const urlError = validateHttpUrl(url)
      if (urlError) {
        failServer(urlError)
        continue
      }
      const headers = value['headers']
      if (headers !== undefined) {
        if (!isStringMap(headers)) {
          failServer('headers 必须是字符串键值对象')
          continue
        }
        const seen = new Set<string>()
        let badHeader = ''
        for (const [k, v] of Object.entries(headers as Record<string, string>)) {
          if (!HEADER_NAME_RE.test(k) || /[\r\n]/.test(v)) {
            badHeader = k
            break
          }
          if (seen.has(k.toLowerCase())) {
            badHeader = k
            break
          }
          seen.add(k.toLowerCase())
        }
        if (badHeader) {
          failServer(`headers 非法或重复：${badHeader}`)
          continue
        }
      }
      if (value['extensions'] !== undefined && !isObject(value['extensions'])) {
        failServer('extensions 必须是对象')
        continue
      }
      servers.push({
        name,
        type,
        url,
        headers: isStringMap(headers) ? { ...headers } : {},
        ...(isObject(value['extensions'])
          ? { extensions: value['extensions'] as Record<string, unknown> }
          : {})
      })
      continue
    }
    failServer(`未知的 MCP Server type：${String(type)}`)
  }
  return { servers, issues, warnings }
}

/** 展开 stdio Server 的 args / env / cwd 与 URL（url 按规范不展开占位符）。 */
export function expandAgentPluginServer(
  server: AgentPluginServer,
  vars: { pluginRoot: string; pluginData: string }
): AgentPluginServer {
  if (server.type === 'stdio') {
    return {
      ...server,
      args: server.args.map((a) => expandVariables(a, vars)),
      env: Object.fromEntries(
        Object.entries(server.env).map(([k, v]) => [k, expandVariables(v, vars)])
      ),
      ...(server.cwd ? { cwd: expandVariables(server.cwd, vars) } : {})
    }
  }
  return server
}

/**
 * 读取并预览一个 Agent Plugins 包。不写任何文件、不连接 MCP、不执行 hooks / 脚本。
 */
export function readAgentPlugin(
  rootDir: string,
  options: { pluginDataDir?: string } = {}
): AgentPluginPreview {
  const root = path.resolve(rootDir)
  const issues: AgentPluginIssue[] = []
  const warnings: AgentPluginIssue[] = []
  const unsupported: string[] = []
  const preview: AgentPluginPreview = {
    accepted: false,
    root,
    skills: [],
    mcpServers: [],
    hooks: { present: false, supported: false },
    issues,
    warnings,
    unsupported
  }
  let rootReal: string
  try {
    rootReal = fs.realpathSync(root)
    if (!fs.statSync(rootReal).isDirectory()) throw new Error('不是目录')
  } catch {
    issues.push({ scope: 'plugin', path: 'plugin.json', message: '插件目录不存在或不可读', severity: 'error' })
    return preview
  }

  const manifestPath = path.join(root, 'plugin.json')
  let manifestRaw: unknown
  try {
    const real = fs.realpathSync(manifestPath)
    if (!isWithin(rootReal, real)) {
      issues.push({ scope: 'plugin', path: 'plugin.json', message: 'plugin.json 指向插件根目录之外', severity: 'error' })
      return preview
    }
    manifestRaw = JSON.parse(fs.readFileSync(real, 'utf8'))
  } catch (err) {
    issues.push({
      scope: 'plugin',
      path: 'plugin.json',
      message: `无法读取或解析 plugin.json：${err instanceof Error ? err.message : String(err)}`,
      severity: 'error'
    })
    return preview
  }
  const parsedManifest = parseAgentPluginManifest(manifestRaw)
  issues.push(...parsedManifest.issues)
  warnings.push(...parsedManifest.warnings)
  if (!parsedManifest.manifest) return preview
  preview.manifest = parsedManifest.manifest
  preview.accepted = true

  // ---- skills/ ----
  const skillsPath = path.join(root, 'skills')
  try {
    const lstat = fs.lstatSync(skillsPath)
    const realSkills = fs.realpathSync(skillsPath)
    if (!isWithin(rootReal, realSkills)) {
      issues.push({ scope: 'skill', path: 'skills', message: 'skills 目录指向插件根目录之外，组件已跳过', severity: 'error' })
    } else if (!fs.statSync(realSkills).isDirectory() || (!lstat.isDirectory() && !lstat.isSymbolicLink())) {
      issues.push({ scope: 'skill', path: 'skills', message: 'skills 不是目录，组件已跳过', severity: 'error' })
    } else {
      for (const entry of fs.readdirSync(realSkills, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const dir = path.join(realSkills, entry.name)
        let isDir = false
        let realDir = ''
        try {
          realDir = fs.realpathSync(dir)
          isDir = fs.statSync(realDir).isDirectory() && isWithin(rootReal, realDir)
        } catch {
          isDir = false
        }
        if (!isDir) {
          if (entry.isSymbolicLink()) {
            issues.push({ scope: 'skill', path: `skills/${entry.name}`, message: 'Skill 目录指向插件根目录之外，已跳过', severity: 'error' })
          }
          continue
        }
        if (!fs.existsSync(path.join(dir, 'SKILL.md'))) continue
        const validation = validateAgentSkillDirectory(dir)
        preview.skills.push({
          directoryName: entry.name,
          path: `skills/${entry.name}/SKILL.md`,
          validation
        })
        for (const item of validation.issues) {
          const mapped: AgentPluginIssue = {
            scope: 'skill',
            path: `skills/${entry.name}/SKILL.md: ${item.path}`,
            message: item.message,
            severity: item.severity === 'error' ? 'error' : 'warning'
          }
          if (item.severity === 'error') issues.push(mapped)
          else warnings.push(mapped)
        }
      }
    }
  } catch {
    // 没有 skills/ 不是错误
  }

  // ---- mcp.json ----
  const mcpPath = path.join(root, 'mcp.json')
  if (fs.existsSync(mcpPath)) {
    try {
      const real = fs.realpathSync(mcpPath)
      if (!isWithin(rootReal, real)) {
        issues.push({ scope: 'mcp', path: 'mcp.json', message: 'mcp.json 指向插件根目录之外，组件已跳过', severity: 'error' })
      } else if (!fs.statSync(real).isFile()) {
        issues.push({ scope: 'mcp', path: 'mcp.json', message: 'mcp.json 不是普通文件，组件已跳过', severity: 'error' })
      } else {
        const parsed = parseAgentPluginMcp(JSON.parse(fs.readFileSync(real, 'utf8')), {
          pluginRoot: rootReal,
          ...(options.pluginDataDir ? { pluginData: options.pluginDataDir } : {})
        })
        preview.mcpServers = parsed.servers
        issues.push(...parsed.issues)
        warnings.push(...parsed.warnings)
      }
    } catch (err) {
      issues.push({
        scope: 'mcp',
        path: 'mcp.json',
        message: `无法读取或解析 mcp.json：${err instanceof Error ? err.message : String(err)}`,
        severity: 'error'
      })
    }
  }

  // ---- hooks.json：这里只报告存在；桌面端受控子集需逐项授权后才会执行 ----
  const hooksPath = path.join(root, 'hooks.json')
  if (fs.existsSync(hooksPath)) {
    preview.hooks = {
      present: true,
      supported: false,
      message:
        'hooks 仅支持受控子集（SessionStart / PostToolUse 的 additional_context）；默认不执行，安装后需逐项授权，其它事件不执行'
    }
    unsupported.push('hooks')
    warnings.push({
      scope: 'hooks',
      path: 'hooks.json',
      message: preview.hooks.message!,
      severity: 'warning'
    })
  }
  return preview
}
