import { defineConfig, devices } from "@playwright/test";
import { loadEnvConfig } from "@next/env";
import { assertStagingUrl } from "./lib/stagingHost";

loadEnvConfig(process.cwd());

export default defineConfig({
  testDir: "./e2e/hosted",
  testMatch: /.*\.smoke\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: assertStagingUrl(process.env.STAGING_URL),
  },
});
