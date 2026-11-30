import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "../../../apps/web/tests",
  testMatch: "catalog-packaged-runner.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 50_000,
  forbidOnly: true,
});
