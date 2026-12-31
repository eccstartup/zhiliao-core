/**
 * 代码工作区工具（可选内核能力包）。
 *
 * 提供跨宿主一致的读取、搜索、应用修改、查看变化、运行验证。
 * 只有宿主注入 CodeWorkspaceHost 后才注册；目录、写入、命令和网络
 * 的可否由宿主决定。进入代码模式后模型只面对这一套代码工具，
 * 不与桌面文件 / shell 工具的补丁规则混用。
 */

import type { ToolContext, ToolRegistry } from '../registry.js'
import type { ToolSpec } from '../types.js'
import {
  HAND_CONTRACT_VERSION,
  assertHandContract,
  projectToolSpec,
  type HandContract,
  type HandEffect
} from '../self/contract.js'
import type {
  CodeFilePatch,
  CodeFilePreimage,
  CodePatchRequest,
  CodeVerificationCheck,
  CodeWorkspaceHost
} from './types.js'
import { verifyCodeWorkspace } from './node-host.js'

export interface CodeCapabilityOptions {
  host: CodeWorkspaceHost
  /** 交给模型看到的工具名前缀，默认 code_。 */
  names?: {
    workspace?: string
    list?: string
    read?: string
    search?: string
    applyPatch?: string
    diff?: string
    verify?: string
  }
  /** 当前是否已授权；未授权时工具仍可在目录里展示，但不能通过契约校验进入计划。 */
  authorized?: boolean
  /** 宿主关闭命令执行时不挂载验证工具。 */
  verification?: boolean
  /** 宿主额外要求的权限范围声明。 */
  extraPermissions?: string[]
  /** 工具结果溢出回调用的默认输出上限。 */
  maxOutputChars?: number
}

export const CODE_WORKSPACE_PACKAGE_ID = 'builtin:code-workspace'

const PREFIX = 'code'

function toolIdentity(name: string, description: string, risk: 'safe' | 'write' | 'exec'): {
  tool: NonNullable<HandContract['tool']>
  identity: HandContract['identity']
} {
  return {
    identity: {
      id: `code:tool:${name}`,
      namespace: 'code',
      name,
      description,
      provider: 'zhiliao-core',
      packageId: CODE_WORKSPACE_PACKAGE_ID,
      origin: 'builtin',
      version: '0.1.0',
      source: '内核代码能力包'
    },
    tool: { name, risk, source: 'builtin' }
  }
}

function codeContract(
  name: string,
  description: string,
  options: {
    risk: 'safe' | 'write' | 'exec'
    mode: 'observe' | 'act'
    readOnly: boolean
    mutates: string[]
    externalSideEffect: boolean
    reversible: 'yes' | 'no' | 'partial' | 'unknown'
    effectTracking: HandContract['semantics']['effectTracking']
    permissions: HandContract['permissions']
    cancelable?: boolean
    timeoutMs?: number
    authorized: boolean
  }
): HandContract {
  const base = toolIdentity(name, description, options.risk)
  return assertHandContract({
    contractVersion: HAND_CONTRACT_VERSION,
    adapterInterfaceVersion: 1,
    kind: 'tool',
    identity: base.identity,
    provides: [name],
    semantics: {
      mode: options.mode,
      readOnly: options.readOnly,
      mutates: options.mutates,
      externalSideEffect: options.externalSideEffect,
      previewable: name.endsWith('apply_patch'),
      reversible: options.reversible,
      safeToRetry: options.readOnly,
      input: '见工具参数表',
      output: '见工具结果',
      effectTracking: options.effectTracking
    },
    permissions: options.permissions,
    readiness: {
      declared: true,
      installed: true,
      available: true,
      authorized: options.authorized,
      verified: false,
      ...(options.authorized ? {} : { reason: '当前任务未获授权' })
    },
    health: { state: 'ready' },
    invocation: {
      timeoutMs: options.timeoutMs ?? 120_000,
      cancelable: options.cancelable ?? true,
      concurrency: 1,
      progress: false,
      partialResults: false
    },
    audit: { logArguments: false, redactFields: [], trace: true },
    tool: base.tool
  })
}

