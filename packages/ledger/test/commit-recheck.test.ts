// Checks that #28 asks to repeat at release and under the commit's locks:
// M2 (a soft close that lands after validation) and M3 (who may release a
// proposal, and the proposer is authorized again). CLS-1, AI-4, AI-6, CTL-4.

import { describe, expect, it } from "vitest";
import { approverProblems, type PostingRequest, type PostingResult, type Proposal } from "../src";
import { A, BOT, CLERK, CONTROLLER, DEC, MICHAEL, US, journal, line, post, setup, simple } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [];
}

/** Runs `change` inside commit, after validation and before the work: a change that lands between the two. */
function interleave(store: ReturnType<typeof setup>["store"], change: () => void) {
  const commit = store.commit.bind(store);
  let done = false;
  store.commit = (plan, work) => {
    if (!done) { done = true; change(); }
    return commit(plan, work);
  };
}

describe("soft close rechecked under the locks (CLS-1, #28 M2)", () => {
  it("refuses a clerk's posting when the period soft-closes after validation", async () => {
    const { store, engine } = setup();
    interleave(store, () => store.setPeriodStatus(US, DEC, "soft_closed"));
    const r = await engine.submit(post("k", [simple()], { principalId: CLERK }));
    expect(codes(r)).toEqual(["PERIOD_SOFT_CLOSED"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("still lets the soft-close role post when the period soft-closes after validation", async () => {
    const { store, engine } = setup();
    interleave(store, () => store.setPeriodStatus(US, DEC, "soft_closed"));
    expect((await engine.submit(post("k", [simple()]))).status).toBe("posted");
  });

  it("refuses when the poster loses the soft-close role after validation", async () => {
    const { store, engine } = setup();
    store.setPeriodStatus(US, DEC, "soft_closed");
    interleave(store, () => store.addPrincipal({ id: MICHAEL, kind: "person", name: "Michael", roles: ["admin"] }));
    expect(codes(await engine.submit(post("k", [simple()])))).toEqual(["PERIOD_SOFT_CLOSED"]);
  });
});

describe("a posting that touches a second module needs it open too (CLS-1, #36 L2)", () => {
  const both = (key: string) => post(key, [simple()], { principalId: CLERK, module: "receivables", otherModules: ["payables"] });

  it("refuses when the other module is closed or soft-closed, and posts when it is open", async () => {
    const { store, engine } = setup();
    store.setPeriodStatus(US, DEC, "closed", "payables");
    expect(codes(await engine.submit(both("closed")))).toEqual(["PERIOD_CLOSED"]);
    // Without naming it, payables' status doesn't apply to a receivables posting.
    expect((await engine.submit(post("ar-only", [simple()], { principalId: CLERK, module: "receivables" }))).status).toBe("posted");
    store.setPeriodStatus(US, DEC, "soft_closed", "payables");
    expect(codes(await engine.submit(both("soft")))).toEqual(["PERIOD_SOFT_CLOSED"]);
    store.setPeriodStatus(US, DEC, "open", "payables");
    expect((await engine.submit(both("open"))).status).toBe("posted");
  });

  it("refuses when the other module closes after validation", async () => {
    const { store, engine } = setup();
    interleave(store, () => store.setPeriodStatus(US, DEC, "closed", "payables"));
    expect(codes(await engine.submit(both("k")))).toEqual(["PERIOD_CLOSED"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

describe("a journal needs open the module of each control account it posts to (CLS-1, review of #85)", () => {
  const AP = "acct-2000";
  function world() {
    const s = setup();
    s.store.addAccount({ id: AP, code: "2000", name: "Accounts payable", type: "liability", controlSubledger: "payables", statistical: false, activeFrom: "1900-01-01", dimensionRules: {}, version: 1 });
    return s;
  }
  const item = (id: string, controlAccountId: string, subledger: string) => ({ id, entityId: US, partyId: "party-1", controlAccountId, subledger, currency: "USD", openedOn: "2026-12-01" });
  /** A netting's journal: debit payables and credit receivables, each on an item it opens. */
  const netting = (key: string, extra: Partial<PostingRequest> = {}) => post(key, [journal([
    line(AP, 50000n, { partyId: "party-1", subledgerRecordId: `${key}-ap` }),
    line(A.receivables, -50000n, { partyId: "party-1", subledgerRecordId: `${key}-ar` }),
  ])], { principalId: CLERK, source: { type: "netting" }, module: "receivables", openItems: [item(`${key}-ap`, AP, "payables"), item(`${key}-ar`, A.receivables, "receivables")], ...extra });

  it("refuses a netting's journal while payables is closed, whatever modules the request names", async () => {
    const { store, engine } = world();
    store.setPeriodStatus(US, DEC, "closed", "payables");
    expect(codes(await engine.submit(netting("none")))).toEqual(["PERIOD_CLOSED"]);
    expect(codes(await engine.submit(netting("typo", { otherModules: ["payable"] })))).toEqual(["PERIOD_CLOSED"]);
    store.setPeriodStatus(US, DEC, "open", "payables");
    expect((await engine.submit(netting("open"))).status).toBe("posted");
  });

  it("refuses its reversal while payables is closed (the review's case), and posts it once payables opens", async () => {
    const { store, engine } = world();
    const r = await engine.submit(netting("n"));
    if (r.status !== "posted") throw new Error(JSON.stringify(codes(r)));
    store.setPeriodStatus(US, DEC, "closed", "payables");
    expect(codes(await engine.reverse({ journalId: r.journalIds[0]!, key: "undo", principalId: MICHAEL }))).toEqual(["PERIOD_CLOSED"]);
    store.setPeriodStatus(US, DEC, "open", "payables");
    expect((await engine.reverse({ journalId: r.journalIds[0]!, key: "undo-open", principalId: MICHAEL })).status).toBe("posted");
  });

  it("refuses when payables closes after validation", async () => {
    const { store, engine } = world();
    interleave(store, () => store.setPeriodStatus(US, DEC, "closed", "payables"));
    expect(codes(await engine.submit(netting("k")))).toEqual(["PERIOD_CLOSED"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

describe("who releases a proposal (CTL-4, AI-6, #28 M3)", () => {
  it("refuses an approver that isn't a person", async () => {
    const { store, engine } = setup();
    store.addPrincipal({ id: "job-1", kind: "system_job", name: "Nightly", roles: ["admin"] });
    store.addPrincipal({ id: "rule-1", kind: "rule", name: "Auto-approve", roles: [] });
    const p = await engine.submit(post("ai", [simple()], { principalId: BOT }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    expect(codes(await engine.approve(p.proposalId, "job-1"))).toEqual(["APPROVER_NOT_PERSON"]);
    expect(codes(await engine.approve(p.proposalId, "rule-1"))).toEqual(["APPROVER_NOT_PERSON"]);
    expect(store.allJournals()).toHaveLength(0);
    expect((await engine.approve(p.proposalId, CONTROLLER)).status).toBe("posted");
  });

  it("authorizes the proposer again at release", async () => {
    const { store, engine } = setup();
    const p = await engine.submit(post("ai", [simple()], { principalId: BOT }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    // The agent lost its human owner while the proposal waited.
    store.addPrincipal({ id: BOT, kind: "ai_agent", name: "Categorizer", roles: [] });
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

describe("principals rechecked under the locks (#55, from the #47 review)", () => {
  it("refuses a release when the agent loses its owner after the release was validated", async () => {
    const { store, engine } = setup();
    const p = await engine.submit(post("ai", [simple()], { principalId: BOT }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    interleave(store, () => store.addPrincipal({ id: BOT, kind: "ai_agent", name: "Categorizer", roles: [] }));
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("refuses a release when the approver stops being a person after the release was validated", async () => {
    const { store, engine } = setup();
    const p = await engine.submit(post("ai", [simple()], { principalId: BOT }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    interleave(store, () => store.addPrincipal({ id: CONTROLLER, kind: "app", name: "Controller app", roles: [] }));
    expect(codes(await engine.approve(p.proposalId, CONTROLLER))).toEqual(["APPROVER_NOT_PERSON"]);
    expect(store.allJournals()).toHaveLength(0);
  });
});

describe("the approval role (CTL-4, #28 M3, #55)", () => {
  async function proposed(principalId = BOT) {
    const s = setup();
    const p = await s.engine.submit(post("ai", [simple()], { principalId, mode: "propose" }));
    if (p.status !== "proposed") throw new Error("expected proposed");
    return { ...s, proposalId: p.proposalId };
  }

  it("refuses a person without approve_journals or admin, and lets either role release", async () => {
    const { store, engine, proposalId } = await proposed();
    expect(codes(await engine.approve(proposalId, CLERK))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.allJournals()).toHaveLength(0);
    expect((await engine.approve(proposalId, CONTROLLER)).status).toBe("posted"); // approve_journals

    const second = await proposed();
    second.store.addPrincipal({ id: "p-admin", kind: "person", name: "Second admin", roles: ["admin"] });
    expect((await second.engine.approve(second.proposalId, "p-admin")).status).toBe("posted");
  });

  it("refuses a person's approval of their own proposal, whatever their roles", async () => {
    const { store, engine, proposalId } = await proposed(CONTROLLER);
    expect(codes(await engine.approve(proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
    store.addPrincipal({ id: "p-second", kind: "person", name: "Second approver", roles: ["approve_journals"] });
    expect((await engine.approve(proposalId, "p-second")).status).toBe("posted");
  });

  it("refuses when the approver loses the role after the release was validated", async () => {
    const { store, engine, proposalId } = await proposed();
    interleave(store, () => store.addPrincipal({ id: CONTROLLER, kind: "person", name: "Controller", roles: [] }));
    expect(codes(await engine.approve(proposalId, CONTROLLER))).toEqual(["NOT_AUTHORIZED"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("checks self-approval again under the locks: the approver became the agent's owner", async () => {
    const { store, engine, proposalId } = await proposed();
    interleave(store, () => store.addPrincipal({ id: BOT, kind: "ai_agent", name: "Categorizer", ownerPrincipalId: CONTROLLER, roles: [] }));
    expect(codes(await engine.approve(proposalId, CONTROLLER))).toEqual(["SELF_APPROVAL"]);
    expect(store.allJournals()).toHaveLength(0);
  });

  it("gives the same codes under the locks as at approval time", async () => {
    const { store, engine, proposalId } = await proposed();
    interleave(store, () => store.addPrincipal({ id: CONTROLLER, kind: "ai_agent", name: "Controller bot", ownerPrincipalId: CLERK, roles: ["approve_journals"] }));
    expect(codes(await engine.approve(proposalId, CONTROLLER))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(store.allJournals()).toHaveLength(0);
    // The shared check, asked about someone who no longer exists.
    // The request is required: it says whose records the posting moves (DOC-15).
    const proposal = { proposedBy: BOT, request: { journals: [] } } as unknown as Proposal;
    expect(approverProblems(store, proposal, "p-gone").map((e) => e.code)).toEqual(["PRINCIPAL_UNKNOWN"]);
    expect(approverProblems(store, proposal, MICHAEL).map((e) => e.code)).toEqual(["SELF_APPROVAL"]);
    expect(approverProblems(store, proposal, CLERK).map((e) => e.code)).toEqual(["NOT_AUTHORIZED"]);
    store.addPrincipal({ id: "p-second", kind: "person", name: "Second approver", roles: ["approve_journals"] });
    expect(approverProblems(store, proposal, "p-second")).toEqual([]);
  });
});
