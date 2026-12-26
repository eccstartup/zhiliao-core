/**
 * Agent Plugins 1.1.0 hooks.json 的本地只读校验（阶段 5 受控子集）。
 *
 * 知了只支持“不改变控制流”的受控子集：
 * - SessionStart / PostToolUse 的 additional_context；
 * - 其他事件（UserPromptSubmit / PreToolUse / Stop）明确报告为不支持，不执行；
 * - 是否执行某个 handler 由安装记录里用户逐项授权决定（见桌面端 hook-runtime）。
 *
 * 这里只解析 / 校验，不执行任何命令。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const AGENT_PLUGIN_HOOKS_SCHEMA =
  'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json'

export const ALL_AGENT_PLUGIN_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop'
] as const

/** 知了受控子集里支持的事件。 */
export const SUPPORTED_HOOK_EVENTS = ['SessionStart', 'PostToolUse'] as const
export type SupportedHookEvent = (typeof SUPPORTED_HOOK_EVENTS)[number]

export interface AgentPluginHookHandler {
  /** 稳定 id（event + command + args 的哈希）；用于安装记录里逐项授权。 */
  id: string
  event: string
  command: string
  args: string[]
  /** 是否属于知了支持的受控子集。 */
  supported: boolean
  reason?: string
}

export interface AgentPluginHookIssue {
  path: string
  message: string
  severity: 'error' | 'warning'
}

export interface AgentPluginHooksResult {
  /** hooks.json 是否存在 */
  present: boolean
  /** 文件结构是否可被解析；单个 handler 非法只跳过该 handler */
  ok: boolean
  handlers: AgentPluginHookHandler[]
  /** 出现了但知了未支持的 event 名 */
  unsupportedEvents: string[]
  issues: AgentPluginHookIssue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isSupportedEvent(event: string): event is SupportedHookEvent {
  return (SUPPORTED_HOOK_EVENTS as readonly string[]).includes(event)
}

function hookId(event: string, command: string, args: string[]): string {
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([event, command, args]))
    .digest('hex')
    .slice(0, 16)
  return `${event}:${digest}`
}

/**
 * 校验 hooks.json 对象。不读文件、不执行命令。
 * 返回的 handlers 只包含结构合法的条目；supported=false 的条目保留供报告。
 */
export function parseAgentPluginHooks(
  raw: unknown,
  options: { pluginRoot?: string } = {}
): AgentPluginHooksResult {
  const issues: AgentPluginHookIssue[] = []
  const handlers: AgentPluginHookHandler[] = []
  const unsupportedEvents: string[] = []
  const done = (ok = false): AgentPluginHooksResult => ({
    present: true,
    ok,
    handlers,
    unsupportedEvents,
    issues
  })

  if (!isRecord(raw)) {
    issues.push({ path: 'hooks.json', message: 'hooks.json 必须是 JSON 对象', severity: 'error' })
    return done()
  }
  const allowedTop = new Set(['$schema', 'hooks'])
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) {
      issues.push({
        path: `hooks.json: ${key}`,
        message: 'hooks.json 顶层只允许 $schema 与 hooks',
        severity: 'error'
      })
    }
  }
  if (raw['$schema'] !== AGENT_PLUGIN_HOOKS_SCHEMA) {
    issues.push({
      path: 'hooks.json',
      message: `不支持的 hooks.json $schema（本客户端固定支持 ${AGENT_PLUGIN_HOOKS_SCHEMA}）`,
      severity: 'error'
    })
  }
  const hooks = raw['hooks']
  if (!isRecord(hooks)) {
    issues.push({ path: 'hooks.json', message: 'hooks 必须是对象', severity: 'error' })
    return done()
  }
  if (issues.some((issue) => issue.severity === 'error')) return done()

  const root = options.pluginRoot ? path.resolve(options.pluginRoot) : undefined
  for (const [event, list] of Object.entries(hooks)) {
    if (!(ALL_AGENT_PLUGIN_HOOK_EVENTS as readonly string[]).includes(event)) {
      issues.push({
        path: `hooks.${event}`,
        message: `未知的 hook 事件：${event}`,
        severity: 'warning'
      })
      continue
    }
    if (!Array.isArray(list)) {
      issues.push({
        path: `hooks.${event}`,
        message: '事件处理器列表必须是数组',
        severity: 'error'
      })
      continue
    }
    for (const [index, item] of list.entries()) {
      const at = `hooks.${event}[${index}]`
      if (!isRecord(item)) {
        issues.push({ path: at, message: 'hook handler 必须是对象', severity: 'error' })
        continue
      }
      const unknownKeys = Object.keys(item).filter(
        (key) => key !== 'command' && key !== 'args' && key !== 'extensions'
      )
      if (unknownKeys.length) {
        issues.push({
          path: at,
          message: `hook handler 不允许字段：${unknownKeys.join('、')}`,
          severity: 'error'
        })
        continue
      }
      const command = item['command']
      if (typeof command !== 'string' || !command.trim() || /\s/.test(command)) {
        issues.push({
          path: `${at}.command`,
          message: 'command 必须是单个可执行 token（不是 shell 命令字符串）',
          severity: 'error'
        })
        continue
      }
      let commandOk = true
      if (command.startsWith('./')) {
        if (root) {
          const resolved = path.resolve(root, command)
          const rel = path.relative(root, resolved)
          if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
            issues.push({
              path: `${at}.command`,
              message: 'command 指向插件根目录之外',
              severity: 'error'
            })
            commandOk = false
          }
        }
      } else if (command.includes('/') || command.includes('\\') || command === '.' || command === '..') {
        issues.push({
          path: `${at}.command`,
          message: 'command 只能是裸命令名或以 ./ 开头的插件相对路径',
          severity: 'error'
        })
        commandOk = false
      }
      if (!commandOk) continue
      let args: string[] = []
      if (item['args'] !== undefined) {
        if (!Array.isArray(item['args']) || !item['args'].every((arg) => typeof arg === 'string')) {
          issues.push({
            path: `${at}.args`,
            message: 'args 必须是字符串数组',
            severity: 'error'
          })
          continue
        }
        args = item['args'] as string[]
      }
      if (item['extensions'] !== undefined && !isRecord(item['extensions'])) {
        issues.push({
          path: `${at}.extensions`,
          message: 'extensions 必须是对象',
          severity: 'error'
        })
        continue
      }
      const supported = isSupportedEvent(event)
      if (!supported && !unsupportedEvents.includes(event)) unsupportedEvents.push(event)
      handlers.push({
        id: hookId(event, command, args),
        event,
        command,
        args,
        supported,
        ...(supported
          ? {}
          : {
              reason: `知了当前受控子集只支持 ${SUPPORTED_HOOK_EVENTS.join(' / ')}（只贡献上下文），该事件不执行`
            })
      })
    }
  }
  return done(true)
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

