#!/usr/bin/env node
/**
 * 应用内 / 构建期内核编译器。
 *
 * 输入一份受管的内核 TypeScript 源码树（应用自带或 userData 中可写的副本），
 * 使用应用自带的 TypeScript 工具链编译成可运行的 ESM bundle，并运行内核自带测试。
 * 它不读取开发仓库路径、不执行 npm、不接受模型追加的命令或参数。
 *
 * 用法：
 *   node scripts/kernel-builder.mjs --source <dir> --out <dir> --typescript <typescript.js>
 *     [--type-roots <@types 目录>] [--tests <dir>] [--skip-tests] [--result <json>]
 *
 * 成功时写出 <out>/dist、<out>/test、<out>/package.json、<out>/manifest.json，
 * 并把结果（含错误与日志尾部）写到 --result 指定的 JSON 文件 / 标准输出。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const name = arg.slice(2)
    if (name === 'skip-tests') {
      out.skipTests = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`)
    out[name] = value
    i++
  }
  return out
}

function walk(dir, prefix = '') {
  const files = []
  if (!fs.existsSync(dir)) return files
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(absolute, relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files.sort()
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function canonicalTextFiles(root, prefix = '') {
  const files = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...canonicalTextFiles(absolute, relative))
    else if (entry.isFile()) files.push(relative)
  }
  return files.sort()
}

function sourceDigest(root) {
  const hash = crypto.createHash('sha256')
  for (const relative of canonicalTextFiles(root)) {
    hash.update(relative.replace(/\\/g, '/'))
    hash.update('\0')
    hash.update(fs.readFileSync(path.join(root, relative)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function flattenDiagnostics(ts, diagnostics) {
  return diagnostics
    .slice(0, 80)
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
      if (diagnostic.file && diagnostic.start !== undefined) {
        const pos = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
        return `${path.relative(process.cwd(), diagnostic.file.fileName)}:${pos.line + 1}:${pos.character + 1} TS${diagnostic.code} ${message}`
      }
      return `TS${diagnostic.code} ${message}`
    })
    .join('\n')
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const sourceDir = args.source ? path.resolve(args.source) : ''
  const outDir = args.out ? path.resolve(args.out) : ''
  if (!sourceDir || !outDir) throw new Error('需要 --source 与 --out')
  if (!fs.existsSync(path.join(sourceDir, 'index.ts')) && !fs.existsSync(path.join(sourceDir, 'src', 'index.ts'))) {
    throw new Error(`内核源码目录无效：${sourceDir}`)
  }
  // 兼容 source 指向内核仓库根目录（带 src/）或 src 本身。
  const srcRoot = fs.existsSync(path.join(sourceDir, 'src', 'index.ts'))
    ? path.join(sourceDir, 'src')
    : sourceDir
  const typescriptPath = args.typescript ? path.resolve(args.typescript) : ''
  if (!typescriptPath || !fs.existsSync(typescriptPath)) {
    throw new Error(`缺少 TypeScript 编译器：${typescriptPath || '(未指定)'}`)
  }
  const resultPath = args.result ? path.resolve(args.result) : ''
  const startedAt = Date.now()
  const result = {
    ok: false,
    stage: 'prepare',
    sourceDir: srcRoot,
    builtAt: new Date(startedAt).toISOString(),
    log: '',
    errors: []
  }
  const finish = (code = 0) => {
    const text = `${JSON.stringify(result, null, 2)}\n`
    if (resultPath) writeText(resultPath, text)
    process.stdout.write(`${JSON.stringify({ ok: result.ok, stage: result.stage, kernelVersion: result.manifest?.kernelVersion ?? null, summary: result.summary ?? null })}\n`)
    process.exitCode = code
  }

  try {
    fs.rmSync(outDir, { recursive: true, force: true })
    fs.mkdirSync(outDir, { recursive: true })
    const require = createRequire(import.meta.url)
    const ts = require(typescriptPath)
    const distDir = path.join(outDir, 'dist')
    const typeRoots = args['type-roots'] ? [path.resolve(args['type-roots'])] : []
    const rootNames = walk(srcRoot)
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
      .map((file) => path.join(srcRoot, file))
    if (!rootNames.length) throw new Error('内核源码里没有 TypeScript 文件')
    const options = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      skipLibCheck: true,
      declaration: false,
      sourceMap: false,
      noEmitOnError: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      rootDir: srcRoot,
      outDir: distDir,
      ...(typeRoots.length ? { typeRoots, types: ['node'] } : { types: [] })
    }
    result.stage = 'typecheck'
    const program = ts.createProgram(rootNames, options)
    const preEmit = ts.getPreEmitDiagnostics(program)
    if (preEmit.length) {
      result.errors = flattenDiagnostics(ts, preEmit).split('\n').slice(0, 80)
      result.log = result.errors.join('\n')
      finish(1)
      return
    }
    const emit = program.emit()
    const emitDiagnostics = [...preEmit, ...emit.diagnostics]
    if (emitDiagnostics.length || emit.emitSkipped) {
      result.stage = 'emit'
      result.errors = flattenDiagnostics(ts, emitDiagnostics).split('\n').slice(0, 80)
      result.log = result.errors.join('\n')
      finish(1)
      return
    }
    if (!fs.existsSync(path.join(distDir, 'index.js'))) {
      throw new Error('编译完成但没有生成 dist/index.js')
    }
    writeText(path.join(outDir, 'package.json'), `${JSON.stringify({ name: 'zhiliao-kernel', type: 'module', private: true }, null, 2)}\n`)

    // 内核自带测试是验证的一部分；测试通过才允许签名 / 激活。
    let tests = { ran: false, total: 0, passed: 0, failed: 0 }
    if (!args.skipTests) {
      result.stage = 'test'
      const testsDir = args.tests
        ? path.resolve(args.tests)
        : fs.existsSync(path.join(sourceDir, '..', 'test'))
          ? path.join(sourceDir, '..', 'test')
          : ''
      if (!testsDir || !fs.existsSync(testsDir)) throw new Error('缺少内核测试用例目录')
      fs.cpSync(testsDir, path.join(outDir, 'test'), { recursive: true })
      const testFiles = fs
        .readdirSync(path.join(outDir, 'test'))
        .filter((name) => name.endsWith('.test.mjs'))
        .map((name) => path.join('test', name))
      const run = spawnSync(process.execPath, ['--test', ...testFiles], {
        cwd: outDir,
        encoding: 'utf8',
        timeout: 180_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, NODE_ENV: 'test' }
      })
      const output = `${String(run.stdout ?? '')}\n${String(run.stderr ?? '')}`
      const passMatch = /^# pass (\d+)/m.exec(output) ?? /^ℹ pass (\d+)/m.exec(output)
      const failMatch = /^# fail (\d+)/m.exec(output) ?? /^ℹ fail (\d+)/m.exec(output)
      const totalMatch = /^# tests (\d+)/m.exec(output) ?? /^ℹ tests (\d+)/m.exec(output)
      tests = {
        ran: true,
        total: Number(totalMatch?.[1] ?? 0),
        passed: Number(passMatch?.[1] ?? 0),
        failed: Number(failMatch?.[1] ?? 0)
      }
      result.tests = tests
      result.log = output.slice(-12000)
      if (run.error || run.status !== 0 || tests.failed > 0) {
        result.stage = 'test'
        result.errors = [run.error ? String(run.error) : `内核测试失败（退出码 ${String(run.status)}，失败 ${tests.failed}）`]
        finish(1)
        return
      }
    }
    result.tests = tests

    // 从编译产物读取内核自述的 API 与兼容常量，写进清单，供稳定宿主在加载前判断。
    result.stage = 'manifest'
    const kernelModule = await import(`${pathToFileURL(path.join(distDir, 'kernel.js')).href}?t=${Date.now()}`)
    const extensionsModule = await import(`${pathToFileURL(path.join(distDir, 'extensions', 'types.js')).href}?t=${Date.now()}`)
    const runtimeModule = await import(`${pathToFileURL(path.join(distDir, 'runtime', 'extension-runtime.js')).href}?t=${Date.now()}`)
    const pkgFile = [
      path.join(srcRoot, 'package.json'),
      path.join(sourceDir, 'package.json'),
      path.join(srcRoot, '..', 'package.json')
    ].find((file) => fs.existsSync(file))
    if (!pkgFile) throw new Error(`找不到内核 package.json（源码目录 ${srcRoot}）`)
    const pkg = readJson(pkgFile)
    const sourceHash = sourceDigest(srcRoot)
    const kernelVersion = `${String(pkg.version ?? '0.0.0')}-${sourceHash.slice(0, 8)}`
    const files = walk(outDir)
      .filter((file) => file !== 'manifest.json' && !file.startsWith('test/'))
      .map((file) => {
        const absolute = path.join(outDir, file)
        return { path: file, size: fs.statSync(absolute).size, sha256: sha256File(absolute) }
      })
    const manifest = {
      formatVersion: 1,
      name: 'zhiliao-kernel',
      kernelVersion,
      coreVersion: String(pkg.version ?? '0.0.0'),
      builtAt: new Date().toISOString(),
      apiVersion: kernelModule.KERNEL_API_VERSION,
      compatibility: {
        hostApi: kernelModule.KERNEL_API_VERSION,
        extensionManifestVersions: [...(extensionsModule.EXTENSION_MANIFEST_VERSION !== undefined ? [extensionsModule.EXTENSION_MANIFEST_VERSION] : [])],
        extensionStateFormatVersions: [...(runtimeModule.EXTENSION_STATE_FORMAT_VERSION !== undefined ? [runtimeModule.EXTENSION_STATE_FORMAT_VERSION] : [])],
        extensionRunnerProtocols: [...(extensionsModule.EXTENSION_RUNNER_PROTOCOL_VERSION !== undefined ? [extensionsModule.EXTENSION_RUNNER_PROTOCOL_VERSION] : [])]
      },
      sourceDigest: sourceHash,
      entries: { index: 'dist/index.js' },
      selftest: kernelModule.runKernelSelfCheck ? kernelModule.runKernelSelfCheck() : undefined,
      files
    }
    writeText(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    result.stage = 'done'
    result.ok = true
    result.manifest = manifest
    result.summary = {
      kernelVersion,
      files: files.length,
      tests,
      apiVersion: manifest.apiVersion,
      sourceDigest: sourceHash
    }
    result.durationMs = Date.now() - startedAt
    finish(0)
  } catch (err) {
    result.errors = [err instanceof Error ? err.message : String(err)]
    result.log = `${result.log ? `${result.log}\n` : ''}${result.errors.join('\n')}`.slice(-12000)
    finish(1)
  }
}

void main()
