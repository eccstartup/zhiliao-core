/**
 * 编码就绪状态（Code Readiness）。
 *
 * “确认好了”不是模型说准备好了，也不是窗口打开了；它必须是由宿主检查、
 * 写入自我模型的事实。编码会话、代码窗口和开头写文件都必须先看到
 * 这里给出的就绪结论。环境确认与权限确认分开记录：
 * 窗口不是权限，点击“写代码”是任务意图，不等于已经授予目录 / 命令权限。
 */

import type { CodeWorkspaceHost, CodeWorkspaceInfo } from './types.js'

export type CodeReadinessState = 'preparing' | 'ready' | 'blocked' | 'degraded'

export type CodeIntentMode = 'user' | 'evolution'

export interface CodeRequirement {
  id: string
  description: string
  required: boolean
  check: (
    info: CodeWorkspaceInfo,
    host: CodeWorkspaceHost
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string }
}

export interface CodeReadinessCheck {
  id: string
  description: string
  required: boolean
  ok: boolean
  reason?: string
  detail?: string
}

export interface CodeReadinessOptions {
  /** 这次要做什么；只用于选择默认需求。 */
  goal?: string
  /** user：改用户当前工作区；evolution：自主演化，默认要求独立工作树与受信任仓库。 */
  mode?: CodeIntentMode
  /** 宿主是否已明确确认权限（目录 / 命令 / 网络 / 安装）。未确认则不能写。 */
  authorized?: boolean
  /** 需要可用的工具链名称。 */
  requireToolchains?: string[]
  /** 需要可用的命令前缀。 */
  requireCommands?: string[]
  requireValidation?: boolean
  requireValidationCommands?: string[]
  requireNetwork?: boolean
  requireVcs?: boolean
  requireTrustedRepository?: boolean
  requireIsolatedWorktree?: boolean
  /** 额外宿主需求（依赖、配置、环境变量等）。 */
  requirements?: CodeRequirement[]
  clock?: () => number
}

export interface CodeReadiness {
  state: CodeReadinessState
  checkedAt: number
  workspace: CodeWorkspaceInfo
  checks: CodeReadinessCheck[]
  blockers: CodeReadinessCheck[]
  degradations: CodeReadinessCheck[]
  environmentReady: boolean
  permission: { confirmed: boolean; note?: string }
  /** 只有环境与权限都确认、且没有阻塞项时才允许创建编码会话与写文件。 */
  allowsEditing: boolean
  reason?: string
  /** 就绪依据：真实宿主观察，而不是模型自述。 */
  basis: 'host-observed'
}

const builtInCheck = (
  id: string,
  description: string,
  required: boolean,
  check: (info: CodeWorkspaceInfo) => { ok: boolean; reason?: string }
): CodeRequirement => ({ id, description, required, check: (info) => check(info) })

function defaultRequirements(options: CodeReadinessOptions): CodeRequirement[] {
  const mode = options.mode ?? 'user'
  const checks: CodeRequirement[] = []
  checks.push(
    builtInCheck('workspace-readable', '工作区可读', true, (info) => ({
      ok: info.readable,
      reason: info.readable ? undefined : '宿主报告工作区不可读'
    }))
  )
  checks.push(
    builtInCheck('workspace-writable', '工作区可写', true, (info) => ({
      ok: info.writable,
      reason: info.writable ? undefined : '工作区当前不可写'
    }))
  )
  if (options.requireVcs || mode === 'evolution') {
    checks.push(
      builtInCheck('vcs-git', '版本控制接口（Git）可用', true, (info) => ({
        ok: info.vcs === 'git',
        reason: info.vcs === 'git' ? undefined : '宿主没有提供可用的 Git 版本控制接口'
      }))
    )
  }
  const requireTrusted = options.requireTrustedRepository ?? mode === 'evolution'
  if (requireTrusted) {
    checks.push(
      builtInCheck('trusted-repository', '仓库已被用户明确登记为受信任', true, (info) => ({
        ok: info.trusted === true,
        reason:
          info.trusted === true
            ? undefined
            : '自动演化只对用户明确登记的受信任仓库开放；不信任的仓库需要独立沙箱'
      }))
    )
  }
  const requireIsolated = options.requireIsolatedWorktree ?? mode === 'evolution'
  if (requireIsolated) {
    checks.push(
      builtInCheck('isolated-worktree', '使用独立工作树，不直接改用户当前工作区', true, (info) => ({
        ok: info.isolatedWorktree === true,
        reason:
          info.isolatedWorktree === true
            ? undefined
            : '自主演化必须在独立工作树和分支中运行，不能直接改用户当前工作区'
      }))
    )
  }
  for (const name of options.requireToolchains ?? []) {
    checks.push(
      builtInCheck(`toolchain:${name}`, `工具链 ${name} 可用`, true, (info) => {
        const value = info.toolchains?.[name]
        return {
          ok: value === true || (typeof value === 'string' && value.length > 0),
          reason:
            value === false || value === undefined
              ? `宿主未观察到工具链 ${name} 可用`
              : undefined
        }
      })
    )
  }
  if (options.requireCommands?.length) {
    checks.push(
      builtInCheck('allowed-commands', '所需命令在宿主的允许范围内', true, (info) => {
        if (!info.allowedCommands) return { ok: true }
        const missing = options.requireCommands!.filter(
          (cmd) =>
            !info.allowedCommands!.some((entry) => cmd === entry || cmd.startsWith(`${entry} `))
        )
        return {
          ok: missing.length === 0,
          reason: missing.length ? `宿主没有允许这些命令：${missing.join('、')}` : undefined
        }
      })
    )
  }
  if (options.requireValidation) {
    checks.push(
      builtInCheck('validation', '有可用的验证方式', true, (info) => ({
        ok: info.validationAvailable === true,
        reason: info.validationAvailable === true ? undefined : '还没有确认可用的测试 / 构建验证方式'
      }))
    )
  }
  for (const command of options.requireValidationCommands ?? []) {
    checks.push(
      builtInCheck(`validation-command:${command}`, `验证命令 ${command} 已被允许`, true, (info) => {
        if (!info.allowedCommands) return { ok: true }
        return {
          ok: info.allowedCommands.some(
            (entry) => command === entry || command.startsWith(`${entry} `)
          ),
          reason: info.allowedCommands.some(
            (entry) => command === entry || command.startsWith(`${entry} `)
          )
            ? undefined
            : `宿主没有允许验证命令 ${command}`
        }
      })
    )
  }
  if (options.requireNetwork) {
    checks.push(
      builtInCheck('network', '网络可用', true, (info) => ({
        ok: info.networkAllowed === true,
        reason: info.networkAllowed === true ? undefined : '当前工作不需要网络，或宿主没有开放网络'
      }))
    )
  }
  return checks
}

