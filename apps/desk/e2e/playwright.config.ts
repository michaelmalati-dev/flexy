// Phone layout tests for Taper Desk, run against a running app with the seed
// data (e2e/run.sh builds a fresh database, starts the API and the web app,
// and runs these). They use the machine's Chrome: CHROME_PATH if set, else the
// installed Google Chrome, so no browser download is needed.

import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:5173",
    ...(process.env.CHROME_PATH ? { launchOptions: { executablePath: process.env.CHROME_PATH } } : { channel: "chrome" }),
    trace: "retain-on-failure",
  },
});
