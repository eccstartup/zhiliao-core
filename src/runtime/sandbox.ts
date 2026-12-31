/**
 * 可执行扩展子进程的操作系统级约束。
 *
 * 默认最小运行时用 Node 的权限模型（--permission）限制文件读写、联网与
 * 子进程；同时给每个扩展独立进程、独立数据目录、最小环境变量、内存上限
 * 和调用超时。这里只构造进程参数，不启动进程。
 *
 * 如果当前 Node 版本不能强制某项权限，激活会在默认情况下拒绝，
 * 而不是把未生效的声明当成沙箱。宿主可以显式允许未强制权限（仅用于
 * 已知环境 / 测试），但那必须由宿主负责说明风险。
 */

import fs from 'node:fs'
import path from 'node:path'
import type { HandPermissionScope } from '../extensions/types.js'

/**
 * 宿主可配置的更细网络策略。
 *
 * - `domains`：允许连接的主机名 / IP / `*.example.com` / `.example.com`；
 *   未设置表示不额外收窄（沿用已授权的 network 范围），空数组拒绝全部。
 * - `proxy`：只允许直连这个代理主机 / 端口，并通过标准代理环境变量告诉
 *   扩展下游库走代理；域名过滤由代理负责。两项同时设置时以 `proxy` 为准。
 */
export interface ExtensionNetworkPolicy {
  domains?: string[]
  proxy?: string
}

export interface ExtensionCommandPolicy {
  /**
   * 允许的可执行文件名或前缀（例如 `node`、`npm test`、`bash scripts/package.sh`）。
   * 未设置表示不额外收窄（沿用已授权的 command 范围），空数组拒绝全部。
   */
  allow?: string[]
}

export interface ExtensionSandboxCapabilities {
  /** Node 权限模型是否存在。 */
  permissionModel: boolean
  filesystem: boolean
  network: boolean
  childProcess: boolean
  /** 应传给 Node 的权限模型开关。 */
  permissionFlag: '--permission' | '--experimental-permission' | undefined
}

export function detectExtensionSandboxCapabilities(
  flags: { has(flag: string): boolean } = process.allowedNodeEnvironmentFlags
): ExtensionSandboxCapabilities {
  const permissionFlag = flags.has('--permission')
    ? '--permission'
    : flags.has('--experimental-permission')
      ? '--experimental-permission'
      : undefined
  return {
    permissionModel: Boolean(permissionFlag),
    permissionFlag,
    filesystem: Boolean(permissionFlag && flags.has('--allow-fs-read') && flags.has('--allow-fs-write')),
    network: Boolean(permissionFlag && flags.has('--allow-net')),
    childProcess: Boolean(permissionFlag && flags.has('--allow-child-process'))
  }
}

export interface ExtensionSandboxOptions {
  /** 扩展版本目录（只读挂载）。 */
  extensionDir: string
  /** 扩展数据目录（可写）。 */
  dataDir: string
  /** 宿主写入的受信任 runner 文件。 */
  runnerFile: string
  /** 映射 filesystem:workspace 的路径。 */
  workspaceRoot?: string
  /** 宿主已经授予的范围。 */
  grantedScopes: HandPermissionScope[]
  memoryMb?: number
  capabilities?: ExtensionSandboxCapabilities
  /** 明确允许“声明了但当前 Node 不能强制”的权限；默认 false。 */
  allowUnenforcedPermissions?: boolean
  /** 命令范围里的更细白名单；仅在 grantedScopes 含 command 时生效。 */
  commandAllowlist?: string[]
  /** 网络范围里的更细域名 / 代理策略；仅在 grantedScopes 含 network 时生效。 */
  networkPolicy?: ExtensionNetworkPolicy
  /** 宿主生成并挂载的策略守卫文件；配置了更细策略时作为 --import 预加载。 */
  guardFile?: string
  /** 额外环境变量（不应包含凭据值；凭据经 init 消息按授权传递）。 */
  env?: Record<string, string>
}

export interface ExtensionSandboxResult {
  ok: boolean
  args: string[]
  env: Record<string, string>
  cwd: string
  reason?: string
  /** 当前 Node 真正强制的范围。 */
  enforced: {
    filesystem: boolean
    network: boolean
    childProcess: boolean
  }
}

const BASE_ENV_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SHELL',
  'SYSTEMROOT',
  'ComSpec',
  'PATHEXT'
]

