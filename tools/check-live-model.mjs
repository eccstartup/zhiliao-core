#!/usr/bin/env node
import { resolveConnection } from '../dist/routerplus/typescript/src/index.js'
import { streamRouterPlusModel } from '../dist/routerplusClient.js'
import { run } from '../dist/standalone.js'
import { SelfStateStore } from '../dist/self/continuity.js'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { ROUTERPLUS_PROVIDER: provider, ROUTERPLUS_MODEL: model, ROUTERPLUS_API_KEY: apiKey,
  ROUTERPLUS_ENDPOINT: endpoint } = process.env
if (!provider || !model || !apiKey) throw new Error('需要配置 ROUTERPLUS_PROVIDER、ROUTERPLUS_MODEL 和 ROUTERPLUS_API_KEY')
const connection = resolveConnection({ provider, model, apiKey, endpoint })
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiliao-model-'))
try {
  let marker = randomUUID()
  fs.mkdirSync(path.join(root, 'workspace'))
  fs.writeFileSync(path.join(root, 'workspace', 'sample.txt'), marker)
  let used = false
  const invoke = async (messages, tools, signal) => {
    const last = messages.at(-1)
    if (last?.role === 'tool' && last.name === 'adapt') console.log('配方提交', last.content.startsWith('已更新 sample_reader') ? '成功' : String(last.content).slice(0, 90))
    const reply = await streamRouterPlusModel({ connection, model, messages, tools, signal,
      ...(provider === 'lmstudio' ? { temperature: 0, maxTokens: 512 } : {}), allowNativeFallback: false })
    if (messages.some(message => message.role === 'tool' && message.name === 'sample_reader' &&
      message.content === marker)) used = true
    if (reply.toolCalls.length) console.log('工具请求', reply.toolCalls.map(call => call.name).join(', '))
    return reply
  }
  await run({ root, model: invoke, maxRounds: 5,
    goal: '先调用 adapt 创建工具，参数为 action=put、kind=tool、name=sample_reader、source=read、file=sample.txt、limit=1、description=读取样本首行。创建成功后实际调用 sample_reader，返回读取的标识符。' })
  if (!used) throw new Error('首轮未验证新工具')
  used = false
  marker = randomUUID()
  fs.writeFileSync(path.join(root, 'workspace', 'sample.txt'), marker)
  const reply = await run({ root, model: invoke, maxRounds: 4,
    goal: '调用已有的 sample_reader 工具，只返回其读取的标识符。' })
  const state = new SelfStateStore(path.join(root, 'self')).read()
  const entry = state.ok && state.state.selfModelHistory.at(-1)?.model
  if (!used || !entry || !entry.capabilities.some(c => c.name === 'sample_reader' && c.state.verified &&
    c.lastUsedAt >= entry.generatedAt - 180000) || !reply.includes(marker)) throw new Error('模型未通过跨任务工具验收')
  console.log('真实模型通过声明式工具生成、加载和调用验收')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