const readPermission: HandContract['permissions'] = {
  scopes: [{ kind: 'filesystem', scope: 'workspace', access: 'read', required: true }],
  credentials: []
}
const writePermission: HandContract['permissions'] = {
  scopes: [{ kind: 'filesystem', scope: 'workspace', access: 'write', required: true }],
  credentials: []
}
const commandPermission: HandContract['permissions'] = {
  scopes: [{ kind: 'command', scope: 'workspace', access: 'execute', required: true }],
  credentials: []
}

/** 生成代码能力包的一组统一手脚声明。 */
export function codeCapabilityContracts(options: Pick<CodeCapabilityOptions, 'authorized'>): HandContract[] {
  const authorized = options.authorized === true
  return [
    codeContract('code_workspace', '查看代码工作区：根目录、分支、工作树、改动与工具链', {
      risk: 'safe',
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      reversible: 'yes',
      effectTracking: 'none',
      permissions: readPermission,
      authorized
    }),
    codeContract('code_list', '列出代码工作区中的文件', {
      risk: 'safe',
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      reversible: 'yes',
      effectTracking: 'none',
      permissions: readPermission,
      authorized
    }),
    codeContract('code_read', '读取代码文件，返回内容与前像哈希（可指定行范围）', {
      risk: 'safe',
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      reversible: 'yes',
      effectTracking: 'none',
      permissions: readPermission,
      authorized
    }),
    codeContract('code_search', '在代码工作区中搜索文本或正则', {
      risk: 'safe',
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      reversible: 'yes',
      effectTracking: 'none',
      permissions: readPermission,
      authorized
    }),
    codeContract('code_diff', '查看工作区当前变化（含 Git 状态）', {
      risk: 'safe',
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      reversible: 'yes',
      effectTracking: 'none',
      permissions: readPermission,
      authorized
    }),
    codeContract('code_apply_patch', '预览或应用代码补丁：按前像哈希与唯一匹配避免覆盖并发修改', {
      risk: 'write',
      mode: 'act',
      readOnly: false,
      mutates: ['files'],
      externalSideEffect: true,
      reversible: 'partial',
      effectTracking: 'file-preimage',
      permissions: writePermission,
      authorized
    }),
    codeContract('code_verify', '运行一组验证命令并返回结构化退出码、耗时和输出', {
      risk: 'exec',
      mode: 'act',
      readOnly: false,
      mutates: ['workspace-build-artifacts'],
      externalSideEffect: true,
      reversible: 'unknown',
      effectTracking: 'host-defined',
      permissions: commandPermission,
      authorized
    })
  ]
}

function schemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' }
  const int = { type: 'integer' }
  const bool = { type: 'boolean' }
  const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false
  })
  return {
    code_workspace: obj({ includeDiff: bool }),
    code_list: obj({ maxFiles: int }),
    code_read: obj({ path: str, startLine: int, endLine: int, maxBytes: int }, ['path']),
    code_search: obj({ query: str, path: str, maxResults: int, caseSensitive: bool, regex: bool }, ['query']),
    code_diff: obj({ path: str }),
    code_apply_patch: obj(
      {
        changes: {
          type: 'array',
          items: obj(
            {
              path: str,
              kind: { ...str, enum: ['create', 'update', 'delete'] },
              find: str,
              replace: str,
              content: str,
              expectedSha256: str
            },
            ['path', 'kind']
          )
        },
        dryRun: bool,
        expectedPreimages: {
          type: 'array',
          items: obj({ path: str, exists: bool, sha256: str }, ['path', 'exists'])
        }
      },
      ['changes']
    ),
    code_verify: obj(
      {
        checks: {
          type: 'array',
          items: obj(
            {
              name: str,
              command: str,
              args: { type: 'array', items: str },
              cwd: str,
              timeoutMs: int,
              expectedExitCodes: { type: 'array', items: int }
            },
            ['name', 'command']
          )
        }
      },
      ['checks']
    )
  }
}

function effectMeta(effect: HandEffect | undefined, errorCode?: string): Record<string, unknown> {
  return {
    ...(effect ? { effect } : {}),
    ...(errorCode ? { errorCode } : {})
  }
}

/**
 * 把代码能力包注册进 ToolRegistry。只注册工具执行器；
 * 模型可见范围仍由任务能力计划决定。返回声明与工具名单。
 */
