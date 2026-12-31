#!/usr/bin/env node
// 发布前黑盒验收。使用临时 npm 前缀、独立身份和回环流式模型，不继承真实凭据。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const sandbox = fs.mkdtempSync(path.join(repo, '.verify-'))
const home = path.join(sandbox, 'identity')
const app = path.join(sandbox, 'consumer')
const bin = path.join(app, 'node_modules/.bin/zhiliao-core')
const installed = path.join(app, 'node_modules/zhiliao-core')
const env = {
  HOME: sandbox, TMPDIR: sandbox, PATH: process.env.PATH, LANG: process.env.LANG,
  npm_config_cache: path.join(sandbox, 'cache'), npm_config_offline: 'true',
  ZHILIAO_HOME: home, ZHILIAO_EXTENSION_GROWTH: '0', ZHILIAO_SERVICE_INTERVAL_MS: '1500'
}
const json = file => JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'))
const invoke = (file, args, cwd = app) =>
  execFileSync(file, args, { env, cwd, encoding: 'utf8', timeout: 270000 }).trim()
const cli = (...args) => invoke(bin, args)
const state = () => JSON.parse(cli('kernel', 'status'))
const stage = () => {
  const result = invoke(process.execPath, ['tools/stage-kernel.mjs'], repo)
  const { id, passed } = JSON.parse(result.split('\n').at(-1))
  assert.ok(id && passed)
  console.log(`通过构建和签名，${passed} 项内核测试通过`)
  return id
}
const marker = randomUUID()
let calls = 0
let modelError
let supervisor
let exited

// 模拟 Messages SSE 协议。工具调用、目录更新、读取样本和写入断点均由安装包执行。
const model = http.createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    calls++
    const name = calls === 1 ? 'adapt' : calls === 2 ? 'sample_reader' : undefined
    const args = calls === 1
      ? { kind: 'tool', action: 'put', name: 'sample_reader', source: 'read', file: 'sample.txt', description: '读取样本' }
      : {}
    assert.ok(body.tools.some(t => t.name === (name ?? 'sample_reader')))
    if (calls === 2) assert.ok(JSON.stringify(body.messages).includes('已更新 sample_reader'))
    if (calls === 3) assert.ok(JSON.stringify(body.messages).includes(marker))
    const events = [
      { type: 'message_start', message: { type: 'message', role: 'assistant', id: 'm' + calls, model: 'fixture',
        content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: name
        ? { type: 'tool_use', name, id: 'c' + calls, input: {} } : { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: name
        ? { type: 'input_json_delta', partial_json: JSON.stringify(args) }
        : { type: 'text_delta', text: 'sandbox-ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: name ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' }
    ]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    res.end()
  } catch (error) {
    modelError = error
    res.writeHead(500).end()
  }
})

async function until(label, probe, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (modelError) throw modelError
    const result = probe()
    if (result) return result
    if (supervisor.exitCode !== null || supervisor.signalCode) throw new Error('监督进程提前退出')
    await delay(100)
  }
  throw new Error('超时，未观察到' + label)
}

function healthy(previous) {
  if (!fs.existsSync(path.join(home, 'runtime/status.json'))) return
  const s = json('runtime/status.json')
  if (s.pid !== previous && !s.stopReason && s.lastTickOk && !s.degraded.length && s.idle) return s.pid
}

