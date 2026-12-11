// QA round 4, M-8: the database ending a connection must not end the API.
// Each case runs in a child process, as the API does, and the child must
// survive the terminated connection and answer a query on a fresh one.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DATABASE_URL = process.env.DATABASE_URL;
const script = fileURLToPath(new URL("./pool-child.ts", import.meta.url));
const appDir = fileURLToPath(new URL("..", import.meta.url));
const run = (scenario: string) => spawnSync(process.execPath, ["--import", "tsx", script, scenario], {
  cwd: appDir, env: { ...process.env, DATABASE_URL }, encoding: "utf8", timeout: 30_000,
});

describe.skipIf(!DATABASE_URL)("the API's pool when the database ends a connection (QA round 4, M-8)", () => {
  for (const scenario of ["in-use", "idle", "in-transaction"]) {
    it(`keeps running when a connection ${scenario === "idle" ? "sitting idle" : scenario === "in-use" ? "running a query" : "inside appTransaction"} is ended`, () => {
      const r = run(scenario);
      expect(r.stderr, r.stdout).not.toMatch(/Unhandled 'error' event/);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("still serving");
      if (scenario !== "in-use") expect(r.stderr).toContain("Database connection");
    });
  }
});
