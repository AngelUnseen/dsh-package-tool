import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: {
          index: 'src/main/index.ts',
          'cache-worker': 'src/main/pack/cache-worker.ts',
          'builder-worker': 'src/main/pack/builder-worker.ts',
          'docker-worker': 'src/main/pack/docker-worker.ts'
        }
      }
    },
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5300,
      strictPort: false
    }
  }
})