/**
 * 核对这次具体工作是否真的可以开工。只读观察与安全检查；
 * 不修改业务源码、不授予权限。verificationCommands 的存在只确认“有验证方式”。
 */
export async function assessCodeReadiness(
  host: CodeWorkspaceHost,
  options: CodeReadinessOptions = {}
): Promise<CodeReadiness> {
  const now = (options.clock ?? (() => Date.now()))()
  const info = await host.describe()
  const requirements = [...defaultRequirements(options), ...(options.requirements ?? [])]
  const checks: CodeReadinessCheck[] = []
  for (const requirement of requirements) {
    try {
      const result = await requirement.check(info, host)
      checks.push({
        id: requirement.id,
        description: requirement.description,
        required: requirement.required,
        ok: result.ok,
        ...(result.reason ? { reason: result.reason } : {})
      })
    } catch (err) {
      checks.push({
        id: requirement.id,
        description: requirement.description,
        required: requirement.required,
        ok: false,
        reason: `检查失败：${err instanceof Error ? err.message : String(err)}`
      })
    }
  }
  const blockers = checks.filter((c) => !c.ok && c.required)
  const degradations = checks.filter((c) => !c.ok && !c.required)
  const environmentReady = blockers.length === 0
  const permissionConfirmed = options.authorized === true && info.permission !== 'denied'
  let state: CodeReadinessState
  if (!environmentReady) state = 'blocked'
  else if (info.permission === 'denied' || options.authorized === false) state = 'blocked'
  else if (!permissionConfirmed) state = 'preparing'
  else if (degradations.length) state = 'degraded'
  else state = 'ready'
  const reason =
    state === 'blocked'
      ? blockers[0]?.reason ?? (info.permission === 'denied' ? '宿主拒绝了这次访问权限' : '权限确认被拒绝')
      : state === 'preparing'
        ? '环境检查已完成，等待宿主确认权限后才能真正开始'
        : state === 'degraded'
          ? degradations[0]?.reason
          : undefined
  return {
    state,
    checkedAt: now,
    workspace: info,
    checks,
    blockers,
    degradations,
    environmentReady,
    permission: {
      confirmed: permissionConfirmed,
      ...(permissionConfirmed
        ? {}
        : { note: options.authorized === false ? '权限确认被拒绝' : '权限确认尚未完成' })
    },
    allowsEditing: state === 'ready' || state === 'degraded',
    ...(reason ? { reason } : {}),
    basis: 'host-observed'
  }
}

/** 就绪状态要持续有效：重新感知，并在变化时报告降级 / 恢复。 */
export class CodeReadinessTracker {
  private last?: CodeReadiness

  constructor(
    private readonly host: CodeWorkspaceHost,
    private readonly options: CodeReadinessOptions = {}
  ) {}

  get current(): CodeReadiness | undefined {
    return this.last
  }

  async refresh(): Promise<{ readiness: CodeReadiness; previous?: CodeReadiness; changes: string[] }> {
    const previous = this.last
    const readiness = await assessCodeReadiness(this.host, this.options)
    this.last = readiness
    const changes: string[] = []
    if (!previous) {
      changes.push(`首次检查：${readiness.state}`)
    } else {
      if (previous.state !== readiness.state) {
        changes.push(`就绪状态变化：${previous.state} → ${readiness.state}`)
      }
      const oldChecks = new Map(previous.checks.map((c) => [c.id, c.ok]))
      for (const check of readiness.checks) {
        if (oldChecks.get(check.id) !== check.ok) {
          changes.push(`${check.description}：${check.ok ? '恢复' : `失败（${check.reason ?? '原因未知'}）`}`)
        }
      }
      if (
        previous.workspace.branch !== readiness.workspace.branch ||
        previous.workspace.worktree !== readiness.workspace.worktree
      ) {
        changes.push(
          `分支 / 工作树变化：${previous.workspace.branch ?? '无'} → ${readiness.workspace.branch ?? '无'}`
        )
      }
      if (previous.allowsEditing !== readiness.allowsEditing) {
        changes.push(
          readiness.allowsEditing ? '可以继续编辑' : '已停止允许新的改动，需要重新确认'
        )
      }
    }
    return { readiness, previous, changes }
  }
}
