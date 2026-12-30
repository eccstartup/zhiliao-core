/**
 * 最小运行时的扩展权限边界配置（一次配置，之后由宿主遵守）。
 *
 * 默认只预授权宿主工作区读写与扩展自己的数据目录；网络、命令、界面、
 * 用户目录与凭据不在默认范围内，需要宿主 / 用户明确写入配置或逐次批准。
 */

import fs from 'node:fs'
import path from 'node:path'
import type { HandPermissionScope } from '../extensions/types.js'
import {
  defaultExtensionPolicy,
  type ExtensionPermissionPolicy
} from './extension-runtime.js'
import type { ExtensionNetworkPolicy } from './sandbox.js'

export const EXTENSION_POLICY_FILENAME = 'extension-policy.json'

export interface ExtensionPolicyFile extends ExtensionPermissionPolicy {
  formatVersion: 1
  /** 默认最小运行时是否自动处理连续自我里的第 4 层扩展获取目标。 */
  autoGrow?: boolean
}

export function extensionPolicyPath(home: string): string {
  return path.join(path.resolve(home), EXTENSION_POLICY_FILENAME)
}

function validateScopes(value: unknown): HandPermissionScope[] {
  if (!Array.isArray(value)) throw new Error('extension-policy.json 的 scopes 必须是数组')
  const scopes: HandPermissionScope[] = []
  for (const [i, item] of value.entries()) {
    if (!item || typeof item !== 'object') throw new Error(`scopes[${i}] 必须是对象`)
    const s = item as Partial<HandPermissionScope>
    if (!['filesystem', 'command', 'network', 'ui', 'resource', 'credential'].includes(String(s.kind))) {
      throw new Error(`scopes[${i}].kind 无效`)
    }
    if (typeof s.scope !== 'string' || !s.scope.trim()) throw new Error(`scopes[${i}].scope 不能为空`)
    if (!['read', 'write', 'execute', 'connect', 'use'].includes(String(s.access))) {
      throw new Error(`scopes[${i}].access 无效`)
    }
    if ('value' in (s as unknown as Record<string, unknown>)) {
      throw new Error(`scopes[${i}] 不能携带凭据值；凭据值请放在 credentialValues`)
    }
    scopes.push({
      kind: s.kind!,
      scope: s.scope,
      access: s.access!,
      required: s.required === true,
      ...(s.description ? { description: s.description } : {})
    })
  }
  return scopes
}

function validateCommandAllowlist(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('extension-policy.json 的 commandAllowlist 必须是数组')
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    )
  ]
}

function validateNetworkPolicy(value: unknown): ExtensionNetworkPolicy | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('extension-policy.json 的 networkPolicy 必须是对象')
  }
  const raw = value as Record<string, unknown>
  const policy: ExtensionNetworkPolicy = {}
  if (raw['domains'] !== undefined) {
    if (!Array.isArray(raw['domains'])) {
      throw new Error('networkPolicy.domains 必须是数组')
    }
    policy.domains = [
      ...new Set(
        raw['domains']
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean)
      )
    ]
  }
  if (raw['proxy'] !== undefined) {
    if (typeof raw['proxy'] !== 'string' || !raw['proxy'].trim()) {
      throw new Error('networkPolicy.proxy 必须是代理 URL')
    }
    const proxy = raw['proxy'].trim()
    let parsed: URL
    try {
      parsed = new URL(proxy)
    } catch {
      throw new Error('networkPolicy.proxy 不是有效的 URL')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('networkPolicy.proxy 只支持 http / https 代理')
    }
    policy.proxy = proxy
  }
  if (policy.domains === undefined && policy.proxy === undefined) {
    throw new Error('networkPolicy 至少需要 domains 或 proxy')
  }
  return policy
}

/** 读取配置；文件不存在时写一份默认边界并返回。配置损坏时抛错，不悄悄扩大授权。 */
export function readExtensionPolicy(home: string, workspaceRoot?: string): ExtensionPolicyFile {
  const file = extensionPolicyPath(home)
  if (!fs.existsSync(file)) {
    const defaults: ExtensionPolicyFile = {
      formatVersion: 1,
      ...defaultExtensionPolicy(workspaceRoot),
      scopes: defaultExtensionPolicy(workspaceRoot).scopes,
      autoGrow: true
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify(defaults, null, 2), { mode: 0o600 })
    return defaults
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ExtensionPolicyFile>
  if (!raw || typeof raw !== 'object') throw new Error('extension-policy.json 必须是对象')
  if (raw.formatVersion !== 1) {
    throw new Error(
      `extension-policy.json 格式版本 ${String(raw.formatVersion)} 不受支持；保留原文件不覆盖`
    )
  }
  return {
    formatVersion: 1,
    enabled: raw.enabled !== false,
    autoActivate: raw.autoActivate !== false,
    autoGrow: raw.autoGrow !== false,
    scopes: validateScopes(raw.scopes),
    ...(raw.credentialValues && typeof raw.credentialValues === 'object'
      ? { credentialValues: { ...raw.credentialValues } }
      : {}),
    ...(raw.env && typeof raw.env === 'object' ? { env: { ...raw.env } } : {}),
    ...(raw.commandAllowlist !== undefined
      ? { commandAllowlist: validateCommandAllowlist(raw.commandAllowlist) }
      : {}),
    ...(raw.networkPolicy !== undefined
      ? { networkPolicy: validateNetworkPolicy(raw.networkPolicy) }
      : {}),
    allowUnenforcedPermissions: raw.allowUnenforcedPermissions === true
  }
}

/** 只把配置里的运行时字段交给 ExtensionRuntime。 */
export function runtimePolicy(policy: ExtensionPolicyFile): ExtensionPermissionPolicy {
  return {
    enabled: policy.enabled !== false,
    autoActivate: policy.autoActivate !== false,
    scopes: policy.scopes,
    ...(policy.credentialValues ? { credentialValues: policy.credentialValues } : {}),
    ...(policy.env ? { env: policy.env } : {}),
    ...(policy.commandAllowlist !== undefined
      ? { commandAllowlist: [...policy.commandAllowlist] }
      : {}),
    ...(policy.networkPolicy ? { networkPolicy: { ...policy.networkPolicy } } : {}),
    allowUnenforcedPermissions: policy.allowUnenforcedPermissions === true
  }
}
