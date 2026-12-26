/**
 * 知了自有扩展命名空间（反向域名），与 macOS bundle id 一致。
 *
 * 见 docs/adr/0001-interoperable-context-boundaries.md 的 D2：
 * - Agent Plugins 的扩展数据放在 extensions["com.eccstartup.zhiliao"]
 * - Agent Skills 的宿主私有提示放在 metadata["com.eccstartup.zhiliao.<字段>"]
 * - 扩展目录 / 文件放在顶层 com.eccstartup.zhiliao/
 */
export const ZHILIAO_EXTENSION_NAMESPACE = 'com.eccstartup.zhiliao'

/** 某个宿主字段在 Agent Skills metadata 里的键名。 */
export function zhiliaoMetadataKey(field: string): string {
  return `${ZHILIAO_EXTENSION_NAMESPACE}.${field}`
}

/** 某个宿主字段在 Agent Plugins extensions 对象里的键名。 */
export function zhiliaoExtensionKey(field: string): string {
  return `${ZHILIAO_EXTENSION_NAMESPACE}.${field}`
}

/**
 * 从 Agent Skills 的 metadata（兼容旧的非标准顶层字段扩展区中读取宿主提示）。
 * 优先命名空间键；没有时回退到旧式同名字段以兼容历史 Skill。
 */
export function readZhiliaoField(
  metadata: Record<string, string> | undefined,
  extensions: Record<string, unknown> | undefined,
  field: string
): unknown {
  const namespaced = metadata?.[zhiliaoMetadataKey(field)]
  if (namespaced !== undefined) return namespaced
  return extensions?.[field]
}
