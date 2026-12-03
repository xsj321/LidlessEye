import { defineConfig } from "@playwright/test";

// Unit tests for the canonical topology layer. They need no browser and no dev
// server; the e2e suite keeps its own config under playwright.config.ts.
export default defineConfig({
  testDir: "./lib",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
});