export function registerCodeCapability(
  registry: ToolRegistry,
  options: CodeCapabilityOptions
): { contracts: HandContract[]; tools: ToolSpec[] } {
  const host = options.host
  const contracts = codeCapabilityContracts({ authorized: options.authorized })
    .filter((contract) => options.verification !== false || contract.identity.name !== 'code_verify')
  const inputSchemas = schemas()
  const tools: ToolSpec[] = []
  const register = (name: string, handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<{ ok: boolean; content: string; error?: string; meta?: Record<string, unknown> }>) => {
    const contract = contracts.find((c) => c.identity.name === name)
    if (!contract) throw new Error(`缺少契约：${name}`)
    const spec = projectToolSpec(contract, inputSchemas[name])
    if (options.maxOutputChars) spec.maxOutputChars = options.maxOutputChars
    registry.register(spec, handler)
    tools.push(spec)
  }

  register('code_workspace', async (args, ctx) => {
    const info = await host.describe({ signal: ctx.signal })
    let lines = [
      `工作区：${info.root}`,
      `分支：${info.branch ?? '（无）'}${info.vcs === 'git' ? '' : '；没有 Git 版本控制接口'}`,
      `工作树：${info.worktree ?? info.root}${info.isolatedWorktree ? '（独立工作树）' : info.isolatedWorktree === false ? '（当前工作区）' : ''}`,
      `可读：${info.readable ? '是' : '否'}；可写：${info.writable ? '是' : '否'}；受信任仓库：${info.trusted === true ? '是' : info.trusted === false ? '否' : '未登记'}`,
      `改动：${info.dirty === true ? (info.changedFiles?.join('、') || '有未提交改动') : info.dirty === false ? '工作区干净' : '未知'}`,
      `工具链：${Object.entries(info.toolchains ?? {}).map(([k, v]) => `${k}=${v === true ? '可用' : v === false ? '不可用' : v}`).join('、') || '未知'}`,
      `验证方式：${info.validationAvailable === true ? '已确认可用' : info.validationAvailable === false ? '尚未确认' : '未知'}`,
      `权限：${info.permission === 'granted' ? '已确认' : info.permission === 'denied' ? '已拒绝' : '尚未确认'}`
    ]
    if (args.includeDiff === true) {
      const diff = await host.diff({ signal: ctx.signal, path: typeof args.path === 'string' ? args.path : undefined })
      lines.push(diff.ok ? `\n变化：\n${diff.text || '（无差异）'}` : `变化：${diff.error ?? '不可用'}`)
    }
    return { ok: true, content: lines.join('\n') }
  })

  register('code_list', async (args, ctx) => {
    const maxFiles = typeof args.maxFiles === 'number' ? args.maxFiles : 400
    const files = await host.listFiles({ signal: ctx.signal, maxFiles })
    return {
      ok: true,
      content: files.length ? files.join('\n') : '（工作区里没有可列出的文件）',
      meta: { count: files.length }
    }
  })

  register('code_read', async (args, ctx) => {
    const content = await host.readFile(String(args.path), {
      ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
      ...(typeof args.endLine === 'number' ? { endLine: args.endLine } : {}),
      ...(typeof args.maxBytes === 'number' ? { maxBytes: args.maxBytes } : {}),
      signal: ctx.signal
    })
    const header = [
      `path: ${content.path}`,
      `sha256: ${content.sha256}`,
      `bytes: ${content.bytes}${content.truncated ? '（内容已截断）' : ''}`,
      ...(content.startLine !== undefined ? [`lines: ${content.startLine}-${content.endLine}`] : []),
      '---'
    ].join('\n')
    return {
      ok: true,
      content: `${header}\n${content.content}`,
      meta: { path: content.path, sha256: content.sha256, bytes: content.bytes, truncated: content.truncated }
    }
  })

  register('code_search', async (args, ctx) => {
    const matches = await host.search(String(args.query), {
      ...(typeof args.path === 'string' ? { path: args.path } : {}),
      ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
      ...(args.caseSensitive === true ? { caseSensitive: true } : {}),
      ...(args.regex === true ? { regex: true } : {}),
      signal: ctx.signal
    })
    return {
      ok: true,
      content: matches.length
        ? matches.map((m) => `${m.path}:${m.line}${m.column ? `:${m.column}` : ''}: ${m.text}`).join('\n')
        : '（没有匹配）',
      meta: { count: matches.length }
    }
  })

  register('code_diff', async (args, ctx) => {
    const diff = await host.diff({
      signal: ctx.signal,
      ...(typeof args.path === 'string' ? { path: args.path } : {})
    })
    return {
      ok: diff.ok,
      content: diff.ok ? diff.text || '（无差异）' : '',
      ...(diff.ok ? {} : { error: diff.error ?? '无法查看差异' })
    }
  })

  register('code_apply_patch', async (args, ctx) => {
    const changes = Array.isArray(args.changes) ? (args.changes as CodeFilePatch[]) : []
    const expectedPreimages = Array.isArray(args.expectedPreimages)
      ? (args.expectedPreimages as CodeFilePreimage[])
      : undefined
    const request: CodePatchRequest = {
      changes,
      dryRun: args.dryRun === true,
      ...(expectedPreimages ? { expectedPreimages } : {}),
      taskId: ctx.taskId,
      signal: ctx.signal
    }
    const result = await host.applyPatch(request)
    if (!result.ok) {
      return {
        ok: false,
        content: '',
        error: result.error?.message ?? '补丁应用失败',
        meta: effectMeta(result.effect, result.error?.code ?? 'execution_failed')
      }
    }
    const lines = [
      `${request.dryRun ? '补丁预览（未写入）' : '补丁已应用'}：变更集 ${result.changeSet?.id ?? '未知'}`,
      `影响文件（${result.changeSet?.changes.length ?? 0}）：${(result.changeSet?.changes ?? []).map((c) => `${c.path}（${c.kind}）`).join('、') || '无'}`,
      `效果：${result.effect.status}${result.effect.description ? `（${result.effect.description}）` : ''}`,
      `可逆：${result.changeSet?.reversible ? '是（保留了前像）' : '否 / 未知'}`
    ]
    return {
      ok: true,
      content: lines.join('\n'),
      meta: {
        ...effectMeta(result.effect),
        changeSetId: result.changeSet?.id,
        filesChanged: result.filesChanged,
        reversible: result.changeSet?.reversible ?? false
      }
    }
  })

  if (options.verification !== false) register('code_verify', async (args, ctx) => {
    const checks = Array.isArray(args.checks) ? (args.checks as CodeVerificationCheck[]) : []
    if (!checks.length) return { ok: false, content: '', error: '没有验证命令' }
    const result = await verifyCodeWorkspace(host, checks, ctx.signal)
    const lines = [result.summary]
    for (const check of result.checks) {
      lines.push(
        `- ${check.name}：${check.ok ? '通过' : '失败'}（退出码 ${check.exitCode ?? '无'}，${check.durationMs}ms）` +
          `${check.timedOut ? '；超时' : ''}${check.cancelled ? '；已取消' : ''}${check.error ? `；${check.error}` : ''}`
      )
    }
    return {
      ok: result.ok,
      content: lines.join('\n'),
      ...(result.ok ? {} : { error: result.summary }),
      meta: effectMeta(result.effect, result.ok ? undefined : 'execution_failed')
    }
  })

  return { contracts, tools }
}

/** 把代码能力作为可选 Provider 放入能力目录；只在宿主提供了适配器时使用。 */
export function codeCapabilityDescriptors(options: Pick<CodeCapabilityOptions, 'authorized'>) {
  return codeCapabilityContracts(options).map((contract) => ({
    contract,
    descriptor: {
      id: contract.identity.id,
      kind: contract.kind,
      packageId: contract.identity.packageId,
      origin: contract.identity.origin === 'generated' ? ('local' as const) : contract.identity.origin,
      version: contract.identity.version,
      title: contract.identity.title || contract.identity.name,
      description: contract.identity.description,
      provides: [...contract.provides],
      health: 'ready' as const,
      enabled: contract.readiness.authorized,
      disabledReason: contract.readiness.authorized ? undefined : contract.readiness.reason,
      source: contract.identity.source,
      tool: contract.tool
    }
  }))
}

export { PREFIX }
