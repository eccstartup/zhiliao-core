import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  previewAgentPluginExport,
  readAgentPlugin,
  writeAgentPluginExport
} from '../dist/index.js'

function tempDir(t, prefix = 'zhiliao-plugin-export-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeSkill(root, name = 'meeting-notes') {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Summarize meeting notes.\n---\n\n# Steps\n\nRead references/outline.md.\n`
  )
  fs.writeFileSync(path.join(dir, 'references', 'outline.md'), '# Outline\n\nKeep the summary short.\n')
  return dir
}

function validInput(root) {
  return {
    manifest: {
      name: 'meeting-notes-export',
      version: '1.2.0',
      description: 'Portable meeting notes plugin'
    },
    skills: [{ dir: makeSkill(root) }],
    mcpServers: {
      notes: {
        type: 'stdio',
        command: 'node',
        args: ['server.mjs'],
        env: { NOTES_MODE: 'readonly' },
        cwd: './data'
      },
      remote: {
        type: 'streamable-http',
        url: 'https://example.com/mcp',
        headers: { 'X-Client': 'zhiliao' }
      }
    }
  }
}

test('exports an Agent Plugins 1.1.0 package that the local reader accepts', (t) => {
  const root = tempDir(t)
  const target = path.join(root, 'meeting-notes-plugin')
  const result = writeAgentPluginExport(target, validInput(root))
  assert.equal(result.ok, true, result.error)
  assert.equal(result.root, target)
  assert.deepEqual(result.skills, ['meeting-notes'])
  assert.deepEqual(result.mcpServers.sort(), ['notes', 'remote'])

  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'))
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json')
  assert.equal(manifest.name, 'meeting-notes-export')
  assert.equal(manifest.version, '1.2.0')

  const mcp = JSON.parse(fs.readFileSync(path.join(target, 'mcp.json'), 'utf8'))
  assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json')
  assert.deepEqual(mcp.mcpServers.notes, {
    type: 'stdio',
    command: 'node',
    args: ['server.mjs'],
    env: { NOTES_MODE: 'readonly' },
    cwd: './data'
  })
  assert.equal(mcp.mcpServers.remote.type, 'streamable-http')
  assert.equal(fs.existsSync(path.join(target, 'skills/meeting-notes/references/outline.md')), true)
  assert.equal(fs.existsSync(path.join(target, 'hooks.json')), false)
  assert.equal(fs.existsSync(path.join(target, 'context.json')), false)

  const read = readAgentPlugin(target)
  assert.equal(read.accepted, true, read.issues.map((item) => item.message).join('; '))
  assert.equal(read.skills.length, 1)
  assert.equal(read.skills[0].validation.ok, true)
  assert.equal(read.mcpServers.length, 2)
  assert.equal(read.hooks.present, false)
})

test('preview skips invalid skills and MCP servers without dropping the remaining package', (t) => {
  const root = tempDir(t)
  const badSkill = path.join(root, 'bad-skill')
  fs.mkdirSync(badSkill)
  fs.writeFileSync(path.join(badSkill, 'SKILL.md'), '# no frontmatter')
  const input = validInput(root)
  input.skills.push({ dir: badSkill })
  input.mcpServers.bad = { type: 'stdio', command: '../outside', args: [] }
  input.mcpServers.removed = { type: 'stdio', command: 'node', enabled: false }

  const preview = previewAgentPluginExport(input)
  assert.equal(preview.ok, true, preview.error)
  assert.deepEqual(preview.skills, ['meeting-notes'])
  assert.deepEqual(preview.mcpServers.sort(), ['notes', 'remote'])
  assert.ok(preview.skipped.some((item) => item.includes('bad-skill')))
  assert.ok(preview.skipped.some((item) => item.includes('bad')))
  assert.ok(preview.skipped.some((item) => item.includes('removed')))
})

test('never overwrites a non-empty directory unless explicitly allowed', (t) => {
  const root = tempDir(t)
  const target = path.join(root, 'exported')
  assert.equal(writeAgentPluginExport(target, validInput(root)).ok, true)
  const again = writeAgentPluginExport(target, validInput(root))
  assert.equal(again.ok, false)
  assert.match(again.error ?? '', /不覆盖/)
  assert.equal(writeAgentPluginExport(target, validInput(root), { overwrite: true }).ok, true)
})

test('rejects invalid manifests and empty selections', (t) => {
  const root = tempDir(t)
  const input = validInput(root)
  input.manifest.name = 'Bad Name'
  const invalid = previewAgentPluginExport(input)
  assert.equal(invalid.ok, false)
  assert.match(invalid.error ?? '', /插件名|plugin/)

  const empty = previewAgentPluginExport({
    manifest: { name: 'empty-export' },
    skills: [],
    mcpServers: {}
  })
  assert.equal(empty.ok, false)
  assert.match(empty.error ?? '', /没有可导出的内容/)
})

test('reports suspected secrets in preview and requires explicit confirmation to write', (t) => {
  const root = tempDir(t)
  const dir = makeSkill(root, 'secret-skill')
  fs.writeFileSync(
    path.join(dir, 'references', 'notes.md'),
    'API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456\n'
  )
  const input = {
    manifest: { name: 'secret-export' },
    skills: [{ dir }]
  }
  const preview = previewAgentPluginExport(input)
  assert.equal(preview.ok, true)
  assert.ok(preview.sensitive.length > 0)
  const target = path.join(root, 'target')
  const blocked = writeAgentPluginExport(target, input)
  assert.equal(blocked.ok, false)
  assert.match(blocked.error ?? '', /敏感信息/)
  assert.equal(fs.existsSync(target), false)
  assert.equal(writeAgentPluginExport(target, input, { allowSensitive: true }).ok, true)
})

test('rejects symlinks inside a skill directory', (t) => {
  const root = tempDir(t)
  const dir = makeSkill(root, 'symlink-skill')
  fs.symlinkSync('/etc/hosts', path.join(dir, 'references', 'link.md'))
  const preview = previewAgentPluginExport({
    manifest: { name: 'symlink-export' },
    skills: [{ dir }]
  })
  assert.equal(preview.ok, false)
  assert.match(preview.error ?? '', /没有可导出的内容|符号链接/)
})
