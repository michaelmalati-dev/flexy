// A service's intent stands for its request (LED-12, #54). A service builds
// its posting from state that moves, so the hash of what the caller asked
// for is the request hash: the same intent replays the original answer, and
// the same key with another intent is IDEMPOTENCY_CONFLICT.

import { describe, expect, it } from "vitest";
import { hashOf, type PostingResult } from "../src";
import { MICHAEL, post, setup, simple } from "./fixtures";

const codes = (r: PostingResult | undefined) => (r?.status === "refused" ? r.errors.map((e) => e.code) : [r?.status]);

describe("intent hashes (LED-12)", () => {
  it("replays the same intent with its stored response, refuses another, and finds nothing for an unused key", async () => {
    const { engine } = setup();
    const intent = hashOf({ ask: "pay 100" });
    const first = await engine.submit(post("k", [simple(10000n)], { intentHash: intent, response: { itemIds: ["a"], settlementIds: ["s1", "s2"] } }));
    expect(first.status === "posted" && first.response).toEqual({ itemIds: ["a"], settlementIds: ["s1", "s2"] });

    // Built again from moved state, the content differs; the intent is the same, so it replays.
    const again = await engine.submit(post("k", [simple(9000n)], { intentHash: intent }));
    expect(again.status === "posted" && [again.replay, again.journalIds, again.response]).toEqual([true, first.status === "posted" && first.journalIds, { itemIds: ["a"], settlementIds: ["s1", "s2"] }]);
    const looked = await engine.replayOf(MICHAEL, "k", intent);
    expect(looked?.status === "posted" && looked.response?.settlementIds).toEqual(["s1", "s2"]);

    expect(codes(await engine.replayOf(MICHAEL, "k", hashOf({ ask: "pay 200" })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(codes(await engine.submit(post("k", [simple(10000n)], { intentHash: hashOf({ ask: "pay 200" }) })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(await engine.replayOf(MICHAEL, "unused", intent)).toBeUndefined();
  });
});
