/** windows-exe = NSIS x64；fangde-deb = electron-builder linux + deb + x64 */
export type PackageType = 'windows-exe' | 'fangde-deb'

export interface PackConfig {
  productVersion: string
  dshVersion: string
  loginUrl: string
  authUrl: string
  nodePackages: string
  pluginTargets: string
  profile: string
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
  phase: string
  percent: number
  download?: { received: number; total?: number }
  message: string
  level: 'info' | 'success' | 'warn' | 'error'
}

export const DEFAULT_CONFIG: PackConfig = {
  productVersion: '',
  dshVersion: '0.2.2-rc.5',
  loginUrl: 'http://10.20.8.15:8080/login',
  authUrl: 'http://10.20.8.15:8080/api/v1/auth/me',
  nodePackages: '24.9.0',
  pluginTargets: 'dsh-mcp-connector',
  profile: 'pmx',
  packageType: 'windows-exe',
  outputDir: 'D:\\pack-output',
  pnpmVersion: '11.28.5',
  pythonVersion: '3.13.8'
}
