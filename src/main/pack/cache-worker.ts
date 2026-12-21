import { inventory } from './cache-inventory'

if (process.platform !== 'linux' || process.env.HOME !== '/cache') throw new Error('缓存环境不匹配')
inventory(process.argv.slice(2), true).then(report => console.log(JSON.stringify(report))).catch(error => {
  console.error(error)
  process.exitCode = 1
})