/**
 * 读取一个插件根目录下的 hooks.json。缺失不是错误；
 * 符号链接 / 越界路径 / 坏 JSON 都按错误报告且不执行任何 handler。
 */
export function readAgentPluginHooks(
  rootDir: string,
  options: { pluginRoot?: string } = {}
): AgentPluginHooksResult {
  const root = options.pluginRoot ? path.resolve(options.pluginRoot) : path.resolve(rootDir)
  const file = path.join(root, 'hooks.json')
  const empty: AgentPluginHooksResult = {
    present: false,
    ok: true,
    handlers: [],
    unsupportedEvents: [],
    issues: []
  }
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(file)
  } catch {
    return empty
  }
  try {
    if (lstat.isSymbolicLink()) {
      return {
        ...empty,
        present: true,
        ok: false,
        issues: [{ path: 'hooks.json', message: 'hooks.json 不能是符号链接', severity: 'error' }]
      }
    }
    if (!lstat.isFile()) {
      return {
        ...empty,
        present: true,
        ok: false,
        issues: [{ path: 'hooks.json', message: 'hooks.json 必须是普通文件', severity: 'error' }]
      }
    }
    const realRoot = fs.realpathSync(root)
    const realFile = fs.realpathSync(file)
    if (!isWithin(realRoot, realFile)) {
      return {
        ...empty,
        present: true,
        ok: false,
        issues: [{ path: 'hooks.json', message: 'hooks.json 指向插件根目录之外', severity: 'error' }]
      }
    }
    void rootDir
    return parseAgentPluginHooks(JSON.parse(fs.readFileSync(file, 'utf8')), { pluginRoot: realRoot })
  } catch (err) {
    return {
      ...empty,
      present: true,
      ok: false,
      issues: [
        {
          path: 'hooks.json',
          message: `无法读取或解析 hooks.json：${err instanceof Error ? err.message : String(err)}`,
          severity: 'error'
        }
      ]
    }
  }
}

/** 按规范只对 args 做一次 PLUGIN_ROOT / PLUGIN_DATA 文本替换（不递归）。 */
export function expandPluginHookArgs(
  args: string[],
  roots: { pluginRoot: string; pluginData: string }
): string[] {
  return args.map((arg) =>
    arg.replace(/\$\{PLUGIN_ROOT\}/g, roots.pluginRoot).replace(/\$\{PLUGIN_DATA\}/g, roots.pluginData)
  )
}
