/** windows-exe = NSIS x64；fangde-deb = electron-builder linux + deb + x64 */
export type PackageType = 'windows-exe' | 'fangde-deb'

export interface PackConfig {
  dshVersion: string
  loginUrl: string
  authUrl: string
  nodePackages: string
  pluginTargets: string
  profile: string
  packageType: PackageType
  outputDir: string
  /** 安装包自身版本，驱动产物文件名 dsh-{installerVersion}-{profile}-{ext} */
  installerVersion: string
}

export interface PackProgress {
  phase: string
  percent: number
  message: string
  level: 'info' | 'success' | 'warn' | 'error'
}

export const DEFAULT_CONFIG: PackConfig = {
  dshVersion: '0.2.2',
  loginUrl: 'http://10.20.8.15:8080/login',
  authUrl: 'http://10.20.8.15:8080/api/v1/auth/me',
  nodePackages: '20.19.0',
  pluginTargets: '@team/auth-guard@1.0.0',
  profile: 'web',
  packageType: 'windows-exe',
  outputDir: 'D:\\pack-output',
  installerVersion: '1.0.0'
}
