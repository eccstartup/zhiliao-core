/**
 * 自我长出手脚的默认运行时编排。
 *
 * 流程：能力缺口 / 演化计划 → 作者写出候选扩展 → 通过宿主代码工作区写入
 * → 在临时权限 / 临时环境中一致性检查与验证 → 安装 → 在预授权范围内启用
 * → 刷新自我模型。每一步失败都给出真实原因；超出预授权范围时停下来说明
 * 需要什么，不自行授权。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { ExtensionAcquisitionPlan } from '../self/extension-growth.js'
import type { HandPermissionScope } from '../extensions/types.js'
import { isSafeExtensionPath } from '../extensions/types.js'
import type { EvolutionManager } from '../self/reflection.js'
import type { SelfEvolutionRecord } from '../self/continuity.js'
import { createNodeCodeWorkspaceHost } from '../code/node-host.js'
import type { Model } from '../session.js'
import type { SourceMessage } from '../routerplusClient.js'
import {
  ExtensionRuntime,
  type ExtensionDescriptorView,
  type ExtensionIntegrationResult,
  type ExtensionVerificationResult
} from './extension-runtime.js'

export interface ExtensionAuthorFile {
  path: string
  content: string
}

export interface ExtensionAuthorRequest {
  plan: ExtensionAcquisitionPlan
  signal?: AbortSignal
  attempt: number
  maxAttempts: number
  /** 候选版本目录；作者只通过宿主代码工作区写这里。 */
  candidateDirectory: string
  /** 建议的扩展 id，便于模型保持一致；作者也可以自行选择合法 id。 */
  suggestedId: string
  /** 宿主当前预授权的范围；声明超出这些范围的权限会导致停下说明。 */
  preauthorizedScopes: HandPermissionScope[]
  existingTools: string[]
  acceptanceCriteria: string[]
  previousFailure?: string
}

export interface ExtensionAuthorResult {
  files: ExtensionAuthorFile[]
  summary?: string
}

export type ExtensionAuthor = (request: ExtensionAuthorRequest) => Promise<ExtensionAuthorResult>

export interface ExtensionGrowthOptions {
  plan: ExtensionAcquisitionPlan
  runtime: ExtensionRuntime
  author: ExtensionAuthor
  /** 候选目录的根；默认 <runtime.root>/growth/candidates/<planId>。 */
  candidateRoot?: string
  /** 演化记录；成功 / 失败与尝试次数写入连续自我。 */
  evolution?: { manager: EvolutionManager; id: string }
  /** 启用后刷新自我模型（例如重新感知）。 */
  refresh?: (input: {
    extensionId: string
    version: string
    descriptors: ExtensionDescriptorView[]
  }) => Promise<void> | void
  /** 只在宿主 / 用户明确同意时自动授权新增权限；默认 false。 */
  approveNewPermissions?: boolean
  signal?: AbortSignal
}

export interface ExtensionGrowthCandidateResult {
  attempt: number
  candidateDirectory: string
  authorSummary?: string
  filesWritten: string[]
  verification?: ExtensionVerificationResult
  errors: string[]
}

export type ExtensionGrowthResult =
  | {
      ok: true
      status: 'activated'
      plan: ExtensionAcquisitionPlan
      extensionId: string
      version: string
      candidateDirectory: string
      attempts: number
      verification: ExtensionVerificationResult
      integration?: ExtensionIntegrationResult
      descriptors: ExtensionDescriptorView[]
      candidates: ExtensionGrowthCandidateResult[]
    }
  | {
      ok: false
      status: 'needs-approval'
      plan: ExtensionAcquisitionPlan
      extensionId: string
      version: string
      candidateDirectory: string
      attempts: number
      missing: HandPermissionScope[]
      reason: string
      verification?: ExtensionVerificationResult
      candidates: ExtensionGrowthCandidateResult[]
    }
  | {
      ok: false
      status: 'failed'
      plan: ExtensionAcquisitionPlan
      stage: 'author' | 'write' | 'verify' | 'install' | 'activate'
      attempts: number
      candidateDirectory?: string
      errors: string[]
      verification?: ExtensionVerificationResult
      integration?: ExtensionIntegrationResult
      candidates: ExtensionGrowthCandidateResult[]
    }

