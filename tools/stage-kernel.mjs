#!/usr/bin/env node
// 由操作员在可信源码树内运行。构建进程不继承服务模型密钥。
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureKernelState, kernelSlotDir, readKernelStateStrict, registerKernelSlot,
  signKernelManifest, verifyKernelSlot
} from '../dist/self/kernel-update.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = path.resolve(process.env.ZHILIAO_HOME || path.join(os.homedir(), '.zhiliao-core'), 'kernel')
const state = readKernelStateStrict(root)
if (!state.ok) throw new Error(state.reason)
ensureKernelState(root, repo)
const temp = fs.mkdtempSync(path.join(root, 'build-'))
const output = path.join(temp, 'output')
const report = path.join(temp, 'result.json')
try {
  const env = { HOME: temp, TMPDIR: temp, PATH: process.env.PATH, LANG: process.env.LANG }
  const build = spawnSync(process.execPath, [
    path.join(repo, 'tools/kernel-builder.mjs'), '--source', path.join(repo, 'src'),
    '--out', output, '--typescript', path.join(repo, 'node_modules/typescript/lib/typescript.js'),
    '--type-roots', path.join(repo, 'node_modules/@types'), '--tests', path.join(repo, 'test'),
    '--result', report
  ], { cwd: temp, env, timeout: 240_000, stdio: 'inherit' })
  if (build.error) throw build.error
  const { ok, tests, manifest, errors, log } = JSON.parse(fs.readFileSync(report, 'utf8'))
  if (build.status !== 0 || !ok || !tests?.ran || !tests.passed || tests.failed || !manifest?.selftest?.ok) {
    throw new Error([...(errors ?? []), log, '构建、测试或自检未通过，未登记候选'].join('\n'))
  }
  if (!manifest.files.some(file => file.path === 'dist/cli.js')) throw new Error('缺少 CLI 入口')
  const signed = signKernelManifest(root, manifest)
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(signed), { mode: 0o600 })
  const id = 'k-' + manifest.sourceDigest.slice(0, 12) + '-' + randomUUID().slice(0, 8)
  const verified = verifyKernelSlot(root, id, output)
  if (!verified.ok) throw new Error(verified.errors.join('\n'))
  const dir = kernelSlotDir(root, id)
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  fs.renameSync(output, dir)
  registerKernelSlot(root, {
    id, path: dir, kernelVersion: manifest.kernelVersion, coreVersion: manifest.coreVersion,
    manifestDigest: verified.manifestDigest, sourceDigest: manifest.sourceDigest,
    compatibility: manifest.compatibility, apiVersion: manifest.apiVersion, verifiedAt: Date.now()
  })
  console.log(JSON.stringify({ id, version: manifest.kernelVersion, passed: tests.passed }))
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
