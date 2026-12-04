// A person's posting returns an AI agent's waiting proposal (review of #67,
// S2; AI-4, AI-6). With `returnAgentProposal`, a person posting under a key
// that an agent's proposal is waiting on for something else goes ahead, and
// the proposal goes back to the agent in the same commit. Nothing else
// displaces a proposal: not an agent, not an app, and never a person's own.

import { describe, expect, it } from "vitest";
import { checkInvariants, type PostingResult } from "../src";
import { BOT, CLERK, CONTROLLER, MICHAEL, post, setup, simple } from "./fixtures";

const codes = (r: PostingResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]);
const natural = { keyScope: "natural", returnAgentProposal: true } as const;

async function waiting(by: string, mode: "post" | "propose" = "post") {
  const w = setup();
  const p = await w.engine.submit(post("doc:1:1:correct", [simple(10000n)], { keyScope: "natural", principalId: by, mode }));
  if (p.status !== "proposed") throw new Error(JSON.stringify(codes(p)));
  return { ...w, proposalId: p.proposalId };
}

describe("returning an AI agent's waiting proposal", () => {
  it("a person's posting goes ahead; the proposal is returned, can't be approved, and the key replays the person's posting", async () => {
    const w = await waiting(BOT);
    const r = await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { ...natural, principalId: CLERK }));
    expect(r.status).toBe("posted");
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("returned");
    expect(codes(await w.engine.approve(w.proposalId, CONTROLLER))).toEqual(["PROPOSAL_NOT_WAITING"]);
    const again = await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { ...natural, principalId: CLERK }));
    expect(again.status === "posted" && [again.replay, again.journalIds]).toEqual([true, r.status === "posted" && r.journalIds]);
    expect(w.store.allJournals()).toHaveLength(1);
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("without the flag the key is taken, as before", async () => {
    const w = await waiting(BOT);
    expect(codes(await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { keyScope: "natural", principalId: CLERK })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
  });

  it("a person's own waiting proposal is never displaced", async () => {
    const w = await waiting(MICHAEL, "propose");
    expect(codes(await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { ...natural, principalId: CLERK })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("an app or a rule doesn't displace an agent's proposal: only a person does", async () => {
    const w = await waiting(BOT);
    w.store.addPrincipal({ id: "p-app", kind: "app", name: "Importer", roles: [] });
    expect(codes(await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { ...natural, principalId: "p-app" })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("a person proposing, not posting, doesn't displace it", async () => {
    const w = await waiting(BOT);
    expect(codes(await w.engine.submit(post("doc:1:1:correct", [simple(7000n)], { ...natural, principalId: CLERK, mode: "propose" })))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
  });

  it("a person's posting that is refused leaves the proposal waiting, and is told its own errors", async () => {
    const w = await waiting(BOT);
    const r = await w.engine.submit(post("doc:1:1:correct", [simple(7000n, { effectiveDate: "2026-11-15" })], { ...natural, principalId: CLERK }));
    expect(codes(r)).toEqual(["PERIOD_CLOSED"]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
  });
});