function slugifyId(plan: ExtensionAcquisitionPlan): string {
  const ascii = plan.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const suffix = crypto.createHash('sha256').update(plan.id).digest('hex').slice(0, 8)
  return ascii ? `ext:${ascii}-${suffix}` : `ext:acquired-${suffix}`
}

function validateAuthorFiles(files: unknown): { ok: true; files: ExtensionAuthorFile[] } | { ok: false; error: string } {
  if (!Array.isArray(files) || !files.length) return { ok: false, error: '作者没有返回任何文件' }
  const seen = new Set<string>()
  const out: ExtensionAuthorFile[] = []
  let total = 0
  for (const [i, item] of files.entries()) {
    if (!item || typeof item !== 'object') return { ok: false, error: `files[${i}] 不是对象` }
    const file = item as Partial<ExtensionAuthorFile>
    if (typeof file.path !== 'string' || !isSafeExtensionPath(file.path)) {
      return { ok: false, error: `files[${i}].path 必须是扩展根目录内的相对路径` }
    }
    if (typeof file.content !== 'string') return { ok: false, error: `files[${i}].content 必须是字符串` }
    if (seen.has(file.path)) return { ok: false, error: `文件路径重复：${file.path}` }
    seen.add(file.path)
    total += Buffer.byteLength(file.content, 'utf8')
    if (total > 4 * 1024 * 1024) return { ok: false, error: '候选扩展内容超过 4MB' }
    out.push({ path: file.path, content: file.content })
  }
  return { ok: true, files: out }
}

/** 通过宿主代码工作区把候选文件写入候选目录（带路径与前像校验，不直接写磁盘）。 */
async function writeCandidateFiles(
  candidateDirectory: string,
  files: ExtensionAuthorFile[]
): Promise<{ ok: boolean; filesWritten: string[]; errors: string[] }> {
  fs.mkdirSync(candidateDirectory, { recursive: true, mode: 0o700 })
  const host = createNodeCodeWorkspaceHost({
    root: candidateDirectory,
    trusted: true,
    permission: 'granted',
    allowedCommands: ['node'],
    networkAllowed: false
  })
  const result = await host.applyPatch({
    changes: files.map((file) => ({ path: file.path, kind: 'create' as const, content: file.content }))
  })
  if (!result.ok) {
    return {
      ok: false,
      filesWritten: result.filesChanged,
      errors: [result.error?.message ?? '写入候选扩展失败']
    }
  }
  return { ok: true, filesWritten: result.filesChanged, errors: [] }
}

/**
 * 执行一次「获得执行能力」的演化。返回真实阶段结果，不抛出到内核。
 * 作者失败、验证失败都算一次尝试；达到上限后停下。
 */
