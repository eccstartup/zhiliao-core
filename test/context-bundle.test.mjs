import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CONTEXT_BUNDLE_FORMAT,
  CONTEXT_BUNDLE_VERSION,
  previewContextBundleExport,
  readContextBundle,
  rewriteContextBundleLinks,
  scanContextBundleText,
  writeContextBundle
} from '../dist/index.js'

function profile(t, prefix = 'zhiliao-bundle-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeSkill(root, name = 'meeting-skill') {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Summarize a meeting.\n---\n\n# Steps\n\nRead references/notes.md.\n`
  )
  fs.writeFileSync(path.join(dir, 'references', 'notes.md'), '# Notes\n\nkeep me\n')
  return dir
}

function bundleInput(root, extra = {}) {
  const skillDir = makeSkill(root)
  const artifactPath = path.join(root, 'report.md')
  fs.writeFileSync(artifactPath, '# Report\n\nThe result.\n')
  return {
    instructions: '# 项目约定\n\n回答请用中文。\n',
    skills: [{ dir: skillDir }],
    knowledge: [
      {
        id: 'meeting-2026',
        title: '会议纪要',
        content: '# 会议\n\n决定了 A。\n',
        source: { kind: 'web', url: 'https://example.com/meeting' },
        tags: ['meeting', 'decision'],
        snapshotAt: 1700000000000,
        license: 'CC-BY-4.0'
      }
    ],
    artifacts: [
      { path: 'report.md', sourcePath: artifactPath },
      { path: 'images/logo.bin', data: Uint8Array.from([0, 1, 2, 255]) }
    ],
    generator: { name: 'zhiliao', version: '0.14.1' },
    createdAt: 1800000000000,
    ...extra
  }
}

test('Context Bundle v1 writes the agreed layout and reads it back losslessly', (t) => {
  const root = profile(t)
  const target = path.join(root, 'bundle')
  const input = bundleInput(root)
  const written = writeContextBundle(target, input)
  assert.equal(written.ok, true, written.error)
  assert.equal(written.manifest.format, CONTEXT_BUNDLE_FORMAT)
  assert.equal(written.manifest.version, CONTEXT_BUNDLE_VERSION)

  for (const rel of [
    'context.json',
    'AGENTS.md',
    'skills/meeting-skill/SKILL.md',
    'skills/meeting-skill/references/notes.md',
    'knowledge/meeting-2026/source.md',
    'knowledge/meeting-2026/meta.json',
    'artifacts/report.md',
    'artifacts/images/logo.bin'
  ]) {
    assert.equal(fs.existsSync(path.join(target, rel)), true, `${rel} should exist`)
  }
  // 不导出对话、内部索引或任何本机绝对路径。
  assert.equal(JSON.stringify(written.manifest).includes(root), false)
  assert.equal(JSON.stringify(written.manifest).includes('chunks'), false)

  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'context.json'), 'utf8'))
  assert.equal(manifest.instructions.path, 'AGENTS.md')
  assert.equal(manifest.knowledge[0].contentHash.length, 64)
  assert.equal(manifest.knowledge[0].bytes, Buffer.byteLength(input.knowledge[0].content, 'utf8'))
  assert.equal(manifest.knowledge[0].metaPath, 'knowledge/meeting-2026/meta.json')
  assert.equal(manifest.skills[0].name, 'meeting-skill')
  assert.ok(manifest.skills[0].files.some((f) => f.path === 'skills/meeting-skill/references/notes.md'))
  assert.ok(manifest.artifacts.some((a) => a.path === 'artifacts/report.md'))
  assert.equal(manifest.totals.files, 7)
  assert.deepEqual(manifest.totals, diskTotals(target))

  const read = readContextBundle(target)
  assert.equal(read.ok, true, read.error)
  assert.equal(read.instructions.content, input.instructions)
  assert.equal(read.instructions.sha256, manifest.instructions.sha256)
  assert.equal(read.skills.length, 1)
  assert.equal(read.skills[0].name, 'meeting-skill')
  assert.equal(read.skills[0].validation.ok, true)
  assert.equal(read.knowledge.length, 1)
  assert.equal(read.knowledge[0].content, input.knowledge[0].content)
  assert.equal(read.knowledge[0].contentHash, manifest.knowledge[0].contentHash)
  assert.equal(read.knowledge[0].meta.title, '会议纪要')
  assert.deepEqual(read.knowledge[0].tags, ['meeting', 'decision'])
  assert.equal(read.knowledge[0].license, 'CC-BY-4.0')
  assert.equal(read.artifacts.length, 2)
  assert.equal(read.artifacts[0].data.toString('utf8'), '# Report\n\nThe result.\n')
  assert.deepEqual([...read.artifacts[1].data], [0, 1, 2, 255])
  assert.equal(read.artifacts[1].relativePath, 'images/logo.bin')
  assert.deepEqual(read.unsupported, [])
  assert.deepEqual(read.skipped, [])
  assert.equal(read.issues.filter((i) => i.severity === 'error').length, 0)
})

function diskTotals(root) {
  let files = 0
  let bytes = 0
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.name !== 'context.json' || dir !== root) {
        files++
        bytes += fs.statSync(abs).size
      }
    }
  }
  walk(root)
  return { files, bytes }
}

