/**
 * 代码能力包的跨宿主语义。
 *
 * 内核只定义工作区、补丁、变更集、前像与验证结果；
 * 目录是否可用、能否写、能运行什么、能否联网由宿主决定。
 * 不依赖 Electron、macOS、具体 Git 安装位置或用户凭据。
 */

import type { HandEffect, HandError } from '../self/contract.js'

export interface CodeWorkspaceInfo {
  root: string
  readable: boolean
  writable: boolean
  /** 用户是否明确把仓库登记为受信任；自动演化只对受信任仓库开放。 */
  trusted?: boolean
  vcs?: 'git' | 'none' | 'unknown'
  branch?: string
  /** 当前工作树路径（独立工作树时与 root 可能不同）。 */
  worktree?: string
  /** 是否是独立工作树（linked worktree），而不是用户当前工作区。 */
  isolatedWorktree?: boolean
  /** 同仓库的主工作区路径（若可得知）。 */
  mainWorkspace?: string
  dirty?: boolean
  changedFiles?: string[]
  /** 工具链名称 → 是否可用 / 版本。 */
  toolchains?: Record<string, boolean | string>
  /** 宿主允许执行的命令前缀；省略表示由宿主逐次策略判断。 */
  allowedCommands?: string[]
  networkAllowed?: boolean
  /** 是否有可用的验证方式（测试 / 构建命令）。 */
  validationAvailable?: boolean
  /** 宿主是否允许写入（权限确认）；缺失时由就绪检查与权限确认决定。 */
  permission?: 'granted' | 'denied' | 'unknown'
  note?: string
}

export interface CodeFileReadOptions {
  maxBytes?: number
  /** 1 起的起始行。 */
  startLine?: number
  endLine?: number
  signal?: AbortSignal
}

export interface CodeFileContent {
  path: string
  content: string
  sha256: string
  bytes: number
  truncated: boolean
  /** 读到的行范围（1 起）；整文件时省略。 */
  startLine?: number
  endLine?: number
}

export interface CodeFilePreimage {
  path: string
  exists: boolean
  sha256?: string
  bytes?: number
  /** 小文件的前像正文，用于可逆 / 核对；大文件可能省略。 */
  content?: string
  truncated?: boolean
}

export type CodeChangeKind = 'create' | 'update' | 'delete'

export interface CodeFilePatch {
  path: string
  kind: CodeChangeKind
  /** update 时：精确匹配的旧文本与替换文本（必须唯一匹配）。 */
  find?: string
  replace?: string
  /** create / update 时：完整新内容（update 时需同时提供 expectedSha256）。 */
  content?: string
  /** update 必须确认的旧文件 sha256；create 必须为不存在。 */
  expectedSha256?: string
}

export interface CodeChange {
  path: string
  kind: CodeChangeKind
  before: CodeFilePreimage
  after:
    | { exists: false }
    | { exists: true; sha256?: string; bytes?: number; content?: string }
  additions?: number
  deletions?: number
}

export interface CodeChangeSet {
  id: string
  taskId?: string
  workspaceRoot: string
  createdAt: number
  changes: CodeChange[]
  /** 是否可以通过前像恢复。 */
  reversible: boolean
}

export interface CodePatchRequest {
  changes: CodeFilePatch[]
  /** 只计算并返回将要发生的变更，不写入。 */
  dryRun?: boolean
  /** 宿主 / 调用方要求核对的前像；与实际不符时不做任何写入。 */
  expectedPreimages?: CodeFilePreimage[]
  taskId?: string
  signal?: AbortSignal
}

export interface CodePatchResult {
  ok: boolean
  changeSet?: CodeChangeSet
  filesChanged: string[]
  effect: HandEffect
  error?: HandError
}

export interface CodeCommandResult {
  ok: boolean
  command: string
  args: string[]
  cwd: string
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut?: boolean
  cancelled?: boolean
  error?: string
}

export interface CodeCommandRequest {
  command: string
  args?: string[]
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** 期望的退出码；默认 0。 */
  expectedExitCodes?: number[]
  env?: Record<string, string>
}

export interface CodeSearchMatch {
  path: string
  line: number
  column?: number
  text: string
}

export interface CodeSearchOptions {
  path?: string
  maxResults?: number
  /** 大小写敏感；默认 false。 */
  caseSensitive?: boolean
  /** 按正则搜索；默认 false（字面量）。 */
  regex?: boolean
  signal?: AbortSignal
}

export interface CodeDiffResult {
  ok: boolean
  text: string
  truncated?: boolean
  error?: string
}

/**
 * 宿主必须实现的代码工作区接口。内核工具只调用这些方法，
 * 不直接碰 Electron / OS；权限、沙箱、凭据与资源都由宿主决定。
 */
export interface CodeWorkspaceHost {
  describe(options?: { signal?: AbortSignal }): Promise<CodeWorkspaceInfo>
  readFile(path: string, options?: CodeFileReadOptions): Promise<CodeFileContent>
  listFiles(options?: { signal?: AbortSignal; maxFiles?: number }): Promise<string[]>
  search(query: string, options?: CodeSearchOptions): Promise<CodeSearchMatch[]>
  applyPatch(request: CodePatchRequest): Promise<CodePatchResult>
  diff(options?: { signal?: AbortSignal; path?: string }): Promise<CodeDiffResult>
  run(request: CodeCommandRequest): Promise<CodeCommandResult>
}

export interface CodeVerificationCheck {
  name: string
  command: string
  args?: string[]
  cwd?: string
  timeoutMs?: number
  expectedExitCodes?: number[]
}

export interface CodeVerificationCheckResult {
  name: string
  command: string
  args: string[]
  ok: boolean
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  timedOut?: boolean
  cancelled?: boolean
  error?: string
}

export interface CodeVerificationResult {
  ok: boolean
  checks: CodeVerificationCheckResult[]
  summary: string
  effect: HandEffect
}
