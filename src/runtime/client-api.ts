/**
 * 独立运行时的本地客户端 API。
 *
 * 只绑定 127.0.0.1 的随机端口；每个请求都必须携带启动时生成、写入
 * 0600 权限文件的 bearer token。客户端只能读取状态 / 增量事件和请求
 * 正常停止服务，不提供任意任务执行、模型调用或扩展安装入口，
 * 因此断开 / 重连不会影响服务，也不能绕过原有权限、预算与单执行者约束。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { AddressInfo } from 'node:net'

export const CLIENT_API_FORMAT_VERSION = 1
const MAX_BODY_BYTES = 64 * 1024
const DEFAULT_EVENT_LIMIT = 100
const MAX_EVENT_LIMIT = 500

export interface ClientApiDescriptor {
  formatVersion: number
  host: string
  port: number
  url: string
  pid: number
  startedAt: number
  token: string
}

export interface StandaloneClientApiOptions {
  home: string
  /** 返回给 GET /v1/status 的 JSON 对象。 */
  status: () => unknown
  /** POST /v1/control action=stop。只允许 user / shutdown，仍走原有正常停止路径。 */
  stop: (reason: 'user' | 'shutdown') => void
  restart?: () => void
  /** 固定端口（测试 / 宿主）；默认 0 由系统分配。 */
  port?: number
  clock?: () => number
}

export interface StandaloneClientApiInfo {
  ok: boolean
  host?: string
  port?: number
  url?: string
  tokenFile?: string
  reason?: string
}

interface EventRecord {
  seq: number
  type?: string
  at?: number
  detail?: string
  data?: Record<string, unknown>
}

function atomicWrite(file: string, text: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', mode)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

function tokenMatches(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function readEvents(file: string): EventRecord[] {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: EventRecord[] = []
  let seq = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const raw = JSON.parse(line) as Record<string, unknown>
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      seq += 1
      out.push({
        seq,
        ...(typeof raw['type'] === 'string' ? { type: raw['type'] } : {}),
        ...(typeof raw['at'] === 'number' ? { at: raw['at'] } : {}),
        ...(typeof raw['detail'] === 'string' ? { detail: raw['detail'] } : {}),
        ...(raw['data'] && typeof raw['data'] === 'object' && !Array.isArray(raw['data'])
          ? { data: raw['data'] as Record<string, unknown> }
          : {})
      })
    } catch {
      /* 损坏的单行事件跳过，不阻断其它事件 */
    }
  }
  return out
}

export class StandaloneClientApi {
  readonly tokenFile: string
  private readonly token = crypto.randomBytes(32).toString('hex')
  private server: http.Server | undefined
  private port = 0

  constructor(private readonly options: StandaloneClientApiOptions) {
    this.tokenFile = path.join(path.resolve(options.home), 'runtime', 'client-api.json')
  }

  /** 启动本地 API；失败时明确返回原因，绝不回退到无认证监听。 */
  async start(): Promise<StandaloneClientApiInfo> {
    if (this.server) return { ok: false, reason: '客户端 API 已启动' }
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'internal_error' }))
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(this.options.port ?? 0, '127.0.0.1', () => resolve())
      })
    } catch (err) {
      return { ok: false, reason: `本地客户端 API 监听失败：${err instanceof Error ? err.message : String(err)}` }
    }
    const address = server.address() as AddressInfo | null
    if (!address || typeof address === 'string') {
      server.close()
      return { ok: false, reason: '本地客户端 API 没有取得 TCP 地址' }
    }
    this.server = server
    this.port = address.port
    const clock = this.options.clock ?? (() => Date.now())
    const descriptor: ClientApiDescriptor = {
      formatVersion: CLIENT_API_FORMAT_VERSION,
      host: '127.0.0.1',
      port: address.port,
      url: `http://127.0.0.1:${address.port}`,
      pid: process.pid,
      startedAt: clock(),
      token: this.token
    }
    try {
      atomicWrite(this.tokenFile, `${JSON.stringify(descriptor, null, 2)}\n`, 0o600)
    } catch (err) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      this.server = undefined
      return { ok: false, reason: `写入客户端 API 描述失败：${err instanceof Error ? err.message : String(err)}` }
    }
    return { ok: true, host: descriptor.host, port: address.port, url: descriptor.url, tokenFile: this.tokenFile }
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1000)
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
        server.closeAllConnections?.()
      })
    }
    // 只删除自己写出的描述，避免误删另一个服务实例的端点。
    try {
      const raw = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8')) as Partial<ClientApiDescriptor>
      if (raw.pid === process.pid && raw.token === this.token) fs.unlinkSync(this.tokenFile)
    } catch {
      /* ignore */
    }
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    })
    res.end(JSON.stringify(body))
  }

  private async readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buffer.length
      if (size > MAX_BODY_BYTES) return undefined
      chunks.push(buffer)
    }
    if (!chunks.length) return {}
    try {
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
      return raw as Record<string, unknown>
    } catch {
      return undefined
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers.authorization
    const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : undefined
    if (!tokenMatches(bearer, this.token)) {
      // 不在响应里区分 token 缺失 / 错误，也不写入 token。
      res.setHeader('www-authenticate', 'Bearer')
      this.json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      this.json(res, 200, { ok: true, status: this.options.status() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0')
      const limitRaw = Number(url.searchParams.get('limit') ?? String(DEFAULT_EVENT_LIMIT))
      const since = Number.isFinite(sinceRaw) ? Math.max(0, Math.floor(sinceRaw)) : 0
      const limit = Number.isFinite(limitRaw)
        ? Math.min(MAX_EVENT_LIMIT, Math.max(1, Math.floor(limitRaw)))
        : DEFAULT_EVENT_LIMIT
      const events = readEvents(path.join(path.resolve(this.options.home), 'runtime', 'events.jsonl'))
      const tail = events.filter((event) => event.seq > since)
      const page = tail.slice(0, limit)
      const latest = events.at(-1)?.seq ?? 0
      this.json(res, 200, {
        ok: true,
        events: page,
        next: page.at(-1)?.seq ?? since,
        latest,
        more: tail.length > page.length
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/control') {
      const body = await this.readBody(req)
      if (!body) {
        this.json(res, 400, { ok: false, error: 'invalid_body' })
        return
      }
      if (body['action'] === 'restart' && this.options.restart) {
        this.json(res, 200, { ok: true, accepted: 'restart' })
        setImmediate(this.options.restart)
        return
      }
      if (body['action'] !== 'stop') {
        // 不提供任意任务 / 模型 / 扩展入口，避免绕过权限、预算与单执行者约束。
        this.json(res, 400, { ok: false, error: 'unsupported_action' })
        return
      }
      const reason = body['reason'] === 'shutdown' ? 'shutdown' : 'user'
      this.json(res, 200, { ok: true, accepted: 'stop', reason })
      setImmediate(() => this.options.stop(reason))
      return
    }
    this.json(res, 404, { ok: false, error: 'not_found' })
  }
}

export function readClientApiDescriptor(home: string): ClientApiDescriptor | undefined {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(path.resolve(home), 'runtime', 'client-api.json'), 'utf8')
    ) as Partial<ClientApiDescriptor>
    if (
      raw.formatVersion !== CLIENT_API_FORMAT_VERSION ||
      raw.host !== '127.0.0.1' ||
      typeof raw.port !== 'number' ||
      typeof raw.token !== 'string' ||
      typeof raw.url !== 'string'
    ) {
      return undefined
    }
    return raw as ClientApiDescriptor
  } catch {
    return undefined
  }
}
