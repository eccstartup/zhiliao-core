import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { run, SelfStateStore } from '../dist/index.js'
import { checkpointStatus, resolveCheckpoint } from '../dist/task-checkpoint.js'
import { buildExtensionSandbox, offlineExtensionCommand, observeStandaloneTrial, selectStandaloneKernel } from '../dist/runtime/index.js'
import { activateKernelSlot, kernelSlotDir, readKernelState, registerKernelSlot, signKernelManifest } from '../dist/self/kernel-update.js'
import { createHash } from 'node:crypto'

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-recovery-'))
  t.after(() => fs.rmSync(root, {recursive:true, force:true}))
  return root
}

const done = { text: 'finished', toolCalls: [] }

test('model interruption resumes the same task and never reruns a completed write', async t => {
  const root = home(t)
  let calls = 0
  const options = {
    root, checkpoint: true, goal: 'test',
    configure(registry) {
      registry.register({ name: 'save_it', description: 'save', inputSchema: {}, source: 'custom', risk: 'write' },
        async () => { calls++; return {ok:true, content:'saved-42'} })
    }
  }
  await assert.rejects(run({...options, model: async messages => {
    if (messages.length > 2) throw new Error('interrupted')
    return { text:'', toolCalls:[{id:'write',name:'save_it',args:{password:'not-for-disk'}}] }
  }}), /interrupted/)
  const checkpoint = checkpointStatus(root)
  assert.equal(checkpoint.round, 1)
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'runtime/task-checkpoint.json'), 'utf8'), /not-for-disk/)
  await assert.rejects(run({...options, goal:'other', model: async () => done}), /不符/)
  await run({...options, model: async messages => {
    if (messages.length === 4) {
      assert.equal(messages.at(-1).content, 'saved-42')
      return { text:'', toolCalls:[{id:'new-call',name:'save_it',args:{password:'not-for-disk'}}] }
    }
    assert.match(messages.at(-1).content, /阻止重复执行/)
    return done
  }})
  assert.equal(calls,1)
  assert.equal(checkpointStatus(root),null)
  assert.equal(new SelfStateStore(path.join(root,'self')).read().state.lastCompleted.taskId, checkpoint.taskId)
})

test('abrupt exit during a write blocks automatic replay until a matching receipt is confirmed', async t => {
  const root = home(t)
  const url = new URL('../dist/index.js', import.meta.url).href
  const code = `
    import {run} from ${JSON.stringify(url)}
    await run({root:process.cwd(), goal:'transfer', checkpoint:true,
      configure(registry) {
        registry.register({name:'transfer',description:'transfer',inputSchema:{},source:'custom',risk:'write'},
          async () => process.exit(43))
      },
      model:async () => ({text:'',toolCalls:[{id:'w',name:'transfer',args:{}},{id:'b',name:'list_files',args:{}}]})
    })
  `
  assert.equal(spawnSync(process.execPath,['--input-type=module','-e',code],{cwd:root}).status,43)
  const {pending} = checkpointStatus(root)
  assert.equal(pending.name,'transfer')
  const {StandaloneRuntime} = await import('../dist/runtime/index.js')
  let calls = 0
  const service = () => new StandaloneRuntime({home:root,goal:'transfer',maxTicks:1,
    model:async messages => {
      calls++
      assert.match(messages.at(-2).content,/已生效/)
      assert.match(messages.at(-1).content,/未执行/)
      return done
    }})
  await service().start()
  assert.equal(calls,0)
  assert.throws(() => resolveCheckpoint(root,'wrong','applied'))
  resolveCheckpoint(root,pending.receipt,'applied')
  assert.throws(() => resolveCheckpoint(root,pending.receipt,'not_applied'))
  await service().start()
  assert.equal(calls,1)
  assert.equal(checkpointStatus(root),null)
})

