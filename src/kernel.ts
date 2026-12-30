/**
 * 可替换内核的稳定入口约定。
 *
 * 宿主（桌面应用 / 最小运行时）只依赖这里的少量版本与自检事实：
 * 内核 bundle 由应用自带的源码和工具链编译而成，可以独立于桌面二进制切换版本。
 * 修改这里的 API 版本意味着宿主必须显式兼容，不能静默加载。
 */

import { EXTENSION_MANIFEST_VERSION, EXTENSION_RUNNER_PROTOCOL_VERSION } from './extensions/types.js'
import { EXTENSION_STATE_FORMAT_VERSION } from './runtime/extension-runtime.js'

/** 宿主与内核 bundle 之间的契约版本；不兼容的 bundle 不会被加载。 */
export const KERNEL_API_VERSION = 1

export const KERNEL_COMPATIBILITY = {
  extensionManifestVersions: [EXTENSION_MANIFEST_VERSION],
  extensionStateFormatVersions: [EXTENSION_STATE_FORMAT_VERSION],
  extensionRunnerProtocols: [EXTENSION_RUNNER_PROTOCOL_VERSION]
} as const

export interface KernelSelfCheckResult {
  ok: boolean
  apiVersion: number
  checks: Array<{ name: string; ok: boolean; detail?: string }>
}

/**
 * 启动时由稳定宿主调用的最小内核自检：确认 bundle 的基本模块真的可加载、
 * 关键函数存在、扩展协议常量没有被破坏。更完整的运行验收由宿主与测试完成。
 */
export function runKernelSelfCheck(): KernelSelfCheckResult {
  const checks: KernelSelfCheckResult['checks'] = []
  const check = (name: string, fn: () => boolean, detail?: string): void => {
    let ok = false
    let reason = detail
    try {
      ok = fn()
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err)
    }
    checks.push({ name, ok, ...(reason ? { detail: reason } : {}) })
  }
  check('api-version', () => Number.isInteger(KERNEL_API_VERSION) && KERNEL_API_VERSION > 0)
  check('extension-manifest-version', () => Number.isInteger(EXTENSION_MANIFEST_VERSION) && EXTENSION_MANIFEST_VERSION > 0)
  check('extension-runner-protocol', () => Number.isInteger(EXTENSION_RUNNER_PROTOCOL_VERSION) && EXTENSION_RUNNER_PROTOCOL_VERSION > 0)
  check('extension-state-version', () => Number.isInteger(EXTENSION_STATE_FORMAT_VERSION) && EXTENSION_STATE_FORMAT_VERSION > 0)
  return {
    ok: checks.every((item) => item.ok),
    apiVersion: KERNEL_API_VERSION,
    checks
  }
}
