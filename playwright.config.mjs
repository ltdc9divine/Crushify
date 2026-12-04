import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  testMatch: "*.browser.spec.mjs",
  fullyParallel: true,
  workers: 2,
  reporter: "list",
  timeout: 45_000,
  expect: { timeout: 8_000 },
  use: {
    baseURL: "http://127.0.0.1:4185",
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node scripts/serve-static-test.mjs",
    url: "http://127.0.0.1:4185/__healthz_crushify_playwright_v1",
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
