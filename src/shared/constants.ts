/** 取料源：默认 npmmirror，可按内网实际情况修改此处（代码配置层，非 UI 字段） */
export const DSH_REGISTRY = 'https://registry.npmmirror.com'
export const NODE_MIRROR = 'https://npmmirror.com/mirrors/node/'
export const DSH_PACKAGE = '@deepseek-ai/dsh'
// profile 用作用户数据目录和安装包文件名的一部分。
export function validProfile(value: string): boolean {
  return !!value && !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(value) && value !== 'node_modules'
}

export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** DSH 0.2.2+ 要求宿主 Node >= 24.9.0；低于此版本打进包会导致应用起不来 */
export const NODE_MIN_VERSION = '24.9.0'

/** dsh web 默认绑定地址与端口（来自 dsh-web-app 0.2.2-rc.5 的 cordis.patch.yml）；不作为 UI 字段 */
export const DSH_WEB_HOST = '127.0.0.1'
export const DSH_WEB_PORT = 3080

/** 比较形如 24.9.0 的版本号，不足三段按 0 补齐；a >= b 返回 true */
export function atLeastVersion(a: string, b: string): boolean {
  const parse = (v: string) => v.trim().split('.').map((s) => parseInt(s, 10) || 0)
  const av = parse(a)
  const bv = parse(b)
  for (let i = 0; i < bv.length; i++) {
    const x = av[i] ?? 0
    const y = bv[i]
    if (x > y) return true
    if (x < y) return false
  }
  return true
}
