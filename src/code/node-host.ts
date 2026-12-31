/**
 * 代码工作区的默认 Node 宿主适配器。
 *
 * 内核代码工具不直接碰操作系统；这个适配器是一个宿主实现：
 * 在给定工作区根内读写普通文件、搜索、应用带前像的补丁、运行受控命令。
 * 它不提供沙箱，不读取用户凭据；目录可用性、信任登记、命令白名单
 * 与权限确认由创建它的宿主传入。
 */

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  CodeChange,
  CodeChangeSet,
  CodeCommandRequest,
  CodeCommandResult,
  CodeDiffResult,
  CodeFileContent,
  CodeFilePatch,
  CodeFilePreimage,
  CodePatchRequest,
  CodePatchResult,
  CodeSearchMatch,
  CodeVerificationResult,
  CodeWorkspaceHost,
  CodeWorkspaceInfo
} from './types.js'

export interface NodeCodeWorkspaceHostOptions {
  root: string
  /** 用户是否明确登记这个仓库为受信任（自动演化只对受信任仓库开放）。 */
  trusted?: boolean
  /** 宿主是否已经确认权限；默认 unknown，由就绪检查把权限确认分开。 */
  permission?: 'granted' | 'denied' | 'unknown'
  allowedCommands?: string[]
  networkAllowed?: boolean
  /** 覆盖环境提供的命令探测；默认查 PATH 中的常见工具链。 */
  toolchains?: Record<string, boolean | string>
  /** 额外环境变量（不会从结果中回显凭据）。 */
  env?: Record<string, string>
  /** 文件树的忽略目录。 */
  ignoreDirs?: string[]
  /** 前像正文保存上限，默认 64 KiB。 */
  preimageContentLimit?: number
}

function sha256(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim()) ?? ''
}

function trimOutput(text: string, limit = 200_000): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit) + `\n…（输出已截断 ${text.length - limit} 字）`, truncated: true }
}

function lineDelta(before: string, after: string): { additions: number; deletions: number } {
  const b = before ? before.split('\n').length : 0
  const a = after ? after.split('\n').length : 0
  return { additions: Math.max(0, a - b), deletions: Math.max(0, b - a) }
}

/** 在 PATH 中查找可执行工具。 */
function findToolchain(name: string): boolean {
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean)
  const suffix = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  return dirs.some((dir) =>
    suffix.some((ext) => {
      try {
        const file = path.join(dir, name + ext)
        fs.accessSync(file, fs.constants.X_OK)
        return fs.statSync(file).isFile()
      } catch {
        return false
      }
    })
  )
}

function git(root: string, args: string[], timeout = 5000): { ok: boolean; stdout: string; stderr: string } {
  // 只调用参数数组，不经 shell；超时 / 不可用均返回失败。
  const result = spawnSyncCompat('git', ['-C', root, ...args], timeout)
  return result
}

function spawnSyncCompat(
  command: string,
  args: string[],
  timeoutMs: number
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const r = spawnSync(command, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024
    })
    return {
      ok: r.status === 0,
      stdout: typeof r.stdout === 'string' ? r.stdout : '',
      stderr: typeof r.stderr === 'string' ? r.stderr : ''
    }
  } catch {
    return { ok: false, stdout: '', stderr: '' }
  }
}