test('write timeout cancels the handler and retains an uncertain effect', async t => {
  const root = home(t)
  let cancelled = false
  await assert.rejects(run({root,goal:'save',checkpoint:true,
    configure(registry) {
      registry.register({name:'save',description:'save',inputSchema:{},source:'custom',risk:'write',timeoutMs:10},
        async (_,ctx) => new Promise(() => ctx.signal.addEventListener('abort',()=>{ cancelled = true })))
    },
    model:async () => ({text:'',toolCalls:[{id:'x',name:'save',args:{}}]})
  }),/结果不明/)
  assert.equal(cancelled,true)
  assert.equal(checkpointStatus(root).pending.name,'save')
})

test('managed supervision requires a signed CLI and a healthy observation window', async t => {
  const dir = home(t), root = path.join(dir,'kernel')
  assert.equal(selectStandaloneKernel(dir,dir).bundled,true)
  const id = 'candidate'
  const slot = kernelSlotDir(root,id)
  fs.mkdirSync(path.join(slot,'dist'),{recursive:true})
  const files = ['dist/index.js','dist/cli.js','package.json'].map(file => {
    const content = file === 'package.json' ? '{"type":"module"}' : 'export {}'
    fs.writeFileSync(path.join(slot,file),content)
    return {path:file, size:content.length,sha256:createHash('sha256').update(content).digest('hex')}
  })
  const manifest = signKernelManifest(root,{
    files,formatVersion:1,name:'zhiliao-kernel',kernelVersion:'trial',coreVersion:'1',builtAt:'now',apiVersion:1,
    compatibility:{hostApi:1,extensionManifestVersions:[1],extensionStateFormatVersions:[1],extensionRunnerProtocols:[1]},
    entries:{index:'dist/index.js'},sourceDigest:'test'
  })
  fs.writeFileSync(path.join(slot,'manifest.json'),JSON.stringify(manifest))
  registerKernelSlot(root,{id,path:slot,kernelVersion:'trial'})
  assert.ok(activateKernelSlot(root,id).ok)
  assert.equal(selectStandaloneKernel(dir,dir).id,id)
  const trial = observeStandaloneTrial(dir,id,assert.fail,10)
  trial.tick(false)
  await wait(30)
  assert.equal(readKernelState(root).current,'bundled')
  trial.tick(true)
  assert.equal(readKernelState(root).current,id)
  trial.close()
})

test('offline extension launcher enforces write, network and process limits on macOS',
  {skip:process.platform!=='darwin'}, t => {
    const dir = home(t), dataDir = path.join(dir,'data')
    fs.mkdirSync(dataDir)
    const runnerFile = path.join(dir,'check.mjs')
    fs.writeFileSync(runnerFile,`
      import fs from 'node:fs'
      import assert from 'node:assert/strict'
      fs.writeFileSync('ok','ok')
      assert.equal(process.permission.has('net'),false)
      assert.equal(process.permission.has('child'),false)
      assert.throws(()=>fs.writeFileSync('../outside','no'))
    `)
    const sandbox=buildExtensionSandbox({extensionDir:dir,dataDir,runnerFile,grantedScopes:[]})
    const [cmd,args]=offlineExtensionCommand(process.execPath,[...sandbox.args,runnerFile])
    const result=spawnSync(cmd,args,{cwd:dataDir,env:sandbox.env,encoding:'utf8'})
    assert.equal(result.status,0,result.stderr)
    assert.ok(fs.existsSync(path.join(dataDir,'ok')))
    assert.throws(()=>offlineExtensionCommand(process.execPath,[...sandbox.args,'--allow-net']))
  })

