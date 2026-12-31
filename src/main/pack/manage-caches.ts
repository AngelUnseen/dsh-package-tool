import type { CacheReport } from '../../shared/types'
import { cacheVolume, image, runDocker } from './docker'
import { inventory } from './cache-inventory'

export async function manageCaches(selected: string[]): Promise<CacheReport> {
  const report = await inventory(selected)
  if (process.platform !== 'win32') return report
  const ids = selected.filter(id => /^docker:(materials|shell|runtime|deps|app|installer|electron|tools|npm)$/.test(id))
  try {
    // 不创建卷、不拉取镜像。仅清理本工具用于方德构建的命名卷。
    const volumes: string[] = []
    await runDocker(['volume', 'ls', '--format', '{{.Name}}'], line => volumes.push(line))
    if (!volumes.includes(cacheVolume)) return report
    let output = ''
    await runDocker(['run', '--rm', '--network', 'none', '--pull', 'never', '--read-only',
      '--volume', __dirname + ':/input/main:ro',
      '--volume', cacheVolume + ':/cache' + (ids.length ? '' : ':ro'),
      image, 'node', '/input/main/cache-worker.js', ...ids], line => {
      if (line.startsWith('{')) output = line
    })
    const remote: CacheReport = JSON.parse(output)
    report.items.push(...remote.items)
    report.warnings.push(...remote.warnings)
  } catch {
    report.warnings.push(ids.length ? '方德缓存清理未确认，请检查 Docker 后重试。' : 'Docker 或构建镜像不可用，未统计方德缓存。')
  }
  return report
}
