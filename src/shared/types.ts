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
}

export interface PackProgress {
  phase: string
  percent: number
  message: string
  level: 'info' | 'success' | 'warn' | 'error'
}

export const DEFAULT_CONFIG: PackConfig = {
  dshVersion: '',
  loginUrl: '',
  authUrl: '',
  nodePackages: '',
  pluginTargets: '',
  profile: 'default',
  packageType: 'windows-exe',
  outputDir: ''
}