test('only self tasks review a bypassed missing file once and verify the repaired recipe', async t => {
  const { install } = await import('../dist/index.js')
  for (const mode of ['self', 'user', 'decline']) {
    const root = home(t)
    const workspace = install(root)
    const file = path.join(root, 'pack.json')
    const pack = JSON.parse(fs.readFileSync(file, 'utf8'))
    const recipe = { name: 'report', source: 'read', file: 'old.txt', contains: 'FAIL', description: 'report' }
    pack.tools.push(recipe)
    fs.writeFileSync(file, JSON.stringify(pack))
    fs.writeFileSync(path.join(workspace, 'new.txt'), 'OK\nFAIL 23')
    let step = 0
    const call = (name, args = {}) => ({text:'', toolCalls:[{id:String(step), name, args}]})
    await run({ root, ...(mode === 'user' ? { goal: 'read only' } : {}), model: async messages => {
      const prompt = messages[0].content
      switch (++step) {
        case 1: return call('report')
        case 2:
          assert.equal(prompt.includes('数据文件已缺失'), mode !== 'user')
          return call('read_file', { file: 'new.txt' })
        case 3: return done
        case 4:
          assert.match(messages.at(-1).content, /临时绕行/)
          if (mode === 'decline') return done
          return call('adapt', { ...recipe, file: 'new.txt', kind: 'tool', action: 'put' })
        case 5:
          assert.match(prompt, /验证当前配方/)
          return call('report')
        case 6:
          assert.equal(messages.at(-1).content, 'FAIL 23')
          assert.doesNotMatch(prompt, /验证当前配方/)
          return done
        default: assert.fail('unbounded review')
      }
    } })
    assert.equal(step, mode === 'self' ? 6 : mode === 'user' ? 3 : 4)
  }
})

test('adapt validation failure before commit does not block checkpoint recovery', async t => {
  const root = home(t)
  let calls = 0
  await run({root, checkpoint:true, goal:'configure', model: async messages => {
    if (++calls === 1) return {text:'', toolCalls:[{id:'bad', name:'adapt',
      args:{action:'put',kind:'tool',name:'reader',description:'read file',file:'test.txt'}}]}
    assert.match(messages.at(-1).content, /缺少 source/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'pack.json'),'utf8')).tools.some(tool => tool.name === 'reader'), false)
    return done
  }})
  assert.equal(calls, 2)
  assert.equal(checkpointStatus(root), null)
})

test('a fixed read recipe can derive its label but requires a genuine tool call to verify', async t => {
  const { install } = await import('../dist/index.js')
  const root = home(t)
  fs.writeFileSync(path.join(install(root), 'input.txt'), 'live sample')
  let round = 0
  await run({root, goal:'create and read', model: async (messages, tools) => {
    if (++round === 1) return {text:'', toolCalls:[{id:'create', name:'adapt',
      args:{action:'put',kind:'tool',name:'reader',source:'read',file:'input.txt'}}]}
    if (round === 2) {
      assert.match(messages.at(-1).content, /尚未验证/)
      assert.match(tools.find(tool => tool.name === 'reader').description, /input\.txt/)
      return {text:'', toolCalls:[{id:'read', name:'reader',args:{}}]}
    }
    assert.equal(messages.at(-1).content, 'live sample')
    return done
  }})
  assert.equal(round, 3)
})

async function verifiedReader(t) {
  const { install } = await import('../dist/index.js')
  const root = home(t)
  const workspace = install(root)
  const file = path.join(root, 'pack.json')
  const pack = JSON.parse(fs.readFileSync(file, 'utf8'))
  const recipe = { name:'cost_delta', source:'read', file:'ledger.txt', contains:'DELTA', description:'成本核对，提取 DELTA 项' }
  pack.tools.push(recipe)
  const save = () => fs.writeFileSync(file, JSON.stringify(pack))
  save()
  fs.writeFileSync(path.join(workspace, recipe.file), 'INFO skip\nDELTA 42')
  fs.writeFileSync(path.join(root, 'task.txt'), '成本核对，给出最新 DELTA 项')
  const call = name => ({ text:'', toolCalls:[{ id:'check', name, args:{} }] })
  await run({root, model:async messages => messages.length === 2 ? call(recipe.name) : done})
  return { root, workspace, file, recipe, pack, save, call }
}

