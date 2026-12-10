// QA round 3, L-4: the dev server answers every oversized body with 413, never a reset connection.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readNodeBody } from "../server/node-body";
import { TOO_LARGE } from "../server/web";

describe("reading a body in the dev server", () => {
  let server: Server;
  let base = "";
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const read = await readNodeBody(req);
      if ("tooLarge" in read) { res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify(TOO_LARGE)); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ bytes: read.text.length }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("answers 413 to every oversized body, one after another", async () => {
    const big = JSON.stringify({ rows: "x".repeat(1_200_000) });
    const statuses: (number | string)[] = [];
    for (let i = 0; i < 15; i++) {
      try {
        const r = await fetch(`${base}/api/deals/import`, { method: "POST", headers: { "content-type": "application/json" }, body: big });
        statuses.push(r.status);
        expect(await r.json()).toMatchObject({ error: "TOO_LARGE" });
      } catch (e) {
        statuses.push(String((e as Error & { cause?: { code?: string } }).cause?.code ?? e));
      }
    }
    expect(statuses).toEqual(Array(15).fill(413));
  });

  it("still reads a body within the limit", async () => {
    const r = await fetch(`${base}/api/deals/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rows: "x".repeat(1000) }) });
    expect(r.status).toBe(200);
  });
});
