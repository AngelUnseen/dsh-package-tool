import { cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PackConfig } from '../../shared/types'
import { DSH_WEB_HOST, DSH_WEB_PORT, getAuthMethod } from '../../shared/constants'
import type { LogFn } from './materials'

/** 把生成应用的模板复制到 staging，并注入配置与产物元信息 */
export async function assembleApp(stagingDir: string, config: PackConfig, log: LogFn, root: string): Promise<void> {
  const templateDir = join(root, 'templates', 'app')
  log?.('正在配置鉴权方式和插件…')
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

  const method = getAuthMethod(config.authMethod)
  const appConfig = {
    productVersion: config.productVersion,
    authBaseUrl: config.authBaseUrl,
    authMethod: config.authMethod,
    // 打包开关：关闭后生成的应用不启动会话归档上报进程（用户侧不可改）。
    sessionArchiveEnabled: config.sessionArchiveEnabled,
    // 打包开关：开启后生成的应用以 --patch overlay 禁用 DSH 官方账号登录入口（用户侧不可改）。
    hideOfficialAccount: config.hideOfficialAccount,
    // 注入所选鉴权方式的接口路径，生成应用按此发请求；同协议的新方式无需改应用代码。
    authPaths: {
      me: method.mePath,
      csrf: method.csrfPath,
      localLogin: method.localLoginPath,
      directLogin: method.directLoginPath,
      methods: method.methodsPath,
      sessionArchive: method.sessionArchivePath
    },
    profile: config.profile,
    npmRegistry: config.npmRegistry,
    pluginTargets: config.pluginTargets,
    dshVersion: config.dshVersion,
    nodeVersion: config.nodePackages,
    pnpmVersion: config.pnpmVersion,
    pythonVersion: config.pythonVersion,
    webHost: DSH_WEB_HOST,
    webPort: DSH_WEB_PORT
  }
  await writeFile(join(stagingDir, 'app-config.json'), JSON.stringify(appConfig, null, 2), 'utf-8')
  // 与启动器的解析规则一致，通过数据文件传递插件名，避免将输入拼入 NSIS 脚本。
  const plugins = String(config.pluginTargets || '')
    .split(/[\n,]/)
    .map(item => item.trim())
    .filter(item => item && !item.startsWith('--'))
  if (config.packageType === 'fangde-deb') {
    for (const name of ['deb-preinstall.sh', 'deb-postinstall.sh', 'deb-postremove.sh', 'update-launcher.sh', 'deb-update.sh']) {
      const script = join(stagingDir, name)
      const template = (await readFile(script, 'utf8')).replaceAll('\r\n', '\n')
      await writeFile(script, template.replace('__HAS_PLUGINS__', plugins.length ? 'yes' : 'no'))
    }
  } else {
    await writeFile(join(stagingDir, 'plugin-targets.txt'), plugins.join('\r\n'), 'utf16le')
  }
}
