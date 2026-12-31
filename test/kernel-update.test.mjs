import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  KERNEL_HOST_API_VERSION,
  activateKernelSlot,
  chooseKernelSlot,
  ensureKernelSigningKey,
  ensureKernelState,
  failKernelCandidate,
  kernelSlotDir,
  promoteKernelCandidate,
  readKernelState,
  registerKernelSlot,
  rollbackKernelCandidate,
  setKernelObservation,
  signKernelManifest,
  verifyKernelSlot
} from '../dist/self/kernel-update.js'

function writeSlot(root, id, content = 'export const value = 1\n') {
  const dir = kernelSlotDir(root, id)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), content)
  const file = path.join(dir, 'dist', 'index.js')
  const manifest = {
    formatVersion: 1,
    name: 'zhiliao-kernel',
    kernelVersion: `0.1.0-${id}`,
    coreVersion: '0.1.0',
    builtAt: new Date().toISOString(),
    apiVersion: KERNEL_HOST_API_VERSION,
    compatibility: {
      hostApi: KERNEL_HOST_API_VERSION,
      extensionManifestVersions: [1],
      extensionStateFormatVersions: [1],
      extensionRunnerProtocols: [1]
    },
    sourceDigest: crypto.createHash('sha256').update(content).digest('hex'),
    entries: { index: 'dist/index.js' },
    files: [
      {
        path: 'package.json',
        size: fs.statSync(path.join(dir, 'package.json')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'package.json'))).digest('hex')
      },
      {
        path: 'dist/index.js',
        size: fs.statSync(file).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
      }
    ]
  }
  const signed = signKernelManifest(root, manifest)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(signed, null, 2))
  return { dir, manifest: signed }
}

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zhiliao-kernel-update-'))
}

