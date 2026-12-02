import { defineConfig, devices } from "@playwright/test";

// The dashboard is a static export that talks to the Rust server through
// `/api/v1`, so the tests run the Next dev server and answer every API request
// with a fixture. Nothing here needs a cluster, an agent, or a token — which is
// the point: a red run means the page broke, not that the environment did.
const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 4318);

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: {
    // `next dev` rather than `next start`: the app is exported statically and
    // has no standalone server to start.
    command: `node node_modules/next/dist/bin/next dev -p ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: { NEXT_TELEMETRY_DISABLED: "1" },
  },
});
