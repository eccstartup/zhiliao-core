import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { save } from './files.js'
import { MemoryManager, sensitiveHit } from './memory.js'
import { parseSkill, validateSkillName } from './skills.js'
import type { Skill, ToolSpec } from './types.js'
import { ToolRegistry } from './registry.js'

const sources = ['environment', 'list', 'read', 'recall', 'remember', 'adapt'] as const
type Source = typeof sources[number]
interface Recipe {
  name: string
  description: string
  source: Source
  file?: string
  contains?: string
  limit?: number
}

export interface Pack {
  tools: Recipe[]
  skills: string[]
}

/**
 * 加载结果可以继续当作旧 API 调用：loaded() = 全部 Skill 文本。
 * loaded(skillNames) = 只拼接指定名字的 Skill（任务计划 / 索引装配用）；
 * loaded.skills 给出当前（adapt 之后会变化的）解析结果。
 */
export interface LoadedPack {
  (skillNames?: string[]): string
  readonly skills: Skill[]
  readRecipe(name: string): Readonly<Recipe> | undefined
}

export function environment() {
  const directories = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir))
  const available = ['git', 'python3', 'node', 'npm', 'swift', 'go', 'cargo'].filter(name =>
    directories.some(dir => {
      const suffixes = process.platform === 'win32' ? ['.exe', '.cmd'] : ['']
      return suffixes.some(suffix => {
        try {
          const file = path.join(dir, name + suffix)
          fs.accessSync(file, fs.constants.X_OK)
          return fs.statSync(file).isFile()
        } catch {
          return false
        }
      })
    })
  )
  return {
    platform: os.platform(),
    arch: os.arch(),
    node: process.version,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    cpus: os.availableParallelism(),
    freeMemoryMB: Math.round(os.freemem() / 1024 ** 2),
    available
  }
}

export function initialPack(): Pack {
  const platform = os.platform()
  return {
    tools: [
      { name: 'inspect_' + platform, description: '查看当前系统与运行环境', source: 'environment' },
      { name: 'list_files', description: '列出工作区文件', source: 'list' },
      { name: 'read_file', description: '读取工作区中的文本文件', source: 'read' },
      { name: 'recall', description: '按关键词检索记忆', source: 'recall' },
      { name: 'remember', description: '记录长期事实或偏好（profile）和经历（episodic）', source: 'remember' },
      { name: 'adapt', description: '增改或删除工具和技能。tool 用 source 选数据源，可固定 file、按 contains 筛行、用 limit 限行。skill 用 content 提供完整 SKILL.md，含 name 和 description。', source: 'adapt' }
    ],
    skills: [
      ['---', 'name: explore-' + platform, 'description: 适应当前系统', '---',
        '先用 inspect_' + platform + ' 确认环境，按需查看工作区。重复操作可以用 adapt 保存为工具，验证后将经验写成技能。'].join('\n')
    ]
  }
}

export function validatePack(pack: Pack) {
  const names = new Set<string>()
  for (const tool of pack.tools) {
    if (typeof tool.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(tool.name)
      || names.has(tool.name) || !sources.includes(tool.source)
      || typeof tool.description !== 'string' || !tool.description.trim()
      || (tool.file !== undefined && typeof tool.file !== 'string')
      || (tool.contains !== undefined && typeof tool.contains !== 'string')
      || (tool.limit !== undefined && (!Number.isInteger(tool.limit) || tool.limit < 1))) {
      throw new Error('工具定义无效或重名')
    }
    names.add(tool.name)
  }
  names.clear()
  for (const raw of pack.skills) {
    const skill = parseSkill(raw, false)
    if (!skill?.body || names.has(skill.name)) throw new Error('技能无效或重名')
    names.add(skill.name)
  }
  if (JSON.stringify(pack).length > 64000) throw new Error('能力包超过 64000 字符')
}

const string = { type: 'string' }
function schema(recipe: Recipe) {
  const object = (properties: Record<string, unknown>, required: string[]) =>
    ({ type: 'object', properties, required, additionalProperties: false })
  switch (recipe.source) {
    case 'adapt':
      return object({
        action: { ...string, enum: ['put', 'delete'] },
        kind: { ...string, enum: ['skill', 'tool'] },
        name: string,
        content: { ...string, description: '仅 skill 使用，完整 SKILL.md 文本。tool 不传此字段。' },
        description: { ...string, description: '创建或更新 tool 必填，简述工具用途。' },
        source: { ...string, enum: sources, description: '创建或更新 tool 必填，读取文件时选 read。' },
        file: { ...string, description: '固定读取的工作区文件名，与 source 同级。' },
        contains: string, limit: { type: 'integer', minimum: 1, description: '可选，限制返回行数。无需限制时省略，不能传 0。' }
      }, ['action', 'kind', 'name'])
    case 'read': if (!recipe.file) return object({ file: string }, ['file'])
      break
    case 'remember':
      return object({ content: string, kind: { ...string, enum: ['profile', 'episodic'] } }, ['content'])
    case 'recall': return object({ query: string }, ['query'])
  }
  return object({}, [])
}

