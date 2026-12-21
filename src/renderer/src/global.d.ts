import type { CacheReport, PackConfig, PackProgress } from '../../shared/types'

declare global {
  interface Window {
    packApi: {
      cache: (selected?: string[]) => Promise<CacheReport>
      openLog: () => Promise<string>
      platform: string
      chooseOutputDir: () => Promise<string | null>
      loadConfig: () => Promise<PackConfig | null>
      saveConfig: (config: PackConfig) => Promise<boolean>
      startPack: (config: PackConfig) => Promise<{ ok: boolean; error?: string; message?: string }>
      onProgress: (callback: (progress: PackProgress) => void) => () => void
    }
  }
}

export {}