test('kernel slot manifests are verified against files and the local signing key', () => {
  const root = tempRoot()
  const defaultDir = path.join(root, 'default')
  ensureKernelSigningKey(root)
  const { dir } = writeSlot(root, 'slot-a')
  const ok = verifyKernelSlot(root, 'slot-a', dir)
  assert.equal(ok.ok, true)
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'export const value = 2\n')
  const tampered = verifyKernelSlot(root, 'slot-a', dir)
  assert.equal(tampered.ok, false)
  assert.match(tampered.errors.join('\n'), /哈希不符/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('candidate activation loads on next start and rolls back after repeated failures', () => {
  let now = 1_000_000
  const root = tempRoot()
  const defaultDir = path.join(root, 'default')
  ensureKernelSigningKey(root)
  fs.mkdirSync(path.join(defaultDir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(defaultDir, 'dist', 'index.js'), 'export const bundled = true\n')
  ensureKernelState(root, defaultDir, now)
  const { dir, manifest } = writeSlot(root, 'slot-b')
  registerKernelSlot(root, {
    id: 'slot-b',
    kernelVersion: manifest.kernelVersion,
    coreVersion: manifest.coreVersion,
    path: dir,
    sourceDigest: manifest.sourceDigest,
    apiVersion: manifest.apiVersion,
    compatibility: manifest.compatibility,
    verifiedAt: now
  }, { at: now, ok: true, version: manifest.kernelVersion, slotId: 'slot-b' }, now)
  const activated = activateKernelSlot(root, 'slot-b', now)
  assert.equal(activated.ok, true)
  assert.equal(activated.previousStable, 'bundled')
  now += 1000
  const first = chooseKernelSlot(root, defaultDir, { now })
  assert.equal(first.id, 'slot-b')
  assert.equal(first.trial, true)
  assert.equal(first.attempt, 1)
  now += 1000
  const second = chooseKernelSlot(root, defaultDir, { now })
  assert.equal(second.id, 'slot-b')
  assert.equal(second.attempt, 2)
  now += 1000
  const rolled = chooseKernelSlot(root, defaultDir, { now })
  assert.equal(rolled.id, 'bundled')
  assert.equal(rolled.rolledBackFrom, 'slot-b')
  const state = readKernelState(root)
  assert.equal(state.candidate, undefined)
  assert.equal(state.slots['slot-b'].status, 'quarantined')
  assert.match(state.lastRollbackReason, /连续 2 次/)
  fs.rmSync(root, { recursive: true, force: true })
})

test('observation window promotes a healthy candidate and preserves the previous stable slot', () => {
  let now = 2_000_000
  const root = tempRoot()
  const defaultDir = path.join(root, 'default')
  ensureKernelSigningKey(root)
  ensureKernelState(root, defaultDir, now)
  const { dir, manifest } = writeSlot(root, 'slot-c')
  registerKernelSlot(root, {
    id: 'slot-c',
    kernelVersion: manifest.kernelVersion,
    coreVersion: manifest.coreVersion,
    path: dir,
    sourceDigest: manifest.sourceDigest,
    apiVersion: manifest.apiVersion,
    compatibility: manifest.compatibility,
    verifiedAt: now
  }, undefined, now)
  assert.equal(activateKernelSlot(root, 'slot-c', now).ok, true)
  const trial = chooseKernelSlot(root, defaultDir, { now: now + 1000 })
  assert.equal(trial.id, 'slot-c')
  setKernelObservation(root, { slotId: 'slot-c', startedAt: now, windowMs: 60_000, pid: 42 }, now)
  now += 2000
  assert.equal(promoteKernelCandidate(root, 'slot-c', now).ok, true)
  const state = readKernelState(root)
  assert.equal(state.current, 'slot-c')
  assert.equal(state.stable, 'slot-c')
  assert.equal(state.candidate, undefined)
  assert.equal(state.observation, undefined)
  assert.equal(state.slots['slot-c'].promotedAt, now)
  assert.equal(state.slots.bundled.status, 'bundled')
  fs.rmSync(root, { recursive: true, force: true })
})

test('failed candidate can be rolled back explicitly and cannot be reactivated silently', () => {
  const root = tempRoot()
  const defaultDir = path.join(root, 'default')
  ensureKernelSigningKey(root)
  ensureKernelState(root, defaultDir)
  const { dir, manifest } = writeSlot(root, 'slot-d')
  registerKernelSlot(root, {
    id: 'slot-d',
    kernelVersion: manifest.kernelVersion,
    path: dir,
    apiVersion: manifest.apiVersion,
    compatibility: manifest.compatibility
  })
  assert.equal(activateKernelSlot(root, 'slot-d').ok, true)
  const rolled = rollbackKernelCandidate(root, '启动自检失败')
  assert.equal(rolled.ok, true)
  assert.equal(rolled.rolledBackFrom, 'slot-d')
  assert.equal(readKernelState(root).candidate, undefined)
  assert.equal(activateKernelSlot(root, 'slot-d').ok, false)
  failKernelCandidate(root, 'slot-d', 'again')
  fs.rmSync(root, { recursive: true, force: true })
})

test('slot verification covers desktop submodules and package resolution', t => {
  const root = tempRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { dir } = writeSlot(root, 'extra')
  const extra = path.join(dir, 'dist', 'unexpected.js')
  fs.writeFileSync(extra, 'export default 1')
  assert.match(verifyKernelSlot(root, 'extra', dir).errors.join(), /未受清单保护/)
  fs.unlinkSync(extra)
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}')
  assert.equal(verifyKernelSlot(root, 'extra', dir).ok, false)
})

test('reactivation cannot reset trial counts and promotion rechecks files', t => {
  const root = tempRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const fallback = path.join(root, 'default')
  ensureKernelState(root, fallback)
  const id = 'trial'
  const { dir, manifest } = writeSlot(root, id)
  registerKernelSlot(root, { id, path: dir, kernelVersion: manifest.kernelVersion })
  assert.equal(activateKernelSlot(root, id).ok, true)
  assert.equal(promoteKernelCandidate(root, id).ok, false)
  assert.equal(chooseKernelSlot(root, fallback).attempt, 1)
  assert.equal(activateKernelSlot(root, id).ok, true)
  assert.equal(readKernelState(root).slots[id].attempts, 1)
  fs.appendFileSync(path.join(dir, 'dist/index.js'), '// changed')
  assert.equal(promoteKernelCandidate(root, id).ok, false)
  assert.equal(chooseKernelSlot(root, fallback).id, 'bundled')
})