export async function runExtensionGrowth(options: ExtensionGrowthOptions): Promise<ExtensionGrowthResult> {
  const { plan, runtime, author } = options
  options.signal?.throwIfAborted()
  await runtime.initialize()
  const maxAttempts = Math.max(1, plan.constraints.maxAttempts ?? 2)
  const baseRoot =
    options.candidateRoot ?? path.join(runtime.root, 'growth', 'candidates', plan.id)
  const candidateRoot = path.resolve(baseRoot)
  const candidates: ExtensionGrowthCandidateResult[] = []
  const suggestedId = slugifyId(plan)
  const existingTools = runtime.toolNames().map((item) => item.name)
  let previousFailure: string | undefined
  let verification: ExtensionVerificationResult | undefined
  let candidateDirectory: string | undefined

  const recordFailure = (reason: string) => {
    if (options.evolution) {
      options.evolution.manager.completeEvolution(options.evolution.id, {
        ok: false,
        failureReason: reason
      })
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    options.signal?.throwIfAborted()
    candidateDirectory = path.join(candidateRoot, `attempt-${attempt}`)
    // 每次尝试用全新目录，避免上一次候选的半成品影响本次判定。
    try {
      fs.rmSync(candidateDirectory, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    fs.mkdirSync(candidateDirectory, { recursive: true, mode: 0o700 })
    if (options.evolution) {
      // 失败后被重置为 accepted 的记录进入下一次尝试；proposed 记录第一次进入。
      const status = options.evolution.manager.get(options.evolution.id)?.status
      if (status === 'accepted' || status === 'proposed' || status === 'executing') {
        options.evolution.manager.startEvolution(options.evolution.id)
      }
    }
    const candidate: ExtensionGrowthCandidateResult = {
      attempt,
      candidateDirectory,
      filesWritten: [],
      errors: []
    }
    candidates.push(candidate)

    let authored: ExtensionAuthorResult
    try {
      authored = await author({
        plan,
        signal: options.signal,
        attempt,
        maxAttempts,
        candidateDirectory,
        suggestedId,
        preauthorizedScopes: runtime.policySnapshot.scopes,
        existingTools,
        acceptanceCriteria: plan.acceptanceCriteria,
        ...(previousFailure ? { previousFailure } : {})
      })
    } catch (err) {
      const message = `作者失败：${err instanceof Error ? err.message : String(err)}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return {
          ok: false,
          status: 'failed',
          plan,
          stage: 'author',
          attempts: attempt,
          candidateDirectory,
          errors: [message],
          candidates
        }
      }
      continue
    }
    options.signal?.throwIfAborted()
    candidate.authorSummary = authored.summary
    const valid = validateAuthorFiles(authored.files)
    if (!valid.ok) {
      const message = `作者产物无效：${valid.error}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return { ok: false, status: 'failed', plan, stage: 'author', attempts: attempt, candidateDirectory, errors: [message], candidates }
      }
      continue
    }
    const written = await writeCandidateFiles(candidateDirectory, valid.files)
    candidate.filesWritten = written.filesWritten
    if (!written.ok) {
      const message = `候选写入失败：${written.errors.join('；')}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return { ok: false, status: 'failed', plan, stage: 'write', attempts: attempt, candidateDirectory, errors: [message], candidates }
      }
      continue
    }

    // 隔离验证（结构与契约一致性 + 声明的只读验证用例）。
    verification = await runtime.verifyDirectory(candidateDirectory)
    candidate.verification = verification
    if (!verification.ok) {
      const message = `隔离验证失败：${verification.errors.join('；')}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return {
          ok: false,
          status: 'failed',
          plan,
          stage: 'verify',
          attempts: attempt,
          candidateDirectory,
          errors: [message],
          verification,
          candidates
        }
      }
      continue
    }

    // 安装（受管版本目录；安装内部还会再验证一次）并按策略启用。
    options.signal?.throwIfAborted()
    const install = await runtime.installFromDirectory(candidateDirectory, {
      activate: true,
      approve: options.approveNewPermissions === true
    })
    if (!install.ok) {
      const message = `安装失败：${install.errors.join('；')}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return {
          ok: false,
          status: 'failed',
          plan,
          stage: install.stage === 'verify' ? 'verify' : 'install',
          attempts: attempt,
          candidateDirectory,
          errors: [message],
          ...(install.verification ? { verification: install.verification } : {}),
          candidates
        }
      }
      continue
    }
    // 安装动作可能因为宿主策略 autoActivate=false 而没有尝试启用。
    // 自生长仍要按同一权限边界显式尝试一次：预授权范围内启用，缺权限就停下。
    const activation =
      install.activation ??
      (await runtime.activate(install.id, {
        version: install.version,
        approve: options.approveNewPermissions === true
      }))
    if (!activation || !activation.ok) {
      if (activation && !activation.ok && (activation.code === 'needs_approval' || activation.code === 'missing_credential')) {
        // 这是权限边界，不是代码失败：保留已安装候选，退回待定并说明需要什么。
        if (options.evolution) {
          options.evolution.manager.waitForApproval(options.evolution.id, {
            reason: activation.reason,
            extensionId: install.id,
            missing: (activation.missing ?? []).map(
              (scope) => `${scope.kind}:${scope.scope}:${scope.access}`
            )
          })
        }
        return {
          ok: false,
          status: 'needs-approval',
          plan,
          extensionId: install.id,
          version: install.version,
          candidateDirectory,
          attempts: attempt,
          missing: activation.missing ?? [],
          reason: activation.reason,
          verification: install.verification,
          candidates
        }
      }
      const message = `启用失败：${activation && !activation.ok ? activation.reason : '扩展安装后未启用'}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return {
          ok: false,
          status: 'failed',
          plan,
          stage: 'activate',
          attempts: attempt,
          candidateDirectory,
          errors: [message],
          verification: install.verification,
          candidates
        }
      }
      continue
    }

    // 批准 / 启用后：只对需要真实副作用、网络或凭据的延迟用例做集成验证。
    // 只读用例已在隔离环境验证；没有对应用例的真实行为会明确记为未自动验证。
    let integration: ExtensionIntegrationResult | undefined
    try {
      integration = await runtime.verifyActiveExtension(install.id, {
        ...(options.signal ? { signal: options.signal } : {})
      })
    } catch (err) {
      integration = {
        ok: false,
        ran: false,
        id: install.id,
        version: install.version,
        checks: [],
        errors: [err instanceof Error ? err.message : String(err)],
        verifiedAt: Date.now(),
        unverified: []
      }
    }
    if (!integration.ok) {
      try {
        await runtime.disable(install.id)
      } catch {
        /* 集成验证失败时尽量停用；记录失败原因不依赖停用结果 */
      }
      const message = `批准后的集成验证失败：${integration.errors.join('；')}`
      candidate.errors.push(message)
      recordFailure(message)
      previousFailure = message
      if (attempt >= maxAttempts) {
        return {
          ok: false,
          status: 'failed',
          plan,
          stage: 'activate',
          attempts: attempt,
          candidateDirectory,
          errors: [message],
          verification: install.verification,
          integration,
          candidates
        }
      }
      continue
    }
    const descriptors = runtime.describe()
    if (options.refresh) {
      await options.refresh({ extensionId: install.id, version: install.version, descriptors })
    }
    if (options.evolution) {
      const integrationText = integration?.ran
        ? '；真实环境集成验证通过'
        : integration?.unverified?.length
          ? `；未在安装前 / 自动验证覆盖的真实行为：${integration.unverified.join('；')}`
          : '；仅验证了声明用例，其余行为由真实任务确认'
      options.evolution.manager.completeEvolution(options.evolution.id, {
        ok: true,
        verification: `扩展 ${install.id}@${install.version} 已安装、验证并启用${integrationText}`,
        candidate: {
          expectedChange: plan.goal,
          installPath: `${install.id}@${install.version}`
        }
      })
    }
    return {
      ok: true,
      status: 'activated',
      plan,
      extensionId: install.id,
      version: install.version,
      candidateDirectory,
      attempts: attempt,
      verification: verification!,
      ...(integration ? { integration } : {}),
      descriptors,
      candidates
    }
  }
  void verification
  return {
    ok: false,
    status: 'failed',
    plan,
    stage: 'author',
    attempts: maxAttempts,
    ...(candidateDirectory ? { candidateDirectory } : {}),
    errors: [previousFailure ?? '未知失败'],
    candidates
  }
}