export function createNodeCodeWorkspaceHost(options: NodeCodeWorkspaceHostOptions): CodeWorkspaceHost {
  const root = fs.realpathSync(options.root)
  const gitEnabled = !options.allowedCommands || options.allowedCommands.includes('git')
  const ignoreDirs = new Set(options.ignoreDirs ?? ['.git', 'node_modules'])
  const preimageLimit = options.preimageContentLimit ?? 64 * 1024
  // 不把宿主的全部环境（可能含长期凭据 / API Key）交给代码命令。
  // 只保留运行工具链所需的基本变量；需要额外变量由宿主显式传入。
  const baseEnv: Record<string, string> = {}
  for (const key of [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP',
    'SHELL', 'SYSTEMROOT', 'ComSpec', 'PATHEXT'
  ]) {
    const value = process.env[key]
    if (value !== undefined) baseEnv[key] = value
  }

  function resolvePath(rel: string, allowMissing = false): string {
    if (typeof rel !== 'string' || !rel.trim()) throw new Error('路径不能为空')
    if (path.isAbsolute(rel) || rel.includes('\0')) throw new Error('只允许工作区内的相对路径')
    const lexical = path.resolve(root, rel)
    if (!isInside(root, lexical)) throw new Error(`路径越出工作区：${rel}`)
    try {
      const real = fs.realpathSync(lexical)
      if (!isInside(root, real)) throw new Error(`符号链接指向工作区之外：${rel}`)
      return real
    } catch (err) {
      if (!allowMissing || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      // 新文件：确认最近的已存在父目录真实路径仍在工作区内。
      let parent = path.dirname(lexical)
      while (parent !== root && !fs.existsSync(parent)) parent = path.dirname(parent)
      if (!fs.existsSync(parent)) throw new Error(`工作区根不存在：${root}`)
      const realParent = fs.realpathSync(parent)
      if (!isInside(root, realParent)) throw new Error(`父目录越出工作区：${rel}`)
      return path.join(realParent, path.relative(parent, lexical))
    }
  }

  function relative(abs: string): string {
    return path.relative(root, abs) || '.'
  }

  function readPreimage(abs: string, relPath: string): CodeFilePreimage {
    if (!fs.existsSync(abs)) return { path: relPath, exists: false }
    const stat = fs.lstatSync(abs)
    if (stat.isSymbolicLink()) throw new Error(`不允许通过符号链接修改文件：${relPath}`)
    if (!stat.isFile()) throw new Error(`不是普通文件：${relPath}`)
    const buffer = fs.readFileSync(abs)
    return {
      path: relPath,
      exists: true,
      sha256: sha256(buffer),
      bytes: buffer.length,
      ...(buffer.length <= preimageLimit
        ? { content: buffer.toString('utf8') }
        : { truncated: true })
    }
  }

  function walk(dir: string, out: string[], maxFiles: number): void {
    if (out.length >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return
      if (entry.name.startsWith('.') && ignoreDirs.has(entry.name)) continue
      if (entry.isSymbolicLink()) continue
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue
        walk(abs, out, maxFiles)
      } else if (entry.isFile()) {
        out.push(relative(abs))
      }
    }
  }

  function listAll(maxFiles: number): string[] {
    const out: string[] = []
    walk(root, out, maxFiles)
    return out
  }

  function commandAllowed(request: CodeCommandRequest): boolean {
    const allowed = options.allowedCommands
    if (!allowed) return true
    const argv = [request.command, ...(request.args ?? [])]
    return allowed.some((entry) => entry === request.command ||
      entry.trim().split(/\s+/).every((token, index) => token === argv[index]))
  }

  return {
    async describe() {
      const stat = fs.statSync(root)
      let readable = true
      let writable = true
      try {
        fs.accessSync(root, fs.constants.R_OK)
      } catch {
        readable = false
      }
      try {
        fs.accessSync(root, fs.constants.W_OK)
      } catch {
        writable = false
      }
      let vcs: CodeWorkspaceInfo['vcs'] = 'none'
      let branch: string | undefined
      let worktree: string | undefined
      let isolatedWorktree: boolean | undefined
      let mainWorkspace: string | undefined
      let dirty: boolean | undefined
      let changedFiles: string[] | undefined
      if (gitEnabled && fs.existsSync(path.join(root, '.git'))) {
        const top = git(root, ['rev-parse', '--show-toplevel'])
        if (top.ok) {
          vcs = 'git'
          worktree = top.stdout.trim() || root
          const gitDir = git(root, ['rev-parse', '--absolute-git-dir'])
          const commonDir = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
          if (gitDir.ok && commonDir.ok && gitDir.stdout.trim() !== commonDir.stdout.trim()) {
            isolatedWorktree = true
            const main = path.resolve(path.dirname(commonDir.stdout.trim()))
            if (isInside(root, main) === false) mainWorkspace = main
          } else {
            isolatedWorktree = false
          }
          const head = git(root, ['branch', '--show-current'])
          const resolved = head.ok ? head.stdout.trim() : ''
          if (resolved) branch = resolved
          else {
            const detached = git(root, ['rev-parse', '--short', 'HEAD'])
            if (detached.ok) branch = `(detached ${detached.stdout.trim()})`
          }
          const status = git(root, ['status', '--porcelain'])
          if (status.ok) {
            changedFiles = status.stdout
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean)
              .map((l) => l.replace(/^[A-Z?]{1,2}\s+/, ''))
            dirty = changedFiles.length > 0
          }
        }
      }
      let toolchains: Record<string, boolean | string> = options.toolchains ?? {}
      if (!options.toolchains) {
        toolchains = {}
        for (const name of ['git', 'node', 'npm', 'pnpm', 'python3', 'go', 'cargo', 'swift']) {
          toolchains[name] = findToolchain(name)
        }
      }
      let validationAvailable = false
      try {
        const pkg = JSON.parse(fs.readFileSync(resolvePath('package.json'), 'utf8')) as {
          scripts?: Record<string, string>
        }
        validationAvailable = options.allowedCommands?.length !== 0 && Boolean(pkg.scripts?.test || pkg.scripts?.build || pkg.scripts?.typecheck)
      } catch {
        // 没有 package.json 也可以由外部验证方式检查；默认未知为 false。
      }
      return {
        root,
        readable,
        writable: writable && stat.isDirectory(),
        trusted: options.trusted ?? false,
        vcs,
        ...(branch ? { branch } : {}),
        ...(worktree ? { worktree } : {}),
        ...(isolatedWorktree !== undefined ? { isolatedWorktree } : {}),
        ...(mainWorkspace ? { mainWorkspace } : {}),
        ...(dirty !== undefined ? { dirty } : {}),
        ...(changedFiles ? { changedFiles } : {}),
        toolchains,
        ...(options.allowedCommands ? { allowedCommands: options.allowedCommands } : {}),
        ...(options.networkAllowed !== undefined ? { networkAllowed: options.networkAllowed } : {}),
        validationAvailable,
        permission: options.permission ?? 'unknown'
      }
    },

    async readFile(filePath, readOptions = {}) {
      const abs = resolvePath(filePath)
      const stat = fs.lstatSync(abs)
      if (stat.isSymbolicLink()) throw new Error(`不读取符号链接：${filePath}`)
      if (!stat.isFile()) throw new Error(`不是普通文件：${filePath}`)
      const buffer = fs.readFileSync(abs)
      const digest = sha256(buffer)
      const maxBytes = readOptions.maxBytes ?? 256 * 1024
      let text = buffer.subarray(0, maxBytes).toString('utf8')
      let truncated = buffer.length > maxBytes
      let startLine: number | undefined
      let endLine: number | undefined
      if (readOptions.startLine !== undefined || readOptions.endLine !== undefined) {
        const lines = text.split('\n')
        const start = Math.max(1, readOptions.startLine ?? 1)
        const end = Math.min(lines.length, readOptions.endLine ?? lines.length)
        if (start > end) throw new Error('行范围无效')
        text = lines.slice(start - 1, end).join('\n')
        startLine = start
        endLine = end
        truncated = truncated || start > 1 || end < lines.length
      }
      const result: CodeFileContent = {
        path: relative(abs),
        content: text,
        sha256: digest,
        bytes: buffer.length,
        truncated
      }
      if (startLine !== undefined) result.startLine = startLine
      if (endLine !== undefined) result.endLine = endLine
      return result
    },

    async listFiles(listOptions = {}) {
      return listAll(listOptions.maxFiles ?? 2000)
    },

    async search(query, searchOptions = {}) {
      if (!query) throw new Error('搜索词不能为空')
      const maxResults = searchOptions.maxResults ?? 100
      const matches: CodeSearchMatch[] = []
      const caseSensitive = searchOptions.caseSensitive === true
      const pattern = searchOptions.regex
        ? new RegExp(query, caseSensitive ? '' : 'i')
        : query
      const filterPath = searchOptions.path?.replace(/^\.\//, '')
      for (const file of listAll(2000)) {
        if (searchOptions.signal?.aborted) throw new Error('搜索已取消')
        if (filterPath && !(file === filterPath || file.startsWith(`${filterPath.replace(/\/$/, '')}/`))) continue
        if (matches.length >= maxResults) break
        let buffer: Buffer
        try {
          buffer = fs.readFileSync(path.join(root, file))
        } catch {
          continue
        }
        if (buffer.length > 1024 * 1024 || buffer.includes(0)) continue
        const text = buffer.toString('utf8')
        const lines = text.split('\n')
        for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
          const line = lines[i]
          let column: number | undefined
          if (typeof pattern === 'string') {
            const hay = caseSensitive ? line : line.toLowerCase()
            const needle = caseSensitive ? pattern : pattern.toLowerCase()
            const idx = hay.indexOf(needle)
            if (idx < 0) continue
            column = idx + 1
          } else {
            const m = pattern.exec(line)
            if (!m) continue
            column = (m.index ?? 0) + 1
          }
          matches.push({ path: file, line: i + 1, ...(column ? { column } : {}), text: line.slice(0, 400) })
        }
      }
      return matches
    },

    async applyPatch(request: CodePatchRequest): Promise<CodePatchResult> {
      if (!request.changes?.length) {
        return {
          ok: false,
          filesChanged: [],
          effect: { status: 'not_applied' },
          error: { code: 'invalid_arguments', message: '补丁没有任何变更', retryable: false }
        }
      }
      if (request.signal?.aborted) {
        return {
          ok: false,
          filesChanged: [],
          effect: { status: 'not_applied' },
          error: { code: 'cancelled', message: '补丁已取消', retryable: false }
        }
      }
      const seen = new Set<string>()
      interface Planned {
        patch: CodeFilePatch
        abs: string
        rel: string
        before: CodeFilePreimage
        next: string | undefined
        kind: CodeChange['kind']
      }
      const planned: Planned[] = []
      try {
        for (const patch of request.changes) {
          if (!patch.path || seen.has(patch.path)) {
            throw new Error(`补丁路径无效或重复：${patch.path}`)
          }
          seen.add(patch.path)
          const create = patch.kind === 'create'
          const abs = resolvePath(patch.path, create)
          const rel = relative(abs)
          const before = readPreimage(abs, rel)
          if (create && before.exists) throw new Error(`文件已存在，不能 create：${rel}`)
          if (!create && !before.exists) throw new Error(`文件不存在：${rel}`)
          let next: string | undefined
          let kind: CodeChange['kind'] = patch.kind
          if (patch.kind === 'create') {
            if (patch.content === undefined) throw new Error(`create 需要 content：${rel}`)
            next = patch.content
          } else if (patch.kind === 'update') {
            if (!before.content && before.truncated) {
              throw new Error(`文件过大，无法用补丁修改：${rel}`)
            }
            if (patch.expectedSha256 && patch.expectedSha256 !== before.sha256) {
              throw new Error(`前像哈希不一致，文件可能已被修改：${rel}`)
            }
            if (patch.find !== undefined) {
              if (typeof patch.replace !== 'string') throw new Error(`find/replace 补丁缺少 replace：${rel}`)
              const source = before.content ?? ''
              const first = source.indexOf(patch.find)
              if (first < 0) throw new Error(`没有找到要替换的文本：${rel}`)
              if (source.indexOf(patch.find, first + patch.find.length) >= 0) {
                throw new Error(`要替换的文本不唯一：${rel}`)
              }
              next = source.slice(0, first) + patch.replace + source.slice(first + patch.find.length)
            } else if (patch.content !== undefined) {
              if (!patch.expectedSha256) {
                throw new Error(`整文件 update 必须提供 expectedSha256 以核对前像：${rel}`)
              }
              next = patch.content
            } else {
              throw new Error(`update 需要 find/replace 或 content：${rel}`)
            }
          } else if (patch.kind === 'delete') {
            if (patch.expectedSha256 && patch.expectedSha256 !== before.sha256) {
              throw new Error(`前像哈希不一致，文件可能已被修改：${rel}`)
            }
            next = undefined
          } else {
            throw new Error(`未知补丁类型：${String((patch as { kind?: string }).kind)}`)
          }
          planned.push({ patch, abs, rel, before, next, kind })
        }
        // 调用方要求核对的前像。
        for (const expected of request.expectedPreimages ?? []) {
          const actual = planned.find((p) => p.rel === expected.path || p.patch.path === expected.path)
          if (!actual) throw new Error(`前像核对失败：${expected.path} 不在本次补丁中`)
          if (actual.before.exists !== expected.exists) {
            throw new Error(`前像存在性不一致：${expected.path}`)
          }
          if (expected.sha256 && actual.before.sha256 !== expected.sha256) {
            throw new Error(`前像哈希不一致：${expected.path}`)
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          filesChanged: [],
          effect: { status: 'not_applied' },
          error: { code: 'execution_failed', message, retryable: false }
        }
      }

      const changes: CodeChange[] = planned.map((item) => {
        const beforeText = item.before.content ?? ''
        const afterText = item.next ?? ''
        const delta = lineDelta(beforeText, afterText)
        return {
          path: item.rel,
          kind: item.kind,
          before: item.before,
          after:
            item.next === undefined
              ? { exists: false }
              : {
                  exists: true,
                  sha256: sha256(Buffer.from(item.next, 'utf8')),
                  bytes: Buffer.byteLength(item.next, 'utf8'),
                  content: item.next.length <= preimageLimit ? item.next : undefined
                },
          ...(item.kind === 'update' ? { additions: delta.additions, deletions: delta.deletions } : {})
        }
      })
      const changeSet: CodeChangeSet = {
        id: `changeset_${crypto.randomUUID()}`,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        workspaceRoot: root,
        createdAt: Date.now(),
        changes,
        reversible: changes.every(
          (c) => c.kind === 'create' || (c.before.exists && c.before.content !== undefined)
        )
      }
      if (request.dryRun) {
        return {
          ok: true,
          changeSet,
          filesChanged: [],
          effect: { status: 'not_applied', description: '预览：尚未写入任何文件', id: changeSet.id }
        }
      }
      const filesChanged: string[] = []
      try {
        for (const item of planned) {
          if (request.signal?.aborted) {
            return {
              ok: false,
              changeSet,
              filesChanged,
              effect: {
                status: filesChanged.length ? 'unknown' : 'not_applied',
                description: '补丁执行中被取消',
                id: changeSet.id
              },
              error: { code: 'cancelled', message: '补丁执行已取消', retryable: false }
            }
          }
          if (item.next === undefined) {
            fs.unlinkSync(item.abs)
            filesChanged.push(item.rel)
            continue
          }
          const dir = path.dirname(item.abs)
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
          const tmp = path.join(dir, `.${path.basename(item.abs)}.${process.pid}.${crypto.randomUUID()}.tmp`)
          const existingMode = item.before.exists ? fs.statSync(item.abs).mode : undefined
          fs.writeFileSync(tmp, item.next, { encoding: 'utf8', mode: existingMode })
          if (existingMode !== undefined) fs.chmodSync(tmp, existingMode)
          fs.renameSync(tmp, item.abs)
          filesChanged.push(item.rel)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          changeSet,
          filesChanged,
          effect: {
            status: filesChanged.length ? 'unknown' : 'not_applied',
            description: `补丁写入失败：${message}`,
            id: changeSet.id
          },
          error: { code: 'side_effect_unknown', message, retryable: false }
        }
      }
      return {
        ok: true,
        changeSet,
        filesChanged,
        effect: {
          status: 'applied',
          description: `已修改 ${filesChanged.length} 个文件`,
          id: changeSet.id,
          before: changeSet.changes.map((c) => `${c.path}:${c.before.sha256 ?? 'absent'}`).join(','),
          after: changeSet.changes.map((c) => `${c.path}:${c.after.exists ? (c.after.sha256 ?? '') : 'absent'}`).join(',')
        }
      }
    },

    async diff(diffOptions = {}): Promise<CodeDiffResult> {
      if (!gitEnabled || !fs.existsSync(path.join(root, '.git'))) {
        return { ok: false, text: '', error: '这个工作区没有 Git 版本控制接口，无法查看差异' }
      }
      const args = ['diff', '--no-color']
      if (diffOptions.path) args.push('--', diffOptions.path)
      const r = git(root, args)
      if (!r.ok) return { ok: false, text: '', error: r.stderr.trim() || 'git diff 失败' }
      const status = git(root, ['status', '--short'])
      const text = `${r.stdout}${status.ok && status.stdout.trim() ? `\n# git status\n${status.stdout}` : ''}`
      const trimmed = trimOutput(text)
      return { ok: true, text: trimmed.text, ...(trimmed.truncated ? { truncated: true } : {}) }
    },

    async run(request: CodeCommandRequest): Promise<CodeCommandResult> {
      const started = Date.now()
      const args = request.args ?? []
      const commandText = [request.command, ...args].join(' ')
      if (!request.command || !request.command.trim()) {
        return {
          ok: false,
          command: request.command ?? '',
          args,
          cwd: root,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: 0,
          error: '命令不能为空'
        }
      }
      if (!commandAllowed(request)) {
        return {
          ok: false,
          command: request.command,
          args,
          cwd: root,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: 0,
          error: `命令不在宿主允许列表中：${commandText}`
        }
      }
      let cwd = root
      try {
        if (request.cwd) {
          cwd = resolvePath(request.cwd)
          if (!fs.statSync(cwd).isDirectory()) throw new Error('cwd 不是目录')
        }
      } catch (err) {
        return {
          ok: false,
          command: request.command,
          args,
          cwd: request.cwd ?? root,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err)
        }
      }
      if (request.signal?.aborted) {
        return {
          ok: false,
          command: request.command,
          args,
          cwd,
          exitCode: null,
          stdout: '',
          stderr: '',
          durationMs: Date.now() - started,
          cancelled: true,
          error: '命令已取消'
        }
      }
      const timeoutMs = request.timeoutMs ?? 120_000
      const expected = request.expectedExitCodes ?? [0]
      return new Promise<CodeCommandResult>((resolve) => {
        let stdout = ''
        let stderr = ''
        let finished = false
        let timedOut = false
        let cancelled = false
        let timer: NodeJS.Timeout | undefined
        const child = spawn(request.command, args, {
          cwd,
          env: { ...baseEnv, ...(options.env ?? {}), ...(request.env ?? {}) },
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        const finish = (exitCode: number | null, error?: string) => {
          if (finished) return
          finished = true
          if (timer) clearTimeout(timer)
          request.signal?.removeEventListener('abort', onAbort)
          const out = trimOutput(stdout)
          const errOut = trimOutput(stderr)
          const ok = !error && !timedOut && !cancelled && exitCode !== null && expected.includes(exitCode)
          resolve({
            ok,
            command: request.command,
            args,
            cwd,
            exitCode,
            stdout: out.text,
            stderr: errOut.text,
            durationMs: Date.now() - started,
            ...(timedOut ? { timedOut: true } : {}),
            ...(cancelled ? { cancelled: true } : {}),
            ...(error ? { error } : {})
          })
        }
        const onAbort = () => {
          cancelled = true
          child.kill('SIGTERM')
          setTimeout(() => child.kill('SIGKILL'), 1500).unref?.()
        }
        request.signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          timedOut = true
          child.kill('SIGTERM')
          setTimeout(() => child.kill('SIGKILL'), 1500).unref?.()
        }, timeoutMs)
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < 400_000) stdout += chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 400_000) stderr += chunk.toString('utf8')
        })
        child.on('error', (err) => finish(null, err.message))
        child.on('close', (code) => finish(code))
      })
    }
  }
}

