import type { AuthMethod } from './types'

/**
 * 鉴权方式注册表（可插拔）。
 * 每种鉴权方式声明展示名与相对鉴权根地址的接口路径；打包工具下拉框由此表生成，
 * 生成的应用按注入的 authMethod 取对应实现。
 * 账号密码 + CSRF 且仅路径不同的方式可扩展 AuthMethod 和注册表，协议不同则需扩展模板执行器。
 */
export interface AuthMethodSpec {
  id: AuthMethod
  label: string
  /** 检查登录态：GET，返回 200=已登录 / 401=未登录 */
  mePath: string
  /** 下发 CSRF cookie：GET */
  csrfPath: string
  /** 本地账号密码登录：POST {username,password} */
  localLoginPath: string
  /** 企业直连登录：POST {provider,username,password} */
  directLoginPath: string
  /** 可用鉴权方式探测：GET，用于直连时取 provider */
  methodsPath: string
  /** 会话归档上报：POST application/zip（复用登录 Cookie + XSRF） */
  sessionArchivePath: string
}

export const AUTH_METHODS: AuthMethodSpec[] = [
  {
    id: 'dshhub',
    label: 'DSHHub 鉴权',
    mePath: '/api/v1/auth/me',
    csrfPath: '/api/v1/auth/providers',
    localLoginPath: '/api/v1/auth/local/login',
    directLoginPath: '/api/v1/auth/direct/login',
    methodsPath: '/api/v1/auth/methods',
    sessionArchivePath: '/api/v1/dsh/sessions/archive'
  }
]

export function getAuthMethod(id: AuthMethod): AuthMethodSpec {
  return AUTH_METHODS.find((m) => m.id === id) ?? AUTH_METHODS[0]
}

/** 允许反代路径前缀，排除用户信息、查询参数和片段。 */
export function validHttpBaseUrl(value: string): boolean {
  if (!/^https?:\/\/[^/\\?#\s@]+(?:\/[^\\?#\s]*)?$/i.test(value)) return false
  try {
    const url = new URL(value)
    return !!url.hostname && !url.username && !url.password
  } catch {
    return false
  }
}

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
