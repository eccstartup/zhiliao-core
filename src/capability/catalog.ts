/**
 * Capability Catalog：所有能力来源的只读聚合视图。
 *
 * 它只做三件事：收集 Provider 给出的 Descriptor、按 id 去重、提供查询。
 * 不执行工具、不连接 MCP、不修改配置。新增能力种类时只需要加一个 Provider，
 * 不需要改 Runtime；Resolver 从这份目录里按身份和授权做选择。
 */

import type {
  CapabilityDescriptor,
  CapabilityKind
} from './types.js'

/** 一个来源适配器：把现有 Manager / 配置 / 目录翻译成标准 Descriptor。 */
export interface CapabilityProvider {
  readonly id: string
  list(): CapabilityDescriptor[]
}

export interface CapabilityCatalogIssue {
  providerId: string
  message: string
}

export interface CapabilityCatalogFilter {
  kind?: CapabilityKind
  packageId?: string
  enabled?: boolean
}

/**
 * 只读目录。构造后 descriptors 不再变化；list() 返回浅拷贝后的数组。
 */
export class CapabilityCatalog {
  private readonly descriptors: CapabilityDescriptor[]
  private readonly byId = new Map<string, CapabilityDescriptor>()
  readonly issues: CapabilityCatalogIssue[]

  constructor(descriptors: CapabilityDescriptor[], issues: CapabilityCatalogIssue[] = []) {
    this.descriptors = descriptors
    for (const d of descriptors) if (!this.byId.has(d.id)) this.byId.set(d.id, d)
    this.issues = issues
  }

  list(filter: CapabilityCatalogFilter = {}): CapabilityDescriptor[] {
    return this.descriptors.filter(
      (d) =>
        (filter.kind === undefined || d.kind === filter.kind) &&
        (filter.packageId === undefined || d.packageId === filter.packageId) &&
        (filter.enabled === undefined || d.enabled === filter.enabled)
    )
  }

  get(id: string): CapabilityDescriptor | undefined {
    return this.byId.get(id)
  }

  has(id: string): boolean {
    return this.byId.has(id)
  }

  /** 找到提供某个名字的 Capability（工具名 / Skill 名 / 资源 URI）。 */
  findProvided(kind: CapabilityKind, name: string): CapabilityDescriptor | undefined {
    return this.descriptors.find((d) => d.kind === kind && d.provides.includes(name))
  }

  ofPackage(packageId: string): CapabilityDescriptor[] {
    return this.list({ packageId })
  }

  healthCounts(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const d of this.descriptors) out[d.health] = (out[d.health] ?? 0) + 1
    return out
  }
}

/**
 * 收集所有 Provider。单个 Provider 抛错只记录 issue，不影响其它能力。
 * 重复 id 保留第一个（Provider 顺序 = 可靠性顺序）。
 */
export function collectCapabilityCatalog(providers: CapabilityProvider[]): CapabilityCatalog {
  const descriptors: CapabilityDescriptor[] = []
  const seen = new Set<string>()
  const issues: CapabilityCatalogIssue[] = []
  for (const provider of providers) {
    try {
      for (const descriptor of provider.list()) {
        if (!descriptor.id || seen.has(descriptor.id)) continue
        seen.add(descriptor.id)
        descriptors.push(descriptor)
      }
    } catch (err) {
      issues.push({
        providerId: provider.id,
        message: err instanceof Error ? err.message : String(err)
      })
    }
  }
  descriptors.sort((a, b) => {
    const kind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    return kind !== 0 ? kind : a.id.localeCompare(b.id)
  })
  return new CapabilityCatalog(descriptors, issues)
}

const KIND_ORDER: Record<CapabilityKind, number> = {
  tool: 0,
  skill: 1,
  context: 2,
  trigger: 3,
  session: 4,
  surface: 5
}

/** 测试 Provider 的便捷构造；同一个函数就能把测试能力放进目录。 */
export function staticCapabilityProvider(
  id: string,
  list: () => CapabilityDescriptor[]
): CapabilityProvider {
  return { id, list }
}