export interface ExtensionGrowthApprovalReconciliation {
  ok: boolean
  extensionId?: string
  version?: string
  reason?: string
}

/**
 * 用户 / 宿主补齐权限或凭据后，用运行时真实状态把等待中的演化结算为成功。
 * 只认实际 active 的扩展，不因为批准动作本身或模型自述而记成功。
 */
export function reconcileExtensionGrowthApproval(options: {
  runtime: ExtensionRuntime
  manager: EvolutionManager
  evolution: SelfEvolutionRecord
}): ExtensionGrowthApprovalReconciliation {
  const pending = options.evolution.pendingApproval
  if (!pending?.extensionId) return { ok: false, reason: '没有等待授权的扩展' }
  if (options.evolution.status === 'succeeded' || options.evolution.status === 'abandoned') {
    return { ok: false, extensionId: pending.extensionId, reason: '演化目标已结束' }
  }
  const summary = options.runtime.list().find((item) => item.id === pending.extensionId)
  if (!summary || !summary.enabled || summary.status !== 'active') {
    return { ok: false, extensionId: pending.extensionId, reason: '扩展尚未启用' }
  }
  const version = summary.activeVersion ?? summary.version ?? 'unknown'
  try {
    options.manager.completeEvolution(options.evolution.id, {
      ok: true,
      verification: `扩展 ${pending.extensionId}@${version} 已由用户 / 宿主授权并启用`,
      candidate: {
        expectedChange: options.evolution.expectedEffect ?? options.evolution.title,
        installPath: `${pending.extensionId}@${version}`
      }
    })
    return { ok: true, extensionId: pending.extensionId, version }
  } catch (err) {
    return {
      ok: false,
      extensionId: pending.extensionId,
      reason: `记录授权结果失败：${err instanceof Error ? err.message : String(err)}`
    }
  }
}

