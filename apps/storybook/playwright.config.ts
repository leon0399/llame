import { defineConfig } from "playwright/test";

export default defineConfig({
  testDir: "./test/preview",
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: "line",
  outputDir: "test-results/preview",
  use: {
    baseURL: "http://127.0.0.1:6011",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "on",
  },
  webServer: {
    command:
      "pnpm exec vite preview --outDir storybook-static --host 127.0.0.1 --port 6011 --strictPort",
    url: "http://127.0.0.1:6011/index.json",
    reuseExistingServer: false,
  },
});