function normalizeScopePath(scope: string): string | undefined {
  const match = /^path:(.+)$/.exec(scope)
  return match ? match[1] : undefined
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}

/** Node 权限模型按真实路径解析入口与模块；传入规范路径可避免 /var、/tmp 等符号链接被误拒。 */
export function canonicalPath(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(target)), path.basename(target))
    } catch {
      return path.resolve(target)
    }
  }
}

export function buildExtensionSandbox(options: ExtensionSandboxOptions): ExtensionSandboxResult {
  const capabilities = options.capabilities ?? detectExtensionSandboxCapabilities()
  const extensionDir = canonicalPath(options.extensionDir)
  const dataDir = canonicalPath(options.dataDir)
  const runnerFile = canonicalPath(options.runnerFile)
  const workspaceRoot = options.workspaceRoot ? canonicalPath(options.workspaceRoot) : undefined
  const args: string[] = []
  const read: string[] = []
  const write: string[] = []
  addUnique(read, extensionDir)
  addUnique(read, dataDir)
  addUnique(read, runnerFile)
  addUnique(read, path.dirname(runnerFile))
  addUnique(write, dataDir)

  let needsNetwork = false
  let needsChildProcess = false
  // 即使扩展没有声明额外文件权限，仍必须限制其根目录。
  const unenforced: string[] = []
  const proxyUrl = options.networkPolicy?.proxy?.trim()

  for (const scope of options.grantedScopes) {
    if (scope.kind === 'filesystem') {
      let target: string | undefined
      if (scope.scope === 'workspace') target = workspaceRoot
      else if (scope.scope === 'extension-data') target = dataDir
      else if (scope.scope.startsWith('path:')) target = normalizeScopePath(scope.scope)
      if (!target || !path.isAbsolute(target)) {
        unenforced.push(`${scope.kind}:${scope.scope}:${scope.access}（没有可映射的路径）`)
        continue
      }
      const canonicalTarget = canonicalPath(target)
      // 同时允许调用方给的路径与真实路径（macOS /var、/tmp 等符号链接）。
      addUnique(read, target)
      addUnique(read, canonicalTarget)
      if (scope.access === 'write') {
        addUnique(write, target)
        addUnique(write, canonicalTarget)
      }
    } else if (scope.kind === 'network') {
      needsNetwork = true
    } else if (scope.kind === 'command') {
      // 默认运行时没有逐命令白名单；授予 command 就是允许子进程能力。
      needsChildProcess = true
    } else if (scope.kind === 'credential') {
      // 凭据值只通过 init / invoke 消息按需传递，不写进环境或命令行。
    } else if (scope.kind === 'ui') {
      unenforced.push(`ui:${scope.scope}:${scope.access}（默认最小运行时没有界面执行器）`)
    }
    // resource 类范围只用于配额 / 说明，不需要额外系统权限。
  }

  if (!capabilities.permissionModel || !capabilities.filesystem) unenforced.push('filesystem')
  if (needsNetwork && !capabilities.network) unenforced.push('network')
  if (needsChildProcess && !capabilities.childProcess) unenforced.push('command')

  if ([...read, ...write].some(item => item.includes('*'))) {
    return { ok: false, args: [], env: {}, cwd: dataDir,
      enforced: { filesystem: false, network: false, childProcess: false }, reason: '沙箱路径不能包含通配符' }
  }
  if (unenforced.length && !options.allowUnenforcedPermissions) {
    return {
      ok: false,
      args: [],
      env: {},
      cwd: options.dataDir,
      enforced: { filesystem: false, network: false, childProcess: false },
      reason: `当前运行环境无法强制这些权限：${unenforced.join('、')}。需要宿主显式决定，不能自动授予`
    }
  }

  if (capabilities.permissionModel && capabilities.permissionFlag) {
    args.push(capabilities.permissionFlag)
    if (capabilities.filesystem) {
      for (const item of read) args.push(`--allow-fs-read=${item}`)
      for (const item of write) args.push(`--allow-fs-write=${item}`)
    }
    if (capabilities.network && needsNetwork) args.push('--allow-net')
    if (capabilities.childProcess && needsChildProcess) args.push('--allow-child-process')
  }
  args.push(`--max-old-space-size=${Math.max(32, Math.round(options.memoryMb ?? 256))}`)

  const env: Record<string, string> = {}
  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  // 扩展的 HOME / 临时目录指向它自己的数据目录，避免误用用户目录。
  env['HOME'] = dataDir
  env['USERPROFILE'] = dataDir
  env['TMPDIR'] = dataDir
  env['ZHILIAO_EXTENSION_DATA_DIR'] = dataDir
  env['ZHILIAO_EXTENSION_SANDBOX'] = capabilities.permissionModel ? '1' : '0'
  // 更细的命令 / 网络策略：只在对应范围真的被授予时注入守卫，
  // 由它在扩展模块加载前收窄 child_process / net 的公开入口。
  const commandPolicy = Array.isArray(options.commandAllowlist)
    ? options.commandAllowlist.map((value) => String(value).trim()).filter(Boolean)
    : undefined
  const domains = Array.isArray(options.networkPolicy?.domains)
    ? options.networkPolicy!.domains.map((value) => String(value).trim()).filter(Boolean)
    : undefined
  const hasCommandPolicy = needsChildProcess && commandPolicy !== undefined
  const hasNetworkPolicy = needsNetwork && (domains !== undefined || Boolean(proxyUrl))
  if ((hasCommandPolicy || hasNetworkPolicy) && (!options.guardFile || !fs.existsSync(options.guardFile))) {
    return { ok: false, args: [], env: {}, cwd: dataDir,
      enforced: { filesystem: false, network: false, childProcess: false }, reason: '缺少扩展策略守卫' }
  }
  if ((hasCommandPolicy || hasNetworkPolicy) && options.guardFile) {
    const guardFile = canonicalPath(options.guardFile)
    addUnique(read, guardFile)
    args.push('--import', guardFile)
    env['ZHILIAO_EXTENSION_GUARD'] = JSON.stringify({
      ...(hasCommandPolicy ? { commands: commandPolicy } : {}),
      ...(hasNetworkPolicy ? { domains } : {}),
      ...(hasNetworkPolicy && proxyUrl ? { proxy: proxyUrl } : {})
    })
  }
  if (hostNeedsNetworkProxy(needsNetwork, proxyUrl)) {
    // 只允许直连代理主机由守卫执行；这里把标准代理变量交给遵循它们的库。
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      env[key] = proxyUrl!
    }
    env['NO_PROXY'] = ''
    env['no_proxy'] = ''
  }
  for (const [key, value] of Object.entries(options.env ?? {})) env[key] = value

  return {
    ok: true,
    args,
    env,
    cwd: dataDir,
    enforced: {
      filesystem: Boolean(capabilities.permissionModel && capabilities.filesystem),
      network: Boolean(capabilities.permissionModel && capabilities.network && needsNetwork),
      childProcess: Boolean(capabilities.permissionModel && capabilities.childProcess && needsChildProcess)
    }
  }
}

