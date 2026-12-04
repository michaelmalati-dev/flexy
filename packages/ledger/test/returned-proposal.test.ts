// A person's posting returns an AI agent's waiting proposal (review of #67,
// S2; AI-4, AI-6). With `returnAgentProposal`, a person posting under a key
// that an agent's proposal is waiting on for something else goes ahead, and
// the proposal goes back to the agent in the same commit. Nothing else
// displaces a proposal: not an agent, not an app, and never a person's own.

import { describe, expect, it } from "vitest";
import { checkInvariants, verifyAuditChains, type CommitPlan, type PostingResult } from "../src";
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

describe("returning an AI agent's proposal: races, the trail, and who is told (review of #67, round 2)", () => {
  const KEY = "doc:1:1:correct";
  const agentPost = (principalId = BOT) => post(KEY, [simple(10000n)], { keyScope: "natural", principalId });
  const personPost = (principalId = CLERK) => post(KEY, [simple(7000n)], { ...natural, principalId });
  type World = ReturnType<typeof setup>;
  /** Runs `twin` once, at the start of the next ledger commit, before that commit takes its locks. */
  function interleave(w: World, twin: () => Promise<unknown>) {
    const commit = w.store.commit.bind(w.store);
    let raced = false;
    w.store.commit = async (plan, work) => {
      if (!raced) { raced = true; await twin(); }
      return commit(plan, work);
    };
  }
  const returnEntry = (w: World) => w.store.loadCommand("natural", `proposal.return:${KEY}`);

  it("the return is logged in the organization's audit chain: who returned it, the posting that replaced it, and why", async () => {
    const w = await waiting(BOT);
    const r = await w.engine.submit(personPost());
    if (r.status !== "posted") throw new Error(JSON.stringify(codes(r)));
    expect(await returnEntry(w)).toMatchObject({
      scopeEntityId: undefined, principalId: CLERK, command: "proposal.return", targetType: "proposal", targetId: w.proposalId,
      oldValue: { status: "waiting", proposedBy: BOT },
      newValue: { status: "returned", postingId: r.postingId, reason: "A person posted under the same request key, so the AI agent's proposal went back to the agent" },
    });
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads())).toMatchObject({ ok: true });
    // The person's retry replays and logs nothing more.
    expect((await w.engine.submit(personPost())).status).toBe("posted");
    expect(w.store.allAuditEntries().filter((a) => a.command === "proposal.return")).toHaveLength(1);
  });

  it("a posting that returns nothing logs nothing and leaves the audit chain unlocked", async () => {
    const w = setup();
    const plans: CommitPlan[] = [];
    const commit = w.store.commit.bind(w.store);
    w.store.commit = async (plan, work) => { plans.push(plan); return commit(plan, work); };
    expect((await w.engine.submit(personPost())).status).toBe("posted");
    expect(plans.map((p) => p.auditScopes)).toEqual([undefined]);
    expect(w.store.allAuditEntries()).toHaveLength(0);
  });

  it("an agent's proposal that lands while the person's request is checked is returned, not a conflict", async () => {
    const w = setup();
    const load = w.store.loadProposalByKey.bind(w.store);
    let raced = false;
    let agent: PostingResult | undefined;
    // The agent's proposal commits just after the person's first read of the key.
    w.store.loadProposalByKey = async (scope: string, key: string) => {
      const before = await load(scope, key);
      if (!raced) { raced = true; agent = await w.engine.submit(agentPost()); }
      return before;
    };
    const r = await w.engine.submit(personPost());
    expect(agent?.status).toBe("proposed");
    expect(codes(r)).toEqual(["posted"]);
    const proposalId = agent?.status === "proposed" ? agent.proposalId : "";
    expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
    expect(await returnEntry(w)).toMatchObject({ targetId: proposalId, principalId: CLERK });
    expect(checkInvariants(w.store)).toEqual([]);
  });

  it("an agent's proposal that lands inside the person's commit is returned and logged", async () => {
    const w = setup();
    let agent: PostingResult | undefined;
    interleave(w, async () => { agent = await w.engine.submit(agentPost()); });
    const r = await w.engine.submit(personPost());
    expect(agent?.status).toBe("proposed");
    expect(codes(r)).toEqual(["posted"]);
    const proposalId = agent?.status === "proposed" ? agent.proposalId : "";
    expect((await w.store.loadProposal(proposalId))!.status).toBe("returned");
    expect(await returnEntry(w)).toMatchObject({ targetId: proposalId, newValue: { postingId: r.status === "posted" ? r.postingId : "" } });
    expect(w.store.allJournals()).toHaveLength(1);
    expect(verifyAuditChains(w.store.allAuditEntries(), w.store.auditChainHeads())).toMatchObject({ ok: true });
  });

  it("a person's proposal that lands inside the person's commit keeps its key: the posting is refused and nothing is returned", async () => {
    const w = setup();
    let mine: PostingResult | undefined;
    interleave(w, async () => { mine = await w.engine.submit(post(KEY, [simple(10000n)], { keyScope: "natural", principalId: MICHAEL, mode: "propose" })); });
    expect(codes(await w.engine.submit(personPost()))).toEqual(["IDEMPOTENCY_CONFLICT"]);
    expect(mine?.status).toBe("proposed");
    expect((await w.store.loadProposal(mine?.status === "proposed" ? mine.proposalId : ""))!.status).toBe("waiting");
    expect(w.store.allJournals()).toHaveLength(0);
    expect(w.store.allAuditEntries()).toHaveLength(0);
  });

  it("an AI agent posting with the flag never displaces a proposal: its own or another agent's", async () => {
    const w = await waiting(BOT);
    w.store.addPrincipal({ id: "p-bot-2", kind: "ai_agent", name: "Reconciler", ownerPrincipalId: CLERK, roles: [] });
    for (const agent of [BOT, "p-bot-2"]) {
      expect([agent, codes(await w.engine.submit(post(KEY, [simple(7000n)], { ...natural, principalId: agent })))]).toEqual([agent, ["IDEMPOTENCY_CONFLICT"]]);
    }
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("waiting");
    expect(w.store.allAuditEntries()).toHaveLength(0);
  });

  it("the same intent from a person is the agent's request again: it replays the proposal and returns nothing", async () => {
    const w = setup();
    const p = await w.engine.submit(post(KEY, [simple(10000n)], { keyScope: "natural", principalId: BOT, intentHash: "one intent" }));
    if (p.status !== "proposed") throw new Error(JSON.stringify(codes(p)));
    const r = await w.engine.submit(post(KEY, [simple(10000n)], { ...natural, principalId: CLERK, intentHash: "one intent" }));
    expect(r).toMatchObject({ status: "proposed", proposalId: p.proposalId, replay: true });
    expect((await w.store.loadProposal(p.proposalId))!.status).toBe("waiting");
    expect(w.store.allJournals()).toHaveLength(0);
  });

  it("a release that loses to a person's posting is told the proposal is no longer waiting", async () => {
    const w = await waiting(BOT);
    let mine: PostingResult | undefined;
    interleave(w, async () => { mine = await w.engine.submit(personPost()); });
    const late = await w.engine.approve(w.proposalId, CONTROLLER);
    expect(mine?.status).toBe("posted");
    expect(late.status === "refused" && late.errors.map((e) => [e.code, e.message])).toEqual([
      ["PROPOSAL_NOT_WAITING", "This proposal is no longer waiting: a person posted in its place, and it went back to its proposer"],
    ]);
    expect((await w.store.loadProposal(w.proposalId))!.status).toBe("returned");
    expect(w.store.allJournals()).toHaveLength(1);
  });
});
