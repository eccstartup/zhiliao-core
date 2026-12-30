#!/usr/bin/env node
import os from 'node:os'
import path from 'node:path'
import { resolveConnection } from './routerplus/typescript/src/index.js'
import { streamRouterPlusModel } from './routerplusClient.js'
import { install, run } from './standalone.js'
import { registerCodeCapability } from './code/tools.js'
import { createNodeCodeWorkspaceHost } from './code/node-host.js'
import { environment } from './pack.js'
import { KernelService } from './self/service.js'
import type { Model } from './session.js'
import {
  ExtensionRuntime,
  StandaloneRuntime,
  createModelExtensionAuthor,
  createModelReflector,
  readExtensionPolicy,
  runStandaloneSupervisor,
  runtimePolicy
} from './runtime/index.js'

function home(): string {
  return path.resolve(process.env.ZHILIAO_HOME || path.join(os.homedir(), '.zhiliao-core'))
}

function modelFromEnv(): Model {
  const { ROUTERPLUS_PROVIDER: provider, ROUTERPLUS_API_KEY: apiKey, ROUTERPLUS_MODEL: model } = process.env
  if (!provider || !apiKey || !model) {
    throw new Error(
      '请设置 ROUTERPLUS_PROVIDER、ROUTERPLUS_API_KEY 和 ROUTERPLUS_MODEL（可选 ROUTERPLUS_ENDPOINT）'
    )
  }
  const connection = resolveConnection({ provider, apiKey, model, endpoint: process.env.ROUTERPLUS_ENDPOINT })
  return (messages, tools, signal) =>
    streamRouterPlusModel({ connection, model, messages, tools, signal, allowNativeFallback: false })
}

function extensionRuntime(root: string): ExtensionRuntime {
  const workspace = path.join(root, 'workspace')
  install(root)
  const policy = readExtensionPolicy(root, workspace)
  return new ExtensionRuntime({
    root: path.join(root, 'extensions'),
    workspaceRoot: workspace,
    policy: runtimePolicy(policy)
  })
}

function KernelServiceStatusReader() {
  const root = path.join(home(), 'kernel-service')
  return KernelService.readStatus(root) ?? null
}

function flag(args: string[], name: string): boolean {
  return args.includes(name)
}