test('Context Bundle export preview lists files and does not touch the target', (t) => {
  const root = profile(t)
  const target = path.join(root, 'preview-bundle')
  const preview = previewContextBundleExport(bundleInput(root))
  assert.equal(preview.ok, true, preview.error)
  assert.equal(fs.existsSync(target), false)
  const files = preview.files.map((file) => file.path)
  assert.ok(files.includes('AGENTS.md'))
  assert.ok(files.includes('knowledge/meeting-2026/source.md'))
  assert.ok(files.includes('artifacts/report.md'))
  assert.equal(files.includes('context.json'), false)
  assert.equal(preview.totals.files, files.length)
  assert.equal(preview.manifest.knowledge[0].title, '会议纪要')
})

test('Context Bundle refuses to overwrite by default and replace works only with explicit overwrite', (t) => {
  const root = profile(t)
  const target = path.join(root, 'bundle')
  const first = writeContextBundle(target, bundleInput(root, { instructions: '# one\n' }))
  assert.equal(first.ok, true, first.error)
  const before = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8')
  const second = writeContextBundle(target, bundleInput(root, { instructions: '# two\n' }))
  assert.equal(second.ok, false)
  assert.match(second.error, /不覆盖/)
  assert.equal(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), before)
  const third = writeContextBundle(
    target,
    bundleInput(root, { instructions: '# two\n' }),
    { overwrite: true }
  )
  assert.equal(third.ok, true, third.error)
  assert.equal(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), '# two\n')
  // 直接写进空的已有目录也可以。
  const empty = path.join(root, 'empty')
  fs.mkdirSync(empty)
  assert.equal(writeContextBundle(empty, bundleInput(root)).ok, true)
})

test('Context Bundle preview / write flags sensitive text, redacts it, and needs explicit consent', (t) => {
  const root = profile(t)
  const secret = 'sk-1234567890abcdefghijklmnop'
  const input = {
    knowledge: [
      {
        id: 'secret-note',
        title: '配置',
        content: `OPENAI_API_KEY=${secret}\nAuthorization: Bearer abcdefghijklmnopqrstuvwx\n`
      }
    ]
  }
  const preview = previewContextBundleExport(input)
  assert.equal(preview.ok, true, preview.error)
  assert.ok(preview.sensitive.length >= 2)
  assert.equal(JSON.stringify(preview.sensitive).includes(secret), false)
  assert.ok(preview.sensitive.some((f) => f.rule === 'provider-api-key'))
  assert.ok(preview.sensitive.some((f) => f.rule === 'credential-assignment'))

  const target = path.join(root, 'secret-bundle')
  const refused = writeContextBundle(target, input)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /敏感/)
  assert.equal(fs.existsSync(target), false)

  const allowed = writeContextBundle(target, input, { allowSensitive: true })
  assert.equal(allowed.ok, true, allowed.error)
  assert.ok(allowed.sensitive.length >= 2)
  assert.equal(readContextBundle(target).ok, true)
  assert.ok(scanContextBundleText('ghp_0123456789abcdefghijklmnopqrstuvwx').length >= 1)
  assert.deepEqual(scanContextBundleText('nothing secret here'), [])
})

