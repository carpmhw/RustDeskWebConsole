import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

// 同一份產物使用相對資源，實際掛載路徑由 web 容器啟動時注入。
// 兩個 HTML 入口：主控台 index.html 與獨立登入 login.html；後者只在啟用 Turnstile 時由閘道對應到 /login。
export default defineConfig({
  plugins: [vue()],
  base: './',
  build: {
    rollupOptions: {
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        login: fileURLToPath(new URL('./login.html', import.meta.url)),
      },
    },
  },
  test: { include: ['src/**/*.test.ts'] },
})