async function main() {
  const [command = 'run', ...args] = process.argv.slice(2)
  const root = home()
  if (command === 'init') {
    const policy = readExtensionPolicy(root, path.join(root, 'workspace'))
    console.log({ workspace: install(root), extensionPolicy: policy, ...environment() })
    return
  }
  if (command === 'run') {
    install(root)
    const model = modelFromEnv()
    const abort = new AbortController()
    process.once('SIGINT', () => abort.abort())
    process.once('SIGTERM', () => abort.abort())
    // 重启后重新挂载：独立运行入口同样加载已启用扩展。
    const extensions = extensionRuntime(root)
    await extensions.initialize()
    const workspace = path.join(root, 'workspace')
    const codeHost = createNodeCodeWorkspaceHost({
      root: workspace,
      trusted: true,
      permission: 'granted',
      allowedCommands: ['node', 'npm', 'npx', 'git', 'python3'],
      networkAllowed: false
    })
    try {
      console.log(
        await run({
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]),
          root,
          goal: args.join(' ') || undefined,
          model,
          configure: (registry) => {
            extensions.attach(registry)
            registerCodeCapability(registry, { host: codeHost, authorized: true })
          }
        })
      )
    } finally {
      await extensions.close()
    }
    return
  }
  if (command === 'service') {
    install(root)
    const model = modelFromEnv()
    const policy = readExtensionPolicy(root, path.join(root, 'workspace'))
    const intervalArg = args.find((a) => !a.startsWith('--'))
    const intervalMs = Number(
      process.env.ZHILIAO_SERVICE_INTERVAL_MS ?? intervalArg ?? 60_000
    )
    const autoGrow = process.env.ZHILIAO_EXTENSION_GROWTH !== '0' && policy.autoGrow !== false
    const clientApiPort = Number(process.env.ZHILIAO_CLIENT_API_PORT)
    const service = new StandaloneRuntime({
      home: root,
      model,
      ...(Number.isFinite(intervalMs) && intervalMs > 0 ? { intervalMs } : {}),
      // 认证本地客户端 API：默认开启；只绑定 127.0.0.1，端点与 token 写在 userData 0600 文件。
      clientApi: {
        enabled: process.env.ZHILIAO_CLIENT_API !== '0',
        ...(Number.isFinite(clientApiPort) && clientApiPort > 0 ? { port: clientApiPort } : {})
      },
      ...(process.env.ZHILIAO_WATCH_PATHS?.trim()
        ? {
            eventSources: {
              watchPaths: process.env.ZHILIAO_WATCH_PATHS.split(',')
                .map((item) => item.trim())
                .filter(Boolean)
            }
          }
        : {}),
      extensionPolicy: runtimePolicy(policy),
      ...(autoGrow
        ? {
            growth: { enabled: true, author: createModelExtensionAuthor({ model }) },
            reflection: {
              enabled: true,
              reflect: createModelReflector({ model }),
              ...(Number(process.env.ZHILIAO_REFLECTION_MIN_INTERVAL_MS) > 0
                ? { minIntervalMs: Number(process.env.ZHILIAO_REFLECTION_MIN_INTERVAL_MS) }
                : {}),
              ...(Number(process.env.ZHILIAO_REFLECTION_MAX_PER_DAY) > 0
                ? { maxPerDay: Number(process.env.ZHILIAO_REFLECTION_MAX_PER_DAY) }
                : {})
            }
          }
        : {})
    })
    const onSignal = () => service.stop('user')
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    const started = await service.start()
    if (!started.ok) {
      console.error(started.reason ?? '服务启动失败')
      process.exitCode = 1
    }
    return
  }
  if (command === 'supervise') {
    install(root)
    const supervisorAbort = new AbortController()
    process.once('SIGINT', () => supervisorAbort.abort())
    process.once('SIGTERM', () => supervisorAbort.abort())
    const result = await runStandaloneSupervisor({
      home: root,
      command: [process.execPath, process.argv[1]!, 'service', ...args],
      env: process.env as Record<string, string>,
      signal: supervisorAbort.signal
    })
    if (!result.ok) {
      console.error(result.reason)
      process.exitCode = 1
    }
    return
  }
  if (command === 'status') {
    const service = StandaloneRuntime.readStatus(root)
    const kernel = KernelServiceStatusReader()
    console.log(
      JSON.stringify(
        {
          runtime: service ?? null,
          kernelService: kernel
        },
        null,
        2
      )
    )
    return
  }
  if (command === 'ext') {
    const [action = 'list', ...rest] = args
    const extensions = extensionRuntime(root)
    await extensions.initialize()
    try {
      if (action === 'list') {
        console.log(JSON.stringify(extensions.list(), null, 2))
      } else if (action === 'describe') {
        console.log(
          JSON.stringify(
            extensions.describe().map((view) => ({
              id: view.id,
              record: view.record,
              tools: view.manifest?.tools.map((t) => t.contract.tool?.name),
              descriptors: view.descriptors
            })),
            null,
            2
          )
        )
      } else if (action === 'verify') {
        const target = rest[0]
        if (!target) throw new Error('用法：zhiliao-core ext verify <目录>')
        const result = await extensions.verifyDirectory(path.resolve(target))
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else if (action === 'install') {
        const target = rest.find((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext install <目录> [--no-activate] [--approve]')
        const result = await extensions.installFromDirectory(path.resolve(target), {
          activate: !flag(rest, '--no-activate'),
          approve: flag(rest, '--approve')
        })
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else if (action === 'enable') {
        const target = rest.find((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext enable <扩展id> [--approve]')
        const result = await extensions.activate(target, { approve: flag(rest, '--approve') })
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else if (action === 'disable') {
        const target = rest.find((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext disable <扩展id>')
        console.log(JSON.stringify(await extensions.disable(target), null, 2))
      } else if (action === 'uninstall') {
        const target = rest.find((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext uninstall <扩展id> [--remove-data]')
        const result = await extensions.uninstall(target, { keepData: !flag(rest, '--remove-data') })
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else if (action === 'rollback') {
        const [target, version] = rest.filter((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext rollback <扩展id> [版本]')
        const result = await extensions.rollback(target, version)
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else if (action === 'restart') {
        const target = rest.find((a) => !a.startsWith('--'))
        if (!target) throw new Error('用法：zhiliao-core ext restart <扩展id>')
        const result = await extensions.restart(target)
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
      } else {
        throw new Error('用法：zhiliao-core ext list|describe|verify|install|enable|disable|uninstall|rollback|restart')
      }
    } finally {
      await extensions.close()
    }
    return
  }
  throw new Error(
    '用法：zhiliao-core init | run [任务] | service [间隔毫秒] | supervise | status | ext list|describe|verify|install|enable|disable|uninstall|rollback|restart'
  )
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
