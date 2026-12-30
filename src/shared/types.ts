import { DEFAULT_RELEASE } from './releases'

/** windows-exe = NSIS x64；fangde-deb = electron-builder linux + deb + x64 */
export type PackageType = 'windows-exe' | 'fangde-deb'

/** 鉴权方式：可插拔，新增同协议鉴权时在 constants.AUTH_METHODS 增加一项即可 */
export type AuthMethod = 'dshhub'

export interface PackConfig {
  productVersion: string
  dshVersion: string
  /** DSHHub 服务根地址（登录鉴权与会话归档上报共用），例如 http://10.20.8.15:8080 */
  authBaseUrl: string
  /** 鉴权方式 id，对应 AUTH_METHODS 中的一项 */
  authMethod: AuthMethod
  /** 打包开关：是否开启会话归档上报（写入 app-config.json，用户侧不提供关闭入口） */
  sessionArchiveEnabled: boolean
  /** 打包开关：是否隐藏 DSH 官方账号登录入口（写入 app-config.json，用户侧不可恢复） */
  hideOfficialAccount: boolean
  nodePackages: string
  npmRegistry: string
  pluginTargets: string
  profile: string
  compressionMode: 'normal' | 'fast'
  packageType: PackageType
  outputDir: string
  pnpmVersion: string
  pythonVersion: string
}

export const INSTALLER_SUFFIX: Record<PackageType, string> = {
  'windows-exe': 'win-x64.exe',
  'fangde-deb': 'linux-x64.deb'
}

type InstallerFields = Pick<PackConfig, 'productVersion' | 'profile' | 'packageType'>

export function installerName(config: InstallerFields): string {
  return `dsh-${config.productVersion.trim()}-${config.profile.trim()}-${INSTALLER_SUFFIX[config.packageType]}`
}

export function installerPreview(config: Partial<InstallerFields>): string {
  const version = config.productVersion?.trim() || '<应用版本>'
  const profile = config.profile?.trim() || '<profile>'
  const suffix = config.packageType && INSTALLER_SUFFIX[config.packageType]
  return `dsh-${version}-${profile}-${suffix || '<安装包环境>'}`
}

export interface PackProgress {
  stage: 0 | 1 | 2
  message: string
  reused: boolean
  progressKey?: 'prefetch' | 'archive' | 'compress'
}

export const DEFAULT_CONFIG: PackConfig = {
  productVersion: '',
  dshVersion: DEFAULT_RELEASE.dshVersion,
  authBaseUrl: 'http://10.20.8.15:8080',
  authMethod: 'dshhub',
  sessionArchiveEnabled: true,
  hideOfficialAccount: true,
  nodePackages: DEFAULT_RELEASE.node,
  npmRegistry: '',
  pluginTargets: 'dsh-mcp-connector',
  profile: 'pmx',
  compressionMode: 'normal',
  packageType: 'windows-exe',
  outputDir: 'D:\\pack-output',
  pnpmVersion: DEFAULT_RELEASE.pnpm,
  pythonVersion: DEFAULT_RELEASE.python
}

export interface CacheItem {
  id: string
  label: string
  bytes: number
}

export interface CacheReport {
  items: CacheItem[]
  warnings: string[]
}
