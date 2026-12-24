import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { install, run, SELF_TASK, fileMemory, MemoryManager } from '../dist/index.js'

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

const call = (name, args) => ({ id: crypto.randomUUID(), name, args })
const done = text => ({ text, toolCalls: [] })

test('self task creates, uses, edits and removes persistent tools and skills', async t => {
  const root = profile(t)
  fs.writeFileSync(path.join(install(root), 'notes'), 'pear\napple\n')
  const tool = { kind: 'tool', action: 'put', name: 'fruit', description: 'Filter', source: 'read', file: 'notes', contains: 'pear' }
  const skill = { kind: 'skill', action: 'put', name: 'pick', content: '---\nname: pick\ndescription: pick fruit\n---\nUse fruit' }
  let round = 0
  await run({ root, model: async (messages, tools) => {
    const last = messages.at(-1).content
    switch (++round) {
      case 1:
        assert.equal(last, SELF_TASK)
        assert.ok(tools.some(tool => tool.name === 'inspect_' + os.platform()))
        return { text: '', toolCalls: [call('adapt', tool), call('adapt', skill)] }
      case 2:
        assert.match(messages[0].content, /Use fruit/)
        assert.ok(tools.some(tool => tool.name === 'fruit'))
        return { text: '', toolCalls: [call('fruit', {})] }
      case 3:
        assert.equal(last, 'pear')
        return { text: '', toolCalls: [call('adapt', { ...tool, contains: 'apple' })] }
      default: return done('看过水果清单')
    }
  } })
  fs.writeFileSync(path.join(root, 'soul.md'), '园丁')
  await run({ root, model: async messages => {
    if (messages.length === 2) assert.match(messages[0].content, /园丁[\s\S]*看过水果清单[\s\S]*Use fruit/)
    if (messages.length === 2) return { text: '', toolCalls: [call('fruit', {})] }
    if (messages.length === 4) {
      assert.equal(messages.at(-1).content, 'apple')
      return { text: '', toolCalls: [tool, skill].map(item => call('adapt', { ...item, action: 'delete' })) }
    }
    return done('完成')
  } })
  await run({ root, model: async (messages, tools) => {
    assert.ok(!tools.some(tool => tool.name === 'fruit'))
    assert.doesNotMatch(messages[0].content, /Use fruit/)
    return done('完成')
  } })
})

test('rejects traversal, symlinks, overlapping runs and secret retention', async t => {
  const root = profile(t)
  const workspace = install(root)
  fs.symlinkSync(path.join(root, 'task.txt'), path.join(workspace, 'link'))
  await run({ root, goal: 'test', model: async messages => {
    if (messages.length === 2) {
      await assert.rejects(run({ root, model: async () => done('unexpected') }), { code: 'EEXIST' })
      return { text: '', toolCalls: ['../task.txt', 'link'].map(file => call('read_file', { file })) }
    }
    for (const result of messages.slice(-2)) assert.match(result.content, /^失败/)
    return done('ok')
  } })
  const memory = new MemoryManager(fileMemory(root))
  assert.equal(memory.write({ kind: 'profile', content: 'password=example' }).ok, false)
  memory.write({ kind: 'profile', content: '中文交流' })
  assert.equal(new MemoryManager(fileMemory(root)).search('中文', { agentId: 'main' })[0].content, '中文交流')
  assert.deepEqual(memory.search('中文', { agentId: 'other' }), [])
})
