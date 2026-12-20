import { app } from 'electron'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PackConfig } from '../../shared/types'
import { DSH_WEB_HOST, DSH_WEB_PORT } from '../../shared/constants'
import type { LogFn } from './materials'

/** 把生成应用的模板复制到 staging，并注入配置与产物元信息 */
export async function assembleApp(stagingDir: string, config: PackConfig, log?: LogFn): Promise<void> {
  const templateDir = join(app.getAppPath(), 'templates', 'app')
  log?.(`组装应用模板：${templateDir}`)
  await cp(templateDir, stagingDir, { recursive: true })

  const packageJsonPath = join(stagingDir, 'package.json')
  const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf-8'))
  const productName = 'DeepSeek Harness'
  const replace = (value: unknown): unknown => {
    if (typeof value !== 'string') return value
    return value.replaceAll('__PRODUCT_NAME__', productName).replaceAll('__VERSION__', config.productVersion)
  }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]))
    }
    return replace(value)
  }
  await writeFile(packageJsonPath, JSON.stringify(walk(packageJson), null, 2), 'utf-8')

  const appConfig = {
    productVersion: config.productVersion,
    loginUrl: config.loginUrl,
    authUrl: config.authUrl,
    profile: config.profile,
    pluginTargets: config.pluginTargets,
    dshVersion: config.dshVersion,
    nodeVersion: config.nodePackages,
    pnpmVersion: config.pnpmVersion,
    pythonVersion: config.pythonVersion,
    webHost: DSH_WEB_HOST,
    webPort: DSH_WEB_PORT
  }
  await writeFile(join(stagingDir, 'app-config.json'), JSON.stringify(appConfig, null, 2), 'utf-8')
}
