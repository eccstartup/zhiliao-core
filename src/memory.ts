import crypto from 'node:crypto'
import type { MemoryKind, MemoryRecord, MemoryScope, MemorySearchOpts } from './types.js'

export interface MemoryStore {
  read(name: string): MemoryRecord[]
  write(name: string, rows: MemoryRecord[]): void
}

const FILES: Record<MemoryKind, string> = {
  profile: 'memory/semantic.jsonl',
  episodic: 'memory/episodes.jsonl'
}

export function tokenize(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  try {
    const seg = new Intl.Segmenter('zh', { granularity: 'word' })
    for (const part of seg.segment(lower)) {
      if (part.isWordLike && part.segment.length >= 1) out.push(part.segment)
    }
  } catch {
    for (const m of lower.matchAll(/[\u4e00-\u9fff]|[a-z0-9]+/g)) out.push(m[0])
  }
  for (const m of lower.matchAll(/[a-z][a-z0-9_.-]{1,}|\d+/g)) out.push(m[0])
  return out
}

interface Doc {
  id: string
  tokens: string[]
  tf: Map<string, number>
}

export class Bm25Index {
  private docs: Doc[] = []
  private df = new Map<string, number>()
  private avgdl = 1

  build(records: Array<{ id: string; text: string }>): void {
    this.docs = records.map((r) => {
      const tokens = tokenize(r.text)
      const tf = new Map<string, number>()
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
      return { id: r.id, tokens, tf }
    })
    this.df.clear()
    let total = 0
    for (const d of this.docs) {
      total += d.tokens.length
      for (const t of d.tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1)
    }
    this.avgdl = this.docs.length ? total / this.docs.length : 1
  }

  search(query: string, k = 10): Map<string, number> {
    const q = tokenize(query)
    const scores = new Map<string, number>()
    const N = this.docs.length
    const k1 = 1.5
    const b = 0.75
    for (const d of this.docs) {
      let s = 0
      for (const t of q) {
        const f = d.tf.get(t) ?? 0
        if (!f) continue
        const df = this.df.get(t) ?? 0
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.tokens.length) / this.avgdl)))
      }
      if (s > 0) scores.set(d.id, s)
    }
    return new Map([...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, k))
  }
}

const SENSITIVE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: '私钥', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'API Key', pattern: /\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/ },
  { name: 'Bearer Token', pattern: /\bBearer\s+[A-Za-z0-9._-]{12,}/i },
  { name: '密码', pattern: /(密码|password|passwd|pwd)\s*(是|为|[:：=])\s*\S{3,}/i },
  { name: '验证码', pattern: /(验证码|verification code|otp)\s*[:：=]?\s*\d{4,8}/i },
  { name: '银行卡', pattern: /\b(?:\d[ -]?){15,19}\b/ },
  { name: '身份证', pattern: /\b\d{17}[\dXx]\b/ }
]

