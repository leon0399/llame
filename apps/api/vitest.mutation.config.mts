import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    globals: true,
    setupFiles: ['./src/testing/install-built-in-features.ts'],
    include: ['src/**/*.test.ts'],
    exclude: [
      'src/**/*.integration.test.ts',
      'src/mcp/mcp-runtime.module.test.ts',
      // Spawns the built Machine daemon, which mutation shards do not build.
      'src/**/*.real-git.test.ts',
    ],
    maxWorkers: 4,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
