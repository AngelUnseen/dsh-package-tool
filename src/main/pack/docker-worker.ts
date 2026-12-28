import { mkdtemp, readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PackConfig } from '../../shared/types'
import { prepareMaterials } from './materials'
import { assembleApp } from './assemble'
import { buildInstaller } from './builder'
import { withCacheMaintenance } from './cache-inventory'
import { timed } from './cache'

const send = (event: object) => console.log(process.env.DSH_EVENT_TOKEN + JSON.stringify(event))
const log = (message: string) => send({ message })
const phase = (phase: string) => send({ phase })

async function main() {
  const config: PackConfig = JSON.parse(await readFile('/input/config.json', 'utf8'))
  if (config.packageType !== 'fangde-deb' || config.outputDir !== '/output' ||
      process.platform !== 'linux' || process.arch !== 'x64') throw new Error('方德构建环境不匹配')
  const dir = await mkdtemp('/tmp/dsh-')
  await prepareMaterials(dir, config, log, phase)
  phase('assemble')
  await timed(log, '组装应用模板', () => assembleApp(dir, config, log, '/input'))
  phase('dependencies')
  const [file] = await buildInstaller(dir, config, log, phase)
  const { stdout } = await promisify(execFile)('dpkg-deb', ['--field', file, 'Architecture'])
  if (stdout.trim() !== 'amd64') throw new Error('方德包架构校验失败')
  log('方德 DEB 校验通过（amd64）')
}

withCacheMaintenance(log, main).catch(error => {
  console.error(error)
  process.exitCode = 1
})