try {
  fs.mkdirSync(app)
  fs.writeFileSync(path.join(app,'package.json'), '{"private":true}')
  const npm = (...args) => invoke('npm', ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...args], repo)
  const [pkg] = JSON.parse(npm('pack', '--json', '--pack-destination', sandbox))
  npm('install', '--prefix', app, path.join(sandbox, pkg.filename))
  cli('init')
  const policy = json('extension-policy.json')
  const secret = randomUUID()
  fs.writeFileSync(path.join(home, 'extension-policy.json'), JSON.stringify({
    ...policy, credentialValues: { fixture: secret }, env: { TEST_SECRET: secret }
  }))
  assert.ok(!cli('init').includes(secret))
  fs.writeFileSync(path.join(home, 'workspace/sample.txt'), marker)
  console.log('离线安装、首次初始化和凭据保护通过')

  const rollbackId = stage()
  const promoteId = stage()
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const hook = path.join(sandbox, 'transport.mjs')
  // 只对本次临时服务替换传输地址。首次写入工具后、请求下一回合前退出一次。
  fs.writeFileSync(hook, `
    import fs from 'node:fs'
    import path from 'node:path'
    const send = globalThis.fetch
    const crash = path.join(process.env.ZHILIAO_HOME, 'crash.json')
    globalThis.fetch = (url, init) => {
      if (new URL(url).hostname === '127.0.0.1') return send(url, init)
      if (new URL(url).hostname !== 'api.deepseek.com') throw new Error('unexpected model host')
      if (!fs.existsSync(crash) && init.body.includes('sample_reader')) {
        const file = path.join(process.env.ZHILIAO_HOME, 'runtime/task-checkpoint.json')
        fs.writeFileSync(crash, JSON.stringify({pid:process.pid, task:JSON.parse(fs.readFileSync(file)).taskId}))
        process.exit(42)
      }
      return send('http://127.0.0.1:${model.address().port}/messages', { ...init, redirect: 'error' })
    }
  `)
  fs.writeFileSync(path.join(home, 'service.env'),
    'ROUTERPLUS_API_KEY=fixture\nROUTERPLUS_PROVIDER=deepseek\nROUTERPLUS_MODEL=demo\n', { mode: 0o600 })
  const launch = invoke(process.execPath, [path.join(installed, 'tools/launch-agent.mjs')])
  let argv = [process.execPath, '--env-file=' + path.join(home,'service.env'),
    path.join(installed,'dist/cli.js'), 'supervise', '--login']
  if (process.platform === 'darwin') {
    const plist = path.join(sandbox, 'login.plist')
    fs.writeFileSync(plist, launch)
    const parsed = JSON.parse(invoke('/usr/bin/plutil', ['-convert','json','-o','-',plist]))
    assert.deepEqual(parsed.ProgramArguments, argv)
    assert.equal(parsed.EnvironmentVariables.ZHILIAO_HOME, home)
    argv = parsed.ProgramArguments
  }
  const launchEnv = { ...env, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href }
  supervisor = spawn(argv[0], argv.slice(1), { cwd: app, env: launchEnv, stdio: 'inherit' })
  exited = once(supervisor, 'exit')
  const first = await until('工具回合恢复', () => healthy())
  const crash = json('crash.json')
  assert.notEqual(first, crash.pid)
  const record = json('self/state.json')
  assert.equal(record.selfModelHistory[0].model.state.recentFailures.length, 0)
  assert.equal(record.lastCompleted.taskId, crash.task)
  assert.equal(record.lastCompleted.summary, 'sandbox-ok')
  assert.equal(JSON.parse(cli('status')).checkpoint, null)
  console.log('模拟登录启动、创建工具、崩溃接管、同任务调用新工具通过')

  cli('kernel','activate',rollbackId)
  cli('restart')
  const trial = await until('首个试运行进程', () => healthy(first))
  assert.equal(state().observation.pid, trial)
  cli('kernel','rollback')
  cli('restart')
  const fallback = await until('回退进程', () => healthy(trial))
  assert.equal(state().current, 'bundled')
  assert.equal(state().slots[rollbackId].status, 'failed')
  console.log('候选启动和主动回退通过')

  cli('kernel','activate',promoteId)
  cli('restart')
  const promoted = await until('第二个试运行进程', () => healthy(fallback))
  assert.equal(state().observation.pid, promoted)
  await until('候选转正', () => json('kernel/state.json').current === promoteId, 75000)
  cli('restart')
  await until('转正后重启', () => healthy(promoted))
  assert.equal(state().current, promoteId)
  assert.equal(json('kernel-service/service-status.json').kernelVersion, state().slots[promoteId].kernelVersion)
  assert.deepEqual(json('self/state.json').identity, record.identity)
  console.log('60 秒观察期、转正及重启后身份和版本核对通过')
  cli('stop')
  const timeout = delay(10000, null, { ref: false })
  assert.deepEqual(await Promise.race([exited, timeout]), [0, null])
  assert.equal(json('kernel-service/executor.lock.json').owner.stopReason, 'user')
  assert.equal(fs.existsSync(path.join(home, 'runtime/client-api.json')), false)
  execFileSync(argv[0], argv.slice(1), { cwd: app, env: launchEnv, timeout: 5000 })
  assert.equal(fs.existsSync(path.join(home, 'runtime/client-api.json')), false)
  console.log('主动停止和再次登录保持停止通过')
  if (process.argv.includes('--save-package')) {
    const dir = path.join(repo, 'artifacts')
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(path.join(sandbox, pkg.filename), path.join(dir, pkg.filename))
  }
  console.log(JSON.stringify({ package: pkg.filename, integrity: pkg.integrity, modelRequests: calls }))
} finally {
  if (supervisor && supervisor.exitCode === null && !supervisor.signalCode) {
    supervisor.kill('SIGTERM')
    await exited
  }
  model.closeAllConnections()
  model.close()
  fs.rmSync(sandbox, { recursive: true, force: true })
}
