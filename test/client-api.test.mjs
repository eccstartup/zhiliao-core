import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readClientApiDescriptor, StandaloneClientApi } from '../dist/runtime/client-api.js'

test('local client API requires its bearer token, only binds loopback, and pages events', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiliao-client-api-'))
  const eventsFile = path.join(home, 'runtime', 'events.jsonl')
  fs.mkdirSync(path.dirname(eventsFile), { recursive: true })
  fs.writeFileSync(
    eventsFile,
    [
      { type: 'start', at: 1, detail: 'one' },
      { type: 'tick', at: 2, detail: 'two' },
      { type: 'idle', at: 3, detail: 'three' },
      'not json'
    ]
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join('\n') + '\n'
  )
  const stopped = []
  const api = new StandaloneClientApi({
    home,
    status: () => ({ pid: process.pid, value: 'ok' }),
    stop: (reason) => stopped.push(reason)
  })
  const started = await api.start()
  assert.equal(started.ok, true)
  const descriptor = readClientApiDescriptor(home)
  assert.ok(descriptor)
  assert.equal(descriptor.host, '127.0.0.1')
  assert.match(descriptor.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  const mode = fs.statSync(path.join(home, 'runtime', 'client-api.json')).mode & 0o777
  assert.equal(mode, 0o600)
  const base = descriptor.url

  const noAuth = await fetch(`${base}/v1/status`)
  assert.equal(noAuth.status, 401)
  const wrong = await fetch(`${base}/v1/status`, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(wrong.status, 401)
  const status = await fetch(`${base}/v1/status`, {
    headers: { authorization: `Bearer ${descriptor.token}` }
  })
  assert.equal(status.status, 200)
  const body = await status.json()
  assert.equal(body.ok, true)
  assert.equal(body.status.value, 'ok')

  const page = await fetch(`${base}/v1/events?since=1&limit=1`, {
    headers: { authorization: `Bearer ${descriptor.token}` }
  })
  const pageBody = await page.json()
  assert.equal(pageBody.events.length, 1)
  assert.equal(pageBody.events[0].seq, 2)
  assert.equal(pageBody.events[0].type, 'tick')
  assert.equal(pageBody.more, true)
  assert.equal(pageBody.latest, 3)

  const unsupported = await fetch(`${base}/v1/control`, {
    method: 'POST',
    headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'run-task' })
  })
  assert.equal(unsupported.status, 400)

  const stop = await fetch(`${base}/v1/control`, {
    method: 'POST',
    headers: { authorization: `Bearer ${descriptor.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'stop', reason: 'user' })
  })
  assert.equal(stop.status, 200)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(stopped, ['user'])
  await api.close()
  assert.equal(fs.existsSync(path.join(home, 'runtime', 'client-api.json')), false)
  fs.rmSync(home, { recursive: true, force: true })
})

test('a service without clientApi does not expose a local endpoint', () => {
  assert.equal(readClientApiDescriptor(path.join(os.tmpdir(), 'zhiliao-no-client-api')), undefined)
})

test('successful tasks cannot certify an update if the control port is unavailable', async t => {
  const { StandaloneRuntime } = await import('../dist/runtime/index.js')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'core-port-'))
  t.after(() => fs.rmSync(home, {recursive: true, force: true}))
  const first = new StandaloneClientApi({ home, status: () => ({}), stop() {} })
  const { port } = await first.start()
  t.after(() => first.close())
  assert.ok(port)
  let healthy
  const service = new StandaloneRuntime({
    home, maxTicks: 1, clientApi: {enabled: true, port},
    model: async () => ({ text: 'ok', toolCalls: [] }),
    onTickComplete: value => { healthy = value }
  })
  assert.ok((await service.start()).ok)
  const status = StandaloneRuntime.readStatus(home)
  assert.equal(status.lastTickOk, true)
  assert.equal(healthy, false)
  assert.match(status.degraded.join(), /API/)
  assert.equal(readClientApiDescriptor(home).port, port)
})
