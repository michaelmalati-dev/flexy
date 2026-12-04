// A retry that loses the race to its own first attempt gets the replay, not a
// refusal, even when validation already sees the first attempt's effects
// (LED-12, invariant 9; #28).

import { describe, expect, it } from "vitest";
import type { PostingResult } from "../src";
import { A, MICHAEL, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

describe("same key racing past the replay check (LED-12)", () => {
  it("replays a reversal whose twin committed between the replay check and validation", async () => {
    const { store, engine } = setup();
    const original = await engine.submit(post("k1", [simple()]));
    if (original.status !== "posted") throw new Error("expected posted");
    const args = { journalId: original.journalIds[0]!, key: "rev", principalId: MICHAEL };

    // B has passed its replay check; A commits before B's validation reads the original.
    const loadIsReversed = store.loadIsReversed.bind(store);
    let raced = false;
    store.loadIsReversed = async (id) => {
      if (!raced) {
        raced = true;
        const a = await engine.reverse(args);
        expect(a.status).toBe("posted");
      }
      return loadIsReversed(id);
    };
    const b = await engine.reverse(args);
    expect(codes(b)).toEqual([]);
    expect(b).toMatchObject({ status: "posted", replay: true });
    expect(store.allJournals()).toHaveLength(2);
  });

  it("gives IDEMPOTENCY_CONFLICT, not the twin's posting, when the twin had different content", async () => {
    const { store, engine } = setup();
    const original = await engine.submit(post("k1", [simple()]));
    if (original.status !== "posted") throw new Error("expected posted");
    const a = { journalId: original.journalIds[0]!, key: "rev", principalId: MICHAEL };
    const loadIsReversed = store.loadIsReversed.bind(store);
    let raced = false;
    store.loadIsReversed = async (id) => {
      if (!raced) {
        raced = true;
        expect((await engine.reverse(a)).status).toBe("posted");
      }
      return loadIsReversed(id);
    };
    // Same key, other content: a later reversal date.
    expect(codes(await engine.reverse({ ...a, effectiveDate: "2026-12-20" }))).toEqual(["IDEMPOTENCY_CONFLICT"]);
  });

  /** Runs `twin` after B's own replay check has looked for a proposal and found none. */
  function twinAfterReplayCheck(store: ReturnType<typeof setup>["store"], twin: () => Promise<PostingResult>) {
    const loadProposalByKey = store.loadProposalByKey.bind(store);
    let raced = false;
    store.loadProposalByKey = async (scope, key) => {
      const found = await loadProposalByKey(scope, key);
      if (!raced) {
        raced = true;
        await twin();
      }
      return found;
    };
  }

  it("replays a stale-token post whose twin committed after the replay check", async () => {
    const { store, engine } = setup();
    const v = await engine.submit({ ...post("k", [simple()]), mode: "validate" });
    if (v.status !== "valid") throw new Error("expected valid");
    store.updateAccount(A.supplies, { name: "Renamed" }); // the token is now stale
    twinAfterReplayCheck(store, () => engine.submit(post("k", [simple()])));
    const b = await engine.submit({ ...post("k", [simple()]), token: v.token });
    expect(b).toMatchObject({ status: "posted", replay: true });
    expect(store.allJournals()).toHaveLength(1);
  });

  it("replays a stale-token proposal whose twin was proposed after the replay check", async () => {
    const { store, engine } = setup();
    const v = await engine.submit({ ...post("k", [simple()]), mode: "validate" });
    if (v.status !== "valid") throw new Error("expected valid");
    store.updateAccount(A.supplies, { name: "Renamed" });
    twinAfterReplayCheck(store, () => engine.submit({ ...post("k", [simple()]), mode: "propose" }));
    const b = await engine.submit({ ...post("k", [simple()]), mode: "propose", token: v.token });
    expect(b).toMatchObject({ status: "proposed", replay: true });
    expect(store.allJournals()).toHaveLength(0);
  });

  it("still refuses a different request whose validation fails", async () => {
    const { engine } = setup();
    const original = await engine.submit(post("k1", [simple()]));
    if (original.status !== "posted") throw new Error("expected posted");
    await engine.reverse({ journalId: original.journalIds[0]!, key: "rev-1", principalId: MICHAEL });
    expect(codes(await engine.reverse({ journalId: original.journalIds[0]!, key: "rev-2", principalId: MICHAEL }))).toEqual(["JOURNAL_ALREADY_REVERSED"]);
  });
});