export function sensitiveHit(text: string): string | null {
  for (const p of SENSITIVE_PATTERNS) if (p.pattern.test(text)) return p.name
  return null
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

export class MemoryManager {
  constructor(private store: MemoryStore, private defaultAgentId = 'main') {}

  private records = new Map<string, MemoryRecord>()
  private indexes: Record<MemoryKind, Bm25Index> = {
    profile: new Bm25Index(),
    episodic: new Bm25Index()
  }
  private loaded = false

  private load(): void {
    if (this.loaded) return
    this.records.clear()
    for (const kind of Object.keys(FILES) as MemoryKind[]) {
      for (const r of this.store.read(FILES[kind])) {
        if (r?.id) {
          this.records.set(r.id, {
            ...r,
            kind,
            tags: Array.isArray(r.tags) ? r.tags : [],
            importance: Number.isFinite(r.importance) ? r.importance : 0.5,
            confidence: Number.isFinite(r.confidence) ? r.confidence : 0.8,
            useCount: Number.isFinite(r.useCount) ? r.useCount : 0
          })
        }
      }
    }
    this.rebuild()
    this.loaded = true
  }

  private rebuild(): void {
    for (const kind of Object.keys(FILES) as MemoryKind[]) {
      const rows = [...this.records.values()]
        .filter((r) => r.kind === kind)
        .map((r) => ({ id: r.id, text: `${r.content} ${r.tags.join(' ')}` }))
      this.indexes[kind].build(rows)
    }
  }

  private persist(kind: MemoryKind): void {
    try {
      this.store.write(FILES[kind], [...this.records.values()].filter((r) => r.kind === kind))
    } catch (error) {
      this.loaded = false
      throw error
    }
  }

  list(): MemoryRecord[] {
    this.load()
    return [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): MemoryRecord | null {
    this.load()
    return this.records.get(id) ?? null
  }

  search(query: string, opts: MemorySearchOpts = {}): MemoryRecord[] {
    this.load()
    const requested = opts.kinds?.filter(
      (k): k is MemoryKind => k === 'profile' || k === 'episodic'
    )
    const kinds = requested?.length ? requested : (['profile', 'episodic'] as MemoryKind[])
    const topK = Math.min(50, Math.max(1, Math.floor(opts.topK ?? 8) || 8))
    const now = Date.now()
    const candidates: Array<{ r: MemoryRecord; score: number }> = []
    for (const kind of kinds) {
      const index = this.indexes[kind]
      const hits = index.search(query, topK * 4)
      const all = [...this.records.values()].filter((r) => r.kind === kind)
      const max = Math.max(1e-9, ...[...hits.values()])
      for (const r of all) {
        if (!opts.includeExpired && r.expiresAt && r.expiresAt < now) continue
        if ((opts.minConfidence ?? 0.4) > r.confidence) continue
        if (opts.agentId) {
          const owner = r.agentId || this.defaultAgentId
          if (owner !== opts.agentId) continue
        }
        if (opts.scope) {
          const scopeOk =
            r.scope === 'global' ||
            (r.scope === opts.scope.scope &&
              (!r.scopeKey || !opts.scope.scopeKey || r.scopeKey === opts.scope.scopeKey))
          if (!scopeOk) continue
        }
        const bm25 = (hits.get(r.id) ?? 0) / max
        const qTokens = new Set(tokenize(query))
        const recTokens = new Set(tokenize(`${r.content} ${r.tags.join(' ')}`))
        const tagScore = jaccard(qTokens, recTokens)
        const ageDays = Math.max(0, (now - r.updatedAt) / 86_400_000)
        const recency = 1 / (1 + ageDays / 30)
        const score =
          bm25 * 0.55 + tagScore * 0.15 + r.importance * 0.1 + recency * 0.1 + (r.pinned ? 0.1 : 0)
        if (score > 0.05 || r.pinned) candidates.push({ r, score })
      }
    }
    candidates.sort((a, b) => b.score - a.score)
    const out = candidates.slice(0, topK).map((c) => c.r)
    if (opts.touch) {
      for (const r of out) {
        r.useCount += 1
        r.lastUsedAt = now
      }
    }
    return out
  }

  write(input: {
    kind: MemoryKind
    content: string
    tags?: string[]
    scope?: MemoryScope
    scopeKey?: string
    agentId?: string
    importance?: number
    confidence?: number
    source?: MemoryRecord['source']
    sourceTaskId?: string
    expiresAt?: number
    pinned?: boolean
  }): { ok: boolean; record?: MemoryRecord; merged?: boolean; error?: string } {
    this.load()
    const content = (input.content ?? '').trim().slice(0, 1000)
    if (!content) return { ok: false, error: '记忆内容为空' }
    const hit = sensitiveHit(content)
    if (hit) return { ok: false, error: `这条包含敏感信息（${hit}），不能写入长期记忆` }
    const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 12)
    const kind = input.kind === 'episodic' ? 'episodic' : 'profile'

    const newSet = new Set(tokenize(`${content} ${tags.join(' ')}`))
    for (const r of this.records.values()) {
      if (
        r.kind !== kind ||
        (r.agentId || this.defaultAgentId) !== (input.agentId || this.defaultAgentId) ||
        r.scope !== (input.scope ?? 'global') ||
        (r.scopeKey ?? '') !== (input.scopeKey ?? '')
      ) {
        continue
      }
      const oldSet = new Set(tokenize(`${r.content} ${r.tags.join(' ')}`))
      if (jaccard(newSet, oldSet) >= 0.85) {
        r.content = content
        r.tags = [...new Set([...r.tags, ...tags])]
        r.importance = Math.max(r.importance, input.importance ?? 0.5)
        r.confidence = Math.max(r.confidence, input.confidence ?? 0.8)
        r.updatedAt = Date.now()
        r.useCount += 1
        this.persist(kind)
        this.rebuild()
        return { ok: true, record: r, merged: true }
      }
    }

    const now = Date.now()
    const record: MemoryRecord = {
      id: `m_${crypto.randomBytes(4).toString('hex')}`,
      agentId: input.agentId || this.defaultAgentId,
      kind,
      scope: input.scope ?? 'global',
      scopeKey: input.scopeKey,
      content,
      tags,
      importance: Math.min(1, Math.max(0, input.importance ?? 0.5)),
      confidence: Math.min(1, Math.max(0, input.confidence ?? 0.8)),
      source: input.source ?? 'agent',
      sourceTaskId: input.sourceTaskId,
      createdAt: now,
      updatedAt: now,
      useCount: 0,
      expiresAt: input.expiresAt,
      pinned: input.pinned
    }
    this.records.set(record.id, record)
    this.persist(kind)
    this.rebuild()
    return { ok: true, record }
  }

  delete(id: string): boolean {
    this.load()
    const r = this.records.get(id)
    if (!r) return false
    this.records.delete(id)
    this.persist(r.kind)
    this.rebuild()
    return true
  }

  forget(opts: { id?: string; query?: string; agentId?: string }): { removed: number } {
    this.load()
    // 给了 agentId 就只能删这个身份自己的记忆（主身份兼容旧的无归属记录）。
    const owns = (r: MemoryRecord): boolean =>
      !opts.agentId || (r.agentId || this.defaultAgentId) === opts.agentId
    if (opts.id) {
      const record = this.records.get(opts.id)
      return { removed: record && owns(record) && this.delete(record.id) ? 1 : 0 }
    }
    if (!opts.query) return { removed: 0 }
    const hits = this.search(opts.query, {
      topK: 20,
      minConfidence: 0,
      includeExpired: true,
      ...(opts.agentId ? { agentId: opts.agentId } : {})
    })
    let removed = 0
    for (const r of hits) if (owns(r) && this.delete(r.id)) removed++
    return { removed }
  }

  update(id: string, patch: Partial<MemoryRecord>): MemoryRecord | null {
    this.load()
    const r = this.records.get(id)
    if (!r) return null
    const next = { ...r, ...patch, id: r.id, kind: r.kind, updatedAt: Date.now() }
    this.records.set(id, next)
    this.persist(next.kind)
    this.rebuild()
    return next
  }

  clear(): void {
    this.load()
    for (const kind of Object.keys(FILES) as MemoryKind[]) {
      for (const r of [...this.records.values()]) if (r.kind === kind) this.records.delete(r.id)
      this.persist(kind)
    }
    this.rebuild()
  }

  /** 删除某个智能体身份的上下文记忆；主身份也允许清空（删除身份时不会走到这里） */
  deleteByAgent(agentId: string): number {
    this.load()
    if (!agentId) return 0
    let removed = 0
    for (const r of [...this.records.values()]) {
      if ((r.agentId || this.defaultAgentId) === agentId && this.delete(r.id)) removed++
    }
    return removed
  }

  formatForPrompt(records: MemoryRecord[]): string {
    return records
      .map((r) => {
        const d = new Date(r.updatedAt)
        const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        const src = r.source === 'user' ? '用户' : r.source === 'agent' ? 'agent 观察' : '导入'
        return `- [${r.id}] ${r.content.slice(0, 120)}（来源：${src}，${date}${
          r.pinned ? '，置顶' : ''
        }）`
      })
      .join('\n')
  }
}
