import { defineConfig } from '@playwright/test'
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
// 只由 run-performance-video.sh 執行；逾時依情境涵蓋最長八小時連線或 100 次連斷，其他情境不得沿用長時上限。
const minutes =
  process.env.RDWEB_PERF_MODE === 'endurance' ? Number(process.env.RDWEB_PERF_MINUTES) : 60
export default defineConfig({
  testDir: '../real',
  outputDir: '../../test-results',
  testMatch: 'console-performance.spec.ts',
  workers: 1,
  retries: 0,
  timeout: (minutes + 30) * 60000,
  use: {
    baseURL: 'http://127.0.0.1:18080',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    acceptDownloads: false,
  },
})
