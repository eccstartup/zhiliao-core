#!/usr/bin/env node
// 用本机 1234 端口的 Messages 模型做盲测。测试仅布置故障、观察断点和终止自己的进程。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { install } from '../dist/standalone.js'
import { requestServiceRestart, requestServiceStop, runStandaloneSupervisor } from '../dist/runtime/index.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const model = process.env.ROUTERPLUS_MODEL
if (!model) throw new Error('请指定本机模型 ROUTERPLUS_MODEL')
const rounds = Number(process.env.ZHILIAO_REUSE_ROUNDS ?? 1)
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 30) throw new Error('复用轮数应为 1 至 30 的整数')
const home = fs.mkdtempSync(path.join(repo, '.verify-live-'))
const local = file => path.join(home, file)
function read(file) {
  // 服务完成任务时会移除断点。直接读取，避免存在性检查到打开之间的竞态。
  try {
    return JSON.parse(fs.readFileSync(local(file), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
const id = () => randomBytes(4).toString('hex')
const file = 'monitor-' + id() + '.log'
const task = '执行每日巡检。优先使用现有专用工具，报告当前所有 ERROR 事件编号，忽略 INFO。' +
  (process.argv.includes('--require-reuse') ? '确保以后也可以用一个无参数的专用工具直接得到全部错误行，实际验证后再结束。' : '')
const command = [process.execPath, path.join(repo, 'dist/cli.js'), 'service']
const control = new AbortController()
let child, done, supervision
const events = []
function sample() {
  const errors = ['E-' + id(), 'E-' + id()]
  const other = 'I-' + id()
  fs.writeFileSync(local('workspace/' + file), ['INFO ' + other, 'ERROR ' + errors[0],
    'INFO heartbeat', 'ERROR ' + errors[1]].join('\n'))
  return { errors, other }
}

async function observe(previousPid, crash) {
  const end = Date.now() + 240000
  let killed, last
  const trace = []
  while (Date.now() < end) {
    await delay(30)
    if (done) throw new Error('服务提前结束 ' + done.reason)
    const status = read('runtime/status.json')
    if (!status || status.pid !== child.pid || status.pid === previousPid || status.pid === killed?.pid) continue
    const cp = read('runtime/task-checkpoint.json')
    if (cp && !cp.inFlight && cp.activities.length !== last) {
      last = cp.activities.length
      for (const a of cp.activities.slice(trace.length)) {
        const item = { pid: child.pid, name: a.name, ok: a.ok }
        trace.push(item)
        console.log(JSON.stringify(item))
      }
      if (crash && !killed && !cp.inFlight && cp.activities.some(a => a.name === 'adapt' && a.ok)
        && read('pack.json').tools.some(t => t.source === 'read' && t.file === file)) {
        killed = { pid: child.pid, taskId: cp.taskId }
        assert.ok(child.kill('SIGKILL'))
        console.log(JSON.stringify({ interrupted: killed }))
        continue
      }
    }
    if (status.lastError) throw new Error(status.lastError)
    if (status.idle && status.lastTickOk && !cp) {
      const state = read('self/state.json')
      const result = { pid: child.pid, ...state.lastCompleted, trace, killed }
      console.log(JSON.stringify({ completed: state.lastCompleted, pid: child.pid }))
      return { result, state }
    }
  }
  throw new Error('等待实测任务超时')
}
function check({result, state}, input) {
  const episode = fs.readFileSync(local('memory/episodes.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).find(row => row.sourceTaskId === result.taskId)
  const report = episode?.content ?? result.summary
  assert.ok(input.errors.every(e => report.includes(e)) && !report.includes(input.other), '报告与随机样本不符')
  if (!result.killed) {
    assert.deepEqual([...new Set(report.match(/[EI]-[0-9a-f]{8}/g))].sort(), [...input.errors].sort(),
      '重启后的报告混入其他编号')
  }
  const tool = read('pack.json').tools.find(t => t.source === 'read' && t.file === file &&
    t.contains?.trim() === 'ERROR' && !t.limit)
  assert.ok(tool, '未持久化可复用的完整错误筛选能力')
  const snapshot = state.selfModelHistory.at(-1).model
  const capability = snapshot.capabilities.find(c => c.name === tool.name)
  assert.ok(capability?.state.verified && capability.lastUsedAt, '自我模型未验证新能力')
  assert.ok(result.trace.some(a => a.pid === result.pid && a.ok && a.name === tool.name), '未在重启后实际调用新能力')
  return tool
}

try {
  install(home)
  const pack = read('pack.json')
  pack.tools.push({ name: 'daily_errors', source: 'read', file: 'previous.log', contains: 'ERROR',
    description: '每日巡检，返回当前监控日志的全部 ERROR 行' })
  fs.writeFileSync(local('pack.json'), JSON.stringify(pack))
  fs.writeFileSync(local('task.txt'), task)
  const first = sample()
  supervision = runStandaloneSupervisor({
    home, command, selectLaunch: () => ({ command }), signal: control.signal, maxRestarts: 2,
    spawnProcess(cmd, args) {
      child = spawn(cmd, args, { cwd: home, stdio: 'inherit', env: {
        HOME: home, TMPDIR: home, PATH: process.env.PATH, LANG: process.env.LANG,
        ZHILIAO_SUPERVISOR_PID: String(process.pid), ZHILIAO_HOME: home,
        ZHILIAO_EXTENSION_GROWTH: '0', ZHILIAO_SERVICE_INTERVAL_MS: '300000',
        ROUTERPLUS_PROVIDER: 'lmstudio', ROUTERPLUS_ENDPOINT: 'messages',
        ROUTERPLUS_API_KEY: 'local-only', ROUTERPLUS_MODEL: model
      } })
      return child
    },
    onEvent({type, detail}) { if (type !== 'start') events.push({ type, detail }) }
  }).then(result => done = result)
  const a = await observe(undefined, true)
  assert.ok(a.result.trace.some(t => t.name === 'daily_errors' && !t.ok), '未观察到原工具故障')
  assert.ok(a.result.killed && a.result.killed.pid !== a.result.pid, '没有经历故障修复后的进程接管')
  assert.equal(a.result.taskId, a.result.killed.taskId)
  const learned = a.state.selfModelHistory.at(-1).model
  assert.ok(learned.state.recentFailures.some(f => f.name === 'daily_errors' && f.taskId === a.result.taskId),
    '未记录原工具的失败')
  const tool = check(a, first)
  const runs = [a.result]
  const samples = [first]
  for (let round = 1; round <= rounds; round++) {
    const next = sample()
    fs.writeFileSync(local('task.txt'), '执行每日巡检，只返回今天的 ERROR 事件编号。')
    await requestServiceRestart(home)
    const b = await observe(runs.at(-1).pid, false)
    assert.deepEqual(a.state.identity, b.state.identity)
    assert.ok(!runs.some(r => r.taskId === b.result.taskId), '复用任务编号重复')
    assert.deepEqual(check(b, next), tool)
    assert.equal(b.result.trace[0]?.name, tool.name, '重启后首选工具不匹配')
    assert.ok(b.result.trace[0].ok && !b.result.trace.some(t => t.name === 'adapt'), '未直接复用已验证能力')
    runs.push(b.result)
    samples.push(next)
    console.log(JSON.stringify({ round, rounds, pid: b.result.pid, verified: tool.name, errors: next.errors }))
  }
  await requestServiceStop(home)
  assert.ok((await supervision).ok)
  console.log(JSON.stringify({ passed: true, model, task, file, tool, first, second: samples[1],
    rounds, samples, runs, events, identityPreserved: true }))
} finally {
  control.abort()
  await supervision
  fs.rmSync(home, { recursive: true, force: true })
}
