#!/usr/bin/env node
import os from 'node:os'
import path from 'node:path'
import { resolveConnection } from './routerplus/typescript/src/index.js'
import { streamRouterPlusModel } from './routerplusClient.js'
import { install, run } from './standalone.js'
import { environment } from './pack.js'

async function main() {
  const [command = 'run', ...args] = process.argv.slice(2)
  const root = path.resolve(process.env.ZHILIAO_HOME || path.join(os.homedir(), '.zhiliao-core'))
  if (command === 'init') {
    console.log({ workspace: install(root), ...environment() })
    return
  }
  if (command !== 'run') throw new Error('用法：zhiliao-core init | run [任务]')
  const { ROUTERPLUS_PROVIDER: provider, ROUTERPLUS_API_KEY: apiKey, ROUTERPLUS_MODEL: model } = process.env
  if (!provider || !apiKey || !model) {
    install(root)
    throw new Error('已初始化 ' + root + '，请设置 ROUTERPLUS_PROVIDER、ROUTERPLUS_API_KEY 和 ROUTERPLUS_MODEL')
  }
  const connection = resolveConnection({ provider, apiKey, model, endpoint: process.env.ROUTERPLUS_ENDPOINT })
  const abort = new AbortController()
  process.once('SIGINT', () => abort.abort())
  process.once('SIGTERM', () => abort.abort())
  console.log(await run({
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]),
    root, goal: args.join(' ') || undefined,
    model: (messages, tools, signal) => streamRouterPlusModel({
      connection, model, messages, tools, signal, allowNativeFallback: false
    })
  }))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