/** 顺序执行一组验证命令并返回结构化验证结果；失败不隐藏前面的输出。 */
export async function verifyCodeWorkspace(
  host: CodeWorkspaceHost,
  checks: Array<{ name: string; command: string; args?: string[]; cwd?: string; timeoutMs?: number; expectedExitCodes?: number[] }>,
  signal?: AbortSignal
): Promise<CodeVerificationResult> {
  const results: CodeVerificationResult['checks'] = []
  let allOk = true
  for (const check of checks) {
    if (signal?.aborted) {
      results.push({
        name: check.name,
        command: check.command,
        args: check.args ?? [],
        ok: false,
        exitCode: null,
        durationMs: 0,
        stdout: '',
        stderr: '',
        cancelled: true,
        error: '验证已取消'
      })
      allOk = false
      break
    }
    const result = await host.run({
      command: check.command,
      args: check.args,
      cwd: check.cwd,
      timeoutMs: check.timeoutMs,
      expectedExitCodes: check.expectedExitCodes,
      signal
    })
    const ok = result.ok && !result.timedOut && !result.cancelled
    if (!ok) allOk = false
    results.push({
      name: check.name,
      command: check.command,
      args: result.args,
      ok,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(result.cancelled ? { cancelled: true } : {}),
      ...(result.error ? { error: result.error } : {})
    })
  }
  const failed = results.filter((r) => !r.ok)
  const summary = allOk
    ? `验证通过（${results.length} 项检查）`
    : `验证失败（${failed.length}/${results.length} 项失败${failed[0] ? `：${failed[0].name}` : ''}）`
  return {
    ok: allOk,
    checks: results,
    summary,
    effect: { status: 'none', description: '验证只运行检查命令，不修改工作区' }
  }
}

export { firstLine }
