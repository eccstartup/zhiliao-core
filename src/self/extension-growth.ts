/**
 * 能力缺口的可执行扩展获取计划。
 *
 * 这是「自我长出手脚」中内核侧的唯一入口：缺口描述想做到什么效果，
 * 而不是预先要求某个工具名；只有在反思确认声明式方式不足、进入第 4 层
 * 演化（new-extension-code）时，才形成可执行扩展的获取计划。
 * 生成代码、隔离验证、安装、授权和刷新自我模型由默认运行时 / 宿主完成。
 */

import crypto from 'node:crypto'
import type { HandPermissionScope } from './contract.js'
import type { SelfEvolutionRecord } from './continuity.js'

export interface CapabilityGap {
  /** 想获得的能力效果（自然语言），不是固定工具名。 */
  capability: string
  /** 为什么现有能力不够；必须来自真实观察。 */
  reason: string
  /** 当前意图 / 承诺；用于把能力接回真正的目标。 */
  commitmentId?: string
  /** 真实观察到的证据摘要。 */
  evidence?: string[]
  /** 已知需要的权限；只能在用户预先授权的范围内自动完成。 */
  requiredPermissions?: HandPermissionScope[]
}

export interface ExtensionAcquisitionConstraints {
  /** 先用记忆 / 技能 / 声明式配方；只有它们的不足才进入可执行扩展。 */
  preferDeclarativeFirst: true
  /** 候选必须在临时权限与临时环境中验证。 */
  isolatedVerification: true
  /** 超出宿主预授权的范围必须由用户决定。 */
  requireUserApprovalForNewPermissions: true
  /** 最多尝试几次（含依据失败结果修正）。 */
  maxAttempts: number
}

export interface ExtensionAcquisitionPlan {
  id: string
  evolutionId?: string
  intentId?: string
  title: string
  /** 想做到什么效果。 */
  goal: string
  /** 来自真实观察的依据。 */
  evidence: string[]
  /** 验收标准（可检查）。 */
  acceptanceCriteria: string[]
  reason: string
  requiredPermissions: HandPermissionScope[]
  constraints: ExtensionAcquisitionConstraints
  createdAt: number
}

export interface ExtensionAcquisitionInput {
  evolution?: SelfEvolutionRecord
  gap?: CapabilityGap
  title?: string
  goal?: string
  acceptanceCriteria?: string[]
  requiredPermissions?: HandPermissionScope[]
  maxAttempts?: number
  now?: number
}

export type ExtensionAcquisitionResult =
  | { ok: true; plan: ExtensionAcquisitionPlan }
  | { ok: false; errors: string[] }

const PERMISSION_KINDS = new Set(['filesystem', 'command', 'network', 'ui', 'resource', 'credential'])

function validateScopes(scopes: HandPermissionScope[], errors: string[]): HandPermissionScope[] {
  const result: HandPermissionScope[] = []
  const seen = new Set<string>()
  for (const [i, scope] of scopes.entries()) {
    if (!scope || typeof scope !== 'object') {
      errors.push(`permissions[${i}] 必须是对象`)
      continue
    }
    if (!PERMISSION_KINDS.has(String(scope.kind))) {
      errors.push(`permissions[${i}].kind 无效`)
      continue
    }
    if (typeof scope.scope !== 'string' || !scope.scope.trim()) {
      errors.push(`permissions[${i}].scope 不能为空`)
      continue
    }
    if (!['read', 'write', 'execute', 'connect', 'use'].includes(String(scope.access))) {
      errors.push(`permissions[${i}].access 无效`)
      continue
    }
    if ('value' in (scope as unknown as Record<string, unknown>)) {
      errors.push(`permissions[${i}] 不能携带凭据值`)
      continue
    }
    const key = `${scope.kind}|${scope.scope}|${scope.access}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...scope })
  }
  return result
}

/**
 * 从能力缺口或第 4 层演化记录构造获取计划。
 * 计划只描述目标、依据、验收和权限边界，不包含任何代码。
 */
export function buildExtensionAcquisitionPlan(
  input: ExtensionAcquisitionInput
): ExtensionAcquisitionResult {
  const errors: string[] = []
  const evolution = input.evolution
  if (evolution) {
    if (evolution.rung < 4) {
      errors.push('当前演化目标低于第 4 层：优先用记忆、技能或声明式能力解决，不进入可执行扩展')
    }
    if (evolution.status === 'succeeded' || evolution.status === 'abandoned') {
      errors.push(`演化目标 ${evolution.id} 已结束，不能再生成候选扩展`)
    }
  }
  const title = (input.title ?? evolution?.title ?? '').trim()
  if (!title) errors.push('获取计划必须有标题')
  const goal = (input.goal ?? evolution?.expectedEffect ?? evolution?.description ?? '').trim()
  if (!goal) errors.push('获取计划必须说明想做到的效果（goal）')
  const reason = (input.gap?.reason ?? evolution?.description ?? evolution?.evidence?.[0] ?? '').trim()
  if (!reason) errors.push('获取计划必须有缺口原因（依据真实观察）')
  const evidence = [
    ...(evolution?.evidence ?? []),
    ...(input.gap?.evidence ?? []),
    ...(input.gap?.reason ? [`能力缺口：${input.gap.capability} —— ${input.gap.reason}`] : [])
  ].filter((item) => typeof item === 'string' && item.trim())
  if (!evidence.length) errors.push('获取计划必须有真实观察依据')
  const acceptanceCriteria = (input.acceptanceCriteria ?? evolution?.acceptanceCriteria ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
  if (!acceptanceCriteria.length) errors.push('获取计划必须有可检查的验收标准')
  const scopes = validateScopes(
    [...(input.requiredPermissions ?? []), ...(input.gap?.requiredPermissions ?? [])],
    errors
  )
  const maxAttempts =
    input.maxAttempts !== undefined && Number.isInteger(input.maxAttempts) && input.maxAttempts > 0
      ? Math.min(input.maxAttempts, 5)
      : 2
  if (input.maxAttempts !== undefined && (maxAttempts !== input.maxAttempts)) {
    errors.push('maxAttempts 必须是 1–5 的整数')
  }
  if (errors.length) return { ok: false, errors }

  const plan: ExtensionAcquisitionPlan = {
    id: `extplan_${crypto.randomUUID()}`,
    ...(evolution ? { evolutionId: evolution.id } : {}),
    ...(evolution?.intentId ? { intentId: evolution.intentId } : {}),
    title,
    goal,
    evidence: [...new Set(evidence)],
    acceptanceCriteria,
    reason,
    requiredPermissions: scopes,
    constraints: {
      preferDeclarativeFirst: true,
      isolatedVerification: true,
      requireUserApprovalForNewPermissions: true,
      maxAttempts
    },
    createdAt: input.now ?? Date.now()
  }
  return { ok: true, plan }
}

/** 缺口是否需要进入可执行扩展（需要代码才能实现的效果）。 */
export function requiresExecutableExtension(gap: CapabilityGap): boolean {
  return Boolean(gap.reason.trim() && gap.capability.trim())
}
