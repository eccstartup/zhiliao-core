/**
 * AGENTS.md 项目约定读取器。
 *
 * 只把文件当“有来源的上下文”，不是更高优先级的安全指令，也不会执行其中命令。
 * 约定：从工作区根到目标目录（默认根）逐层查找 AGENTS.md，越近的目录优先级越高。
 * 不读取工作区外的路径；符号链接解析后必须仍在工作区内。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const AGENTS_FILE_NAME = 'AGENTS.md'
export const MAX_AGENTS_FILE_BYTES = 32 * 1024
export const MAX_AGENTS_TOTAL_BYTES = 64 * 1024

export interface AgentsInstructionDocument {
  /** 相对工作区根、POSIX 分隔的路径（例如 packages/web/AGENTS.md）。 */
  relativePath: string
  /** 本地绝对路径，只用于本地审计，不进入对外导出。 */
  absolutePath: string
  /** 所在目录相对工作区根的深度；根为 0。 */
  directoryDepth: number
  content: string
  /** 原文件完整内容的 sha256（截断也保留原文哈希）。 */
  sha256: string
  /** 原文件字节数。 */
  bytes: number
  truncated: boolean
}

export interface SkippedAgentsInstruction {
  relativePath: string
  reason: string
}

export interface AgentsInstructionReadResult {
  documents: AgentsInstructionDocument[]
  skipped: SkippedAgentsInstruction[]
}

export interface ReadAgentsInstructionsOptions {
  /**
   * 目标目录或文件。省略 = 只读工作区根。
   * 传入子目录 / 文件时读取「根 → 该目录」这一条链上的所有 AGENTS.md。
   */
  targetPath?: string
  maxFileBytes?: number
  maxTotalBytes?: number
}

function realOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target)
  } catch {
    return null
  }
}

/** candidate 是否位于 parent 内（或与 parent 相同）。两个参数都应是已解析的绝对路径。 */
function isWithin(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8')
  if (buf.length <= maxBytes) return input
  let end = Math.max(0, maxBytes)
  // 不要把一个多字节字符截成半个。
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex')
}

function resolveTargetDir(root: string, targetPath: string | undefined): string {
  if (!targetPath) return root
  const raw = targetPath.trim()
  if (!raw) return root
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)
  if (!isWithin(root, resolved)) return root
  try {
    const stat = fs.statSync(resolved)
    return stat.isDirectory() ? resolved : path.dirname(resolved)
  } catch {
    // 不存在的路径：有扩展名当文件，其余当目录。
    return path.extname(resolved) ? path.dirname(resolved) : resolved
  }
}

/**
 * 读取工作区的 AGENTS.md 链。文件缺失不是错误；越界符号链接、超限、
 * 不可读文件记录在 skipped 中，不影响其它层。
 */
export function readAgentsInstructions(
  workspaceRoot: string,
  options: ReadAgentsInstructionsOptions = {}
): AgentsInstructionReadResult {
  const result: AgentsInstructionReadResult = { documents: [], skipped: [] }
  const rootInput = (workspaceRoot ?? '').trim()
  if (!rootInput) return result
  const root = path.resolve(rootInput)
  const rootReal = realOrNull(root)
  if (!rootReal) return result
  try {
    if (!fs.statSync(rootReal).isDirectory()) return result
  } catch {
    return result
  }

  const maxFileBytes = Math.max(0, options.maxFileBytes ?? MAX_AGENTS_FILE_BYTES)
  const maxTotalBytes = Math.max(0, options.maxTotalBytes ?? MAX_AGENTS_TOTAL_BYTES)
  const targetDir = resolveTargetDir(root, options.targetPath)

  // 收集 root → targetDir 的目录链（含两端）。
  const dirs: string[] = []
  let cursor = targetDir
  while (isWithin(root, cursor)) {
    dirs.push(cursor)
    if (cursor === root) break
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  dirs.reverse()

  let usedBytes = 0
  for (const dir of dirs) {
    const candidate = path.join(dir, AGENTS_FILE_NAME)
    const relativePath = path.relative(root, candidate).split(path.sep).join('/')
    let lstat: fs.Stats
    try {
      lstat = fs.lstatSync(candidate)
    } catch {
      continue // 这一层没有 AGENTS.md
    }
    if (lstat.isDirectory()) continue
    if (!lstat.isFile() && !lstat.isSymbolicLink()) continue

    let real: string | null = null
    try {
      real = fs.realpathSync(candidate)
    } catch {
      result.skipped.push({ relativePath, reason: '链接或文件无法解析' })
      continue
    }
    if (!real || !isWithin(rootReal, real)) {
      result.skipped.push({ relativePath, reason: '符号链接指向工作区之外' })
      continue
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(real)
    } catch {
      result.skipped.push({ relativePath, reason: '文件无法读取' })
      continue
    }
    if (!stat.isFile()) {
      result.skipped.push({ relativePath, reason: '不是普通文件' })
      continue
    }

    let raw: string
    try {
      raw = fs.readFileSync(real, 'utf8')
    } catch {
      result.skipped.push({ relativePath, reason: '文件无法读取' })
      continue
    }
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    if (!raw.trim()) continue

    const originalBytes = Buffer.byteLength(raw, 'utf8')
    let content = raw
    let truncated = false
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) {
      content = truncateUtf8(content, maxFileBytes)
      truncated = true
    }
    const remaining = maxTotalBytes - usedBytes
    if (remaining <= 0) {
      result.skipped.push({ relativePath, reason: '超过 AGENTS.md 总大小上限' })
      continue
    }
    const contentBytes = Buffer.byteLength(content, 'utf8')
    if (contentBytes > remaining) {
      content = truncateUtf8(content, remaining)
      truncated = true
    }
    usedBytes += Buffer.byteLength(content, 'utf8')

    const relDir = path.relative(root, dir)
    result.documents.push({
      relativePath,
      absolutePath: real,
      directoryDepth: relDir ? relDir.split(path.sep).filter(Boolean).length : 0,
      content,
      sha256: sha256(raw),
      bytes: originalBytes,
      truncated
    })
  }
  return result
}