/** 生成给模型的扩展作者提示（JSON 输出约定与权限边界）。 */
export function buildExtensionAuthorPrompt(request: ExtensionAuthorRequest): SourceMessage[] {
  const scopes = request.preauthorizedScopes.length
    ? request.preauthorizedScopes.map((s) => `${s.kind}:${s.scope}:${s.access}`).join('、')
    : '（除扩展自己的数据目录外没有额外权限）'
  const system = [
    '你是知了的内核，正在为当前确实缺少的执行能力编写一个可执行扩展。',
    '只能输出一个 JSON 对象，不要输出解释文字或 Markdown 代码块：',
    '{"summary":"一句话说明","files":[{"path":"manifest.json","content":"..."},{"path":"main.mjs","content":"..."}]}',
    '',
    '清单必须包含：',
    '- formatVersion: 1；id 形如 ext:xxx（建议使用给定 suggestedId）；name、version（x.y.z）、description；',
    '- runtime: { kind: "node", entry: "main.mjs" }；',
    '- permissions: { scopes: [...], credentials: [] }；',
    '- tools: [{ contract: <统一手脚契约>, inputSchema: {...} }]；',
    '  contract 必须包含 contractVersion: 1、adapterInterfaceVersion: 1、kind: "tool"、identity（id 以扩展 id + ":tool:" 开头，namespace 与 packageId 等于扩展 id，origin: "generated" 或 "local"）、provides、semantics、permissions、readiness（declared/installed/available/authorized/verified 均为布尔值）、health、invocation、audit、tool（name/risk/source）。',
    '  contract 的完整形状示例（请逐字段采用同样结构，不要省略任何字段）：',
    '  {"contractVersion":1,"adapterInterfaceVersion":1,"kind":"tool","identity":{"id":"ext:xxx:tool:sum","namespace":"ext:xxx","name":"sum","description":"计算两个整数之和","provider":"zhiliao-generated","packageId":"ext:xxx","origin":"generated","version":"1.0.0"},"provides":["sum"],"semantics":{"mode":"observe","readOnly":true,"mutates":[],"externalSideEffect":false,"previewable":false,"reversible":"yes","safeToRetry":true,"input":"两个整数 a 与 b","output":"它们的和","effectTracking":"none"},"permissions":{"scopes":[],"credentials":[]},"readiness":{"declared":true,"installed":false,"available":false,"authorized":false,"verified":false},"health":{"state":"ready"},"invocation":{"timeoutMs":5000,"cancelable":true,"concurrency":1,"progress":false,"partialResults":false},"audit":{"logArguments":false,"redactFields":[],"trace":true},"tool":{"name":"sum","risk":"safe","source":"custom"}}',
    '  需要权限时在 permissions.scopes 里按 filesystem / command / network / ui / resource / credential 声明，每项包含 kind、scope、access（read / write / execute / connect / use）、required（布尔值）；不确定就声明为空数组。',
    '  保持产物短小：main.mjs 只写必要逻辑，manifest 字段不要加注释或多余说明；整个 JSON 必须一次输出完整、可被 JSON.parse 解析。',
    '- checks: [{ name, tool, args }]，只能针对只读且无外部副作用的工具，安装前会在隔离环境里自动运行。',
    '',
    '入口 main.mjs 必须导出：export async function createExtension(context) { return { tools: { 工具名: async (args, ctx) => ({ ok: true, content: "..." }) } } }',
    '只使用 Node 内置模块；不要访问网络、用户目录、凭据或内核内部；需要文件时只使用 context.dataDir 或在声明并已获授权的文件范围内读写。',
    '能做纯计算就不要申请权限。超出预授权范围的权限可以作为声明，但运行时会停下等待用户决定。',
    '',
    `预授权范围：${scopes}`,
    `现有工具（避免重名）：${request.existingTools.join('、') || '（无）'}`
  ].join('\n')
  const user = [
    `能力目标：${request.plan.goal}`,
    `缺口原因：${request.plan.reason}`,
    `依据：${request.plan.evidence.join('；')}`,
    `验收标准：${request.acceptanceCriteria.join('；')}`,
    `这是第 ${request.attempt}/${request.maxAttempts} 次尝试。`,
    ...(request.previousFailure ? [`上次失败的真实结果：${request.previousFailure}`, '请依据失败原因修正，不要重复同样的错误。'] : [])
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ]
}