test('Context Bundle read rejects tampering, traversal, symlinks and unsupported versions', (t) => {
  const root = profile(t)
  const make = (name) => {
    const target = path.join(root, name)
    const result = writeContextBundle(target, bundleInput(root))
    assert.equal(result.ok, true, result.error)
    return target
  }

  const tampered = make('tampered')
  const tamperedSource = path.join(tampered, 'knowledge', 'meeting-2026', 'source.md')
  fs.writeFileSync(tamperedSource, fs.readFileSync(tamperedSource, 'utf8').replace('A', 'B'))
  const badHash = readContextBundle(tampered)
  assert.equal(badHash.ok, false)
  assert.ok(badHash.issues.some((i) => i.severity === 'error' && /sha256/.test(i.message)))

  const metaMismatch = make('meta-mismatch')
  const metaPath = path.join(metaMismatch, 'knowledge', 'meeting-2026', 'meta.json')
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  meta.title = 'tampered title'
  fs.writeFileSync(metaPath, JSON.stringify(meta))
  assert.equal(readContextBundle(metaMismatch).ok, false)

  const version = make('version')
  const manifestPath = path.join(version, 'context.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.version = 2
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const unsupportedVersion = readContextBundle(version)
  assert.equal(unsupportedVersion.ok, false)
  assert.match(unsupportedVersion.error, /版本/)

  const traversal = make('traversal')
  const manifest2 = JSON.parse(fs.readFileSync(path.join(traversal, 'context.json'), 'utf8'))
  manifest2.artifacts[0].path = 'artifacts/../escape.md'
  fs.writeFileSync(path.join(traversal, 'context.json'), JSON.stringify(manifest2))
  assert.equal(readContextBundle(traversal).ok, false)

  const linked = make('linked')
  fs.symlinkSync('report.md', path.join(linked, 'artifacts', 'leak.md'))
  const symlinked = readContextBundle(linked)
  assert.equal(symlinked.ok, false)
  assert.match(symlinked.error, /符号链接/)

  const limited = readContextBundle(make('limited'), { maxFiles: 1 })
  assert.equal(limited.ok, false)
  assert.match(limited.error, /文件数/)
})

test('Context Bundle skips a skill directory with files not declared in the manifest', (t) => {
  const root = profile(t)
  const target = path.join(root, 'bundle')
  assert.equal(writeContextBundle(target, bundleInput(root)).ok, true)
  const manifestPath = path.join(target, 'context.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.skills[0].files = manifest.skills[0].files.filter((f) => f.path.endsWith('/SKILL.md'))
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const read = readContextBundle(target)
  assert.equal(read.ok, true, read.error)
  assert.equal(read.skills.length, 0)
  assert.ok(read.skipped.some((s) => s.kind === 'skill'))
  assert.ok(read.unsupported.includes('skills/meeting-skill/references/notes.md'))
})

test('Context Bundle reports unknown files but keeps valid components', (t) => {
  const root = profile(t)
  const target = path.join(root, 'bundle')
  assert.equal(writeContextBundle(target, bundleInput(root)).ok, true)
  fs.mkdirSync(path.join(target, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(target, 'notes', 'extra.md'), 'not declared')
  const read = readContextBundle(target)
  assert.equal(read.ok, true, read.error)
  assert.deepEqual(read.unsupported, ['notes/extra.md'])
  assert.ok(read.issues.some((i) => i.severity === 'warning' && /未被清单声明/.test(i.message)))
  // 未声明文件不会被当作内容返回。
  assert.equal(read.knowledge.length, 1)
  assert.equal(read.artifacts.length, 2)
})

test('Context Bundle export skips invalid skills, duplicate ids and records them', (t) => {
  const root = profile(t)
  const invalidDir = path.join(root, 'bad-skill')
  fs.mkdirSync(invalidDir)
  fs.writeFileSync(path.join(invalidDir, 'SKILL.md'), 'not a skill')
  const preview = previewContextBundleExport({
    skills: [{ dir: invalidDir }],
    knowledge: [
      { id: 'same', title: 'one', content: 'first' },
      { id: 'same', title: 'two', content: 'second' }
    ]
  })
  assert.equal(preview.ok, true, preview.error)
  assert.equal(preview.skipped.length, 2)
  assert.equal(preview.manifest.skills.length, 0)
  assert.equal(preview.manifest.knowledge.length, 1)
  assert.equal(preview.manifest.knowledge[0].title, 'one')
  assert.match(preview.skipped.join('\n'), /Skill 无效|重复/)

  const onlyInvalid = writeContextBundle(path.join(root, 'empty-bundle'), {
    skills: [{ dir: invalidDir }]
  })
  assert.equal(onlyInvalid.ok, false)
  assert.equal(fs.existsSync(path.join(root, 'empty-bundle')), false)
})

test('Context Bundle link rewriting converts mapped absolute links and reports unresolved ones', () => {
  const text = [
    '# Doc',
    'See [report](/work/report.md#sec) and [site](https://example.com) and [missing](/work/none.md).',
    'Inline `[code](/work/report.md)` stays.',
    '```md',
    '[fenced](/work/report.md)',
    '```',
    '[rel](../../artifacts/report.md)',
    '[escape](../../../etc/passwd)',
    '[outside](/work/site)',
    '[bad-target](/work/gone.md)'
  ].join('\n')
  const result = rewriteContextBundleLinks(text, {
    from: 'knowledge/k1/source.md',
    links: [
      { path: '/work/report.md', bundlePath: 'artifacts/report.md' },
      { path: '/work/site', sourceUrl: 'https://example.com/site' },
      { path: '/work/gone.md', bundlePath: 'artifacts/gone.md' }
    ],
    exists: (rel) => rel === 'artifacts/report.md' || rel === 'knowledge/k1/../../artifacts/report.md'
  })
  assert.match(result.text, /\[report\]\(\.\.\/\.\.\/artifacts\/report\.md#sec\)/)
  assert.match(result.text, /\[site\]\(https:\/\/example\.com\)/)
  assert.match(result.text, /\[missing\]\(\/work\/none\.md\)/)
  assert.match(result.text, /Inline `\[code\]\(\/work\/report\.md\)` stays\./)
  assert.match(result.text, /```md\n\[fenced\]\(\/work\/report\.md\)\n```/)
  assert.match(result.text, /\[rel\]\(\.\.\/\.\.\/artifacts\/report\.md\)/)
  assert.match(result.text, /\[escape\]\(\.\.\/\.\.\/\.\.\/etc\/passwd\)/)
  assert.match(result.text, /\[outside\]\(https:\/\/example\.com\/site\)/)
  assert.match(result.text, /\[bad-target\]\(\/work\/gone\.md\)/)
  const reasons = result.unresolved.map((item) => item.reason).join('\n')
  assert.match(reasons, /绝对路径/)
  assert.match(reasons, /越出包根/)
  assert.match(reasons, /目标不在包内/)
  assert.equal(result.rewritten, 2)
})