function hostNeedsNetworkProxy(needsNetwork: boolean, proxyUrl: string | undefined): boolean {
  if (!needsNetwork || !proxyUrl) return false
  try {
    const parsed = new URL(proxyUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 严格离线模式。macOS 另加系统策略，缺少执行器时拒绝启动，不退回普通进程。 */
export function offlineExtensionCommand(node: string, args: string[]): [string, string[]] {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
    throw new Error('严格离线模式需要 macOS sandbox-exec')
  }
  if (args.includes('--allow-net') || args.includes('--allow-child-process') || !args.includes('--permission')) {
    throw new Error('严格离线模式要求 Node 权限模型，禁止网络和子进程')
  }
  const literal = (file: string) => {
    if (!path.isAbsolute(file) || /[\x00-\x1f*]/.test(file)) throw new Error('离线沙箱路径无效')
    return JSON.stringify(canonicalPath(file))
  }
  // Node 负责读范围；外层额外限制网络、派生进程及写入。保留 dyld 所需系统访问。
  const rules = [
    '(version 1)', '(allow default)', '(deny network*)', '(deny process-fork)',
    '(deny file-write*)', '(allow file-write* (literal "/dev/null"))'
  ]
  for (const arg of args) {
    if (arg.startsWith('--allow-fs-write=')) {
      rules.push(`(allow file-write* (subpath ${literal(arg.slice('--allow-fs-write='.length))}))`)
    }
  }
  return ['/usr/bin/sandbox-exec', ['-p', rules.join('\n'), node, ...args]]
}
