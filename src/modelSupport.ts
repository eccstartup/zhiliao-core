import type { Usage } from './types.js'
import type { ModelPricing } from './types.js'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'ApiError'
  }
}

/** 高峰时段：UTC 周一至周五 01:00-04:00、06:00-10:00（中国法定节假日不计） */
export function isPeak(d = new Date()): boolean {
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  const h = d.getUTCHours()
  return (h >= 1 && h < 4) || (h >= 6 && h < 10)
}

export function prices(peak: boolean): { hit: number; miss: number; out: number } {
  return peak
    ? { hit: 0.006, miss: 0.3, out: 1.2 }
    : { hit: 0.003, miss: 0.15, out: 0.6 }
}

export function computeUsage(
  raw: Record<string, number> | undefined,
  pricing?: ModelPricing
): Usage | undefined {
  if (!raw) return undefined
  const peak = isPeak()
  const p = pricing
    ? {
        hit: peak ? (pricing.peakCacheHitPerMillion ?? pricing.cacheHitPerMillion) : pricing.cacheHitPerMillion,
        miss: peak ? (pricing.peakCacheMissPerMillion ?? pricing.cacheMissPerMillion) : pricing.cacheMissPerMillion,
        out: peak ? (pricing.peakOutputPerMillion ?? pricing.outputPerMillion) : pricing.outputPerMillion
      }
    : prices(peak)
  const promptTokens = Number(raw['prompt_tokens'] ?? 0)
  const completionTokens = Number(raw['completion_tokens'] ?? 0)
  const hit = Number(raw['prompt_cache_hit_tokens'] ?? 0)
  const miss = Number(raw['prompt_cache_miss_tokens'] ?? Math.max(0, promptTokens - hit))
  const costUsd = (hit * p.hit + miss * p.miss + completionTokens * p.out) / 1_000_000
  return {
    promptTokens,
    completionTokens,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
    costUsd,
    peak
  }
}