function parseAuthorJson(text: string): ExtensionAuthorResult {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) throw new Error('模型没有返回 JSON 扩展产物')
    parsed = JSON.parse(candidate.slice(start, end + 1))
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('扩展产物必须是 JSON 对象')
  const value = parsed as { files?: unknown; summary?: unknown }
  if (!Array.isArray(value.files)) throw new Error('扩展产物缺少 files 数组')
  const files: ExtensionAuthorFile[] = []
  for (const [i, item] of value.files.entries()) {
    if (!item || typeof item !== 'object') throw new Error(`files[${i}] 不是对象`)
    const file = item as { path?: unknown; content?: unknown }
    if (typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new Error(`files[${i}] 需要字符串 path 与 content`)
    }
    files.push({ path: file.path, content: file.content })
  }
  return { files, ...(typeof value.summary === 'string' ? { summary: value.summary } : {}) }
}

/**
 * 模型驱动的作者：让内核模型按提示产出完整候选文件，由宿主校验后写入候选目录。
 * 不调用任何工具；候选的字节写入、验证、安装仍由运行时完成。
 */
export function createModelExtensionAuthor(options: {
  model: Model
  signal?: AbortSignal
  /** 单次作者调用的超时；默认 120 秒。 */
  timeoutMs?: number
}): ExtensionAuthor {
  return async (request) => {
    const messages = buildExtensionAuthorPrompt(request)
    const signal = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs ?? 120_000),
      ...(options.signal ? [options.signal] : []),
      ...(request.signal ? [request.signal] : [])
    ])
    const response = await options.model(messages, [], signal)
    if (!response.text?.trim()) throw new Error('模型没有返回扩展产物')
    return parseAuthorJson(response.text)
  }
}