test('self tasks reuse the verified recipe after unrelated activity and reread fresh data', async t => {
  const {root, workspace, recipe, call} = await verifiedReader(t)
  await run({root, goal:'list', model:async messages => messages.length === 2 ? call('list_files') : done})
  fs.writeFileSync(path.join(workspace, recipe.file), 'DELTA 81')
  await run({root, model:async (messages, tools) => {
    if (messages.length === 2) {
      assert.deepEqual(tools.map(tool => tool.name), [recipe.name])
      return call(recipe.name)
    }
    assert.equal(messages.at(-1).content, 'DELTA 81')
    assert.ok(tools.some(tool => tool.name === 'read_file'))
    return done
  }})
})

test('reuse falls back to the task plan on a missing file or a declined suggestion', async t => {
  const {root, workspace, recipe, call} = await verifiedReader(t)
  fs.unlinkSync(path.join(workspace, recipe.file))
  for (const scenario of ['decline', 'missing', 'failed-before']) {
    let rounds = 0
    await run({root, model:async (messages, tools) => {
      if (++rounds === 1 && scenario !== 'failed-before') {
        assert.deepEqual(tools.map(tool => tool.name), [recipe.name])
        return scenario === 'decline' ? done : call(recipe.name)
      }
      assert.ok(tools.some(tool => tool.name === 'list_files'))
      if (scenario === 'missing') assert.match(messages.at(-1).content, /ENOENT/)
      return done
    }})
    assert.equal(rounds, scenario === 'failed-before' ? 1 : 2)
  }
})

test('reuse skips explicit user goals, unrelated tasks, ambiguity and changed recipes', async t => {
  const {root, pack, recipe, save} = await verifiedReader(t)
  const ordinary = async (_messages, tools) => {
    assert.ok(tools.some(tool => tool.name === 'list_files'))
    return done
  }
  await run({root, goal:'成本核对 DELTA', model:ordinary})
  for (const goal of ['核对其他业务的 DELTA', '禁止调用 cost_delta', '成本核对 DELTA other.txt']) {
    fs.writeFileSync(path.join(root, 'task.txt'), goal)
    await run({root, model:ordinary})
  }
  fs.writeFileSync(path.join(root, 'task.txt'), '成本核对 DELTA')
  pack.tools.push({...recipe, name:'another'})
  save()
  await run({root, model:ordinary})
  pack.tools.pop()
  recipe.file = 'changed.txt'
  save()
  await run({root, model:ordinary})
  const state = new SelfStateStore(path.join(root,'self')).read().state
  assert.equal(state.selfModelHistory.at(-1).model.capabilities.find(c => c.name === recipe.name).state.verified, false)
})

test('a preferred read does not authorize model requests for hidden writes', async t => {
  const {root, file, recipe} = await verifiedReader(t)
  let rounds = 0
  await run({root, checkpoint:true, model:async (messages, tools) => {
    if (++rounds === 1) {
      assert.deepEqual(tools.map(tool => tool.name), [recipe.name])
      return {text:'', toolCalls:[{id:'hidden', name:'adapt',
        args:{kind:'tool', action:'delete', name:recipe.name}}]}
    }
    assert.match(messages.at(-1).content, /不在当前任务计划/)
    assert.ok(tools.some(tool => tool.name === 'adapt'))
    return done
  }})
  assert.equal(rounds, 2)
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).tools.some(tool => tool.name === recipe.name))
})

test('current-only self queries omit prior answers without deleting comparison history', async t => {
  const root = home(t)
  const task = path.join(root, 'task.txt')
  const old = '成本核对 DELTA 4928'
  await run({root, model:async () => ({text:old, toolCalls:[]})})
  for (const [goal, expected] of [['成本核对，只返回今天的 DELTA', false], ['成本核对，对比历史 DELTA', true]]) {
    fs.writeFileSync(task, goal)
    await run({root, model:async messages => {
      assert.equal(messages[0].content.includes(old), expected)
      return done
    }})
  }
})