function change(pack: Pack, args: Record<string, unknown>) {
  const next = structuredClone(pack)
  const name = String(args.name)
  const put = args.action === 'put'
  if (args.kind === 'tool') {
    next.tools = next.tools.filter(tool => tool.name !== name)
    if (put) {
      const { source, file, contains, limit } = args
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
        throw new Error('limit 必须是正整数。请移除 limit 后重新提交完整配方，或指定大于零的行数。')
      }
      // 固定文件的只读配方可从参数生成展示文案，不猜测数据源、路径或权限。
      const description = args.description ?? (source === 'read' && typeof file === 'string' &&
        /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(file)
        ? `读取工作区文件 ${file}${contains ? '（按固定条件筛行）' : ''}` : undefined)
      if (!source || !description) {
        const missing = [!source && 'source', !description && 'description'].filter(Boolean)
        throw new Error(`工具定义缺少 ${missing.join('、')}。请把 source、description 和 name 一起作为顶层参数提交。`)
      }
      next.tools.push({ name, description, source, file, contains, limit } as Recipe)
    }
  } else {
    next.skills = next.skills.filter(raw => parseSkill(raw, false)?.name !== name)
    if (put) {
      const raw = String(args.content)
      if (!validateSkillName(name) || parseSkill(raw, false)?.name !== name) throw new Error('技能名称不一致')
      next.skills.push(raw)
    }
  }
  validatePack(next)
  if (sensitiveHit(JSON.stringify(args))) throw new Error('能力定义中包含敏感信息')
  return next
}

function readText(workspace: string, name: string) {
  if (!name || name.startsWith('.') || /[\\/:\0]/.test(name)) throw new Error('只允许工作区顶层普通文件')
  const file = path.join(workspace, name)
  if (!fs.lstatSync(file).isFile()) throw new Error('只允许普通文件')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const bytes = Buffer.alloc(65536)
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes))
    if (sensitiveHit(text)) throw new Error('文件中含敏感内容')
    return text
  } finally {
    fs.closeSync(fd)
  }
}

export function loadPack(
  root: string,
  workspace: string,
  memory: MemoryManager,
  registry: ToolRegistry,
  agentId = 'main'
): LoadedPack {
  const file = path.join(root, 'pack.json')
  let pack: Pack = JSON.parse(fs.readFileSync(file, 'utf8'))
  validatePack(pack)

  const owned = new Map<string, ToolSpec>()
  function install(only?: string) {
    for (const recipe of pack.tools) {
      if (only !== undefined && recipe.name !== only) continue
      if (registry.has(recipe.name)) continue
      const { source, description, name, contains, limit } = recipe
      registry.register({
        name, description, source: 'custom', inputSchema: schema(recipe),
        risk: source === 'adapt' || source === 'remember' ? 'write' : 'safe'
      }, async (args, ctx) => {
        let text: string
        switch (source) {
          case 'adapt': {
            const target = String(args.name)
            if (args.kind === 'tool' && registry.has(target) && registry.getSpec(target) !== owned.get(target)) {
              return { ok: false, content: '', error: '宿主工具由宿主管理' }
            }
            // change 只验证副本，失败时尚未写入。提交阶段异常仍按结果未知处理。
            let next: Pack
            try {
              next = change(pack, args)
            } catch (error) {
              return { ok: false, content: '', error: error instanceof Error ? error.message : '能力定义无效' }
            }
            save(file, JSON.stringify(next, null, 2))
            if (args.kind === 'tool') {
              registry.unregister(target)
              owned.delete(target)
            }
            pack = next
            if (args.kind === 'tool' && args.action === 'put') install(target)
            const reminder = args.kind === 'tool' && args.action === 'put' && args.source === 'read'
              ? `。当前只保存了定义，尚未验证。若任务要求验证且已获授权，下一步请实际调用 ${target}，以工具返回的数据为准。`
              : ''
            return { ok: true, content: '已更新 ' + args.name + reminder }
          }
          case 'remember': {
            const result = memory.write({
              kind: args.kind === 'profile' ? 'profile' : 'episodic',
              agentId, content: String(args.content), sourceTaskId: ctx.taskId
            })
            return { ok: result.ok, content: result.record?.id ?? '', error: result.error }
          }
          case 'recall': text = memory.formatForPrompt(memory.search(String(args.query), { agentId })); break
          case 'environment': text = JSON.stringify(environment(), null, 2); break
          case 'list': text = fs.readdirSync(workspace, { withFileTypes: true })
            .filter(item => item.isFile() && !item.name.startsWith('.')).map(item => item.name).join('\n')
            break
          case 'read': text = readText(workspace, recipe.file || String(args.file)); break
        }
        const lines = text.split('\n').filter(line => !contains || line.includes(contains))
        return { ok: true, content: lines.slice(0, limit).join('\n') }
      })
      owned.set(name, registry.getSpec(name)!)
    }
  }
  install()
  const parsedSkills = (): Skill[] =>
    pack.skills
      .map((raw) => parseSkill(raw, false))
      .filter((skill): skill is Skill => Boolean(skill))
  const loaded = ((skillNames?: string[]) => {
    if (!skillNames) return pack.skills.join('\n\n')
    const allowed = new Set(skillNames)
    return pack.skills
      .filter((raw) => {
        const skill = parseSkill(raw, false)
        return Boolean(skill && allowed.has(skill.name))
      })
      .join('\n\n')
  }) as LoadedPack
  Object.defineProperty(loaded, 'skills', { get: parsedSkills, enumerable: true })
  loaded.readRecipe = name => {
    const recipe = pack.tools.find(t => t.name === name && t.source === 'read' && t.file)
    return recipe && owned.has(name) && registry.getSpec(name) === owned.get(name) ? { ...recipe } : undefined
  }
  return loaded
}
