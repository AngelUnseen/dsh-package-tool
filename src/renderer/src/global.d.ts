import type { PackConfig, PackProgress } from '../../shared/types'

declare global {
  interface Window {
    packApi: {
      chooseOutputDir: () => Promise<string | null>
      loadConfig: () => Promise<PackConfig | null>
      saveConfig: (config: PackConfig) => Promise<boolean>
      startPack: (config: PackConfig) => Promise<{ ok: boolean; error?: string }>
      onProgress: (callback: (progress: PackProgress) => void) => () => void
    }
  }
}

export {}
