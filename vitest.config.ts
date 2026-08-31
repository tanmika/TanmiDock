import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Store 与 Git 集成测试包含大量磁盘操作，限制并发可避免发布机资源争用造成误超时。
    maxWorkers: 4,
    testTimeout: 120000,
    hookTimeout: 10000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/core/**', 'src/utils/**']
    }
  }
})
