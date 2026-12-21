import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { PackConfig } from '../../shared/types'
import type { LogFn } from './materials'

export function runBuilder(stagingDir: string, config: PackConfig, log: LogFn, diagnostic: LogFn, phase: LogFn): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, 'builder-worker.js')], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    let outputs: string[] | undefined
    let failure = ''
    child.stdout?.on('data', (data) => diagnostic(data.toString().trim()))
    child.stderr?.on('data', (data) => {
      diagnostic(data.toString().trim())
      failure = (failure + data.toString()).slice(-1500)
    })
    child.on('message', (event: { phase?: string; message?: string; outputs?: string[]; error?: string }) => {
      if (event.phase) phase(event.phase)
      if (event.message) log(event.message)
      if (event.outputs) outputs = event.outputs
      if (event.error) failure = event.error
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0 && outputs?.length) resolve(outputs)
      else reject(new Error('安装包构建进程退出（' + (signal ?? code) + '）' + failure))
    })
    child.send({ stagingDir, config }, (error) => { if (error) reject(error) })
  })
}
