// Each chain is checked against its stored head (#28 M5; LED-2, invariant 5).
// The rows alone can't show a deleted tail, a deleted chain, or a chain whose
// every hash was recomputed after an edit. The head can.

import { describe, expect, it } from "vitest";
import {
  CommandEngine, ZERO_HASH, auditHash, checkInvariants, journalHash, verifyAuditChains, verifyChains,
  type AuditEntry, type LedgerReader, type PostedJournal, type PostingResult, type SetupCommand,
} from "../src";
import { DEC, MICHAEL, UK, US, post, setup, simple } from "./fixtures";

function posted(r: PostingResult) {
  if (r.status !== "posted") throw new Error(`expected posted, got ${r.status}`);
  return r;
}

/** Three US journals and two UK journals. */
async function ledger() {
  const { store, engine } = setup();
  for (let i = 0; i < 3; i++) posted(await engine.submit(post(`us-${i}`, [simple(BigInt(100 + i))])));
  for (let i = 0; i < 2; i++) posted(await engine.submit(post(`uk-${i}`, [simple(BigInt(200 + i), { entityId: UK })])));
  return store;
}

const at = (journals: readonly PostedJournal[], entityId: string, sequenceNo: number) =>
  journals.find((j) => j.entityId === entityId && j.sequenceNo === sequenceNo)!;

/**
 * What someone with write access to the rows can do: recompute every hash and
 * link in order, so the rows agree with each other again.
 */
function rechain<T extends { sequenceNo: number; prevHash: string; hash: string }>(rows: readonly T[], chainOf: (r: T) => string, hashOf: (r: Omit<T, "hash">) => string): T[] {
  const prev = new Map<string, string>();
  return [...rows].sort((a, b) => a.sequenceNo - b.sequenceNo).map((r) => {
    const { hash: _old, ...rest } = { ...r, prevHash: prev.get(chainOf(r)) ?? ZERO_HASH };
    const hash = hashOf(rest);
    prev.set(chainOf(r), hash);
    return { ...rest, hash } as unknown as T;
  });
}
const rechainJournals = (js: readonly PostedJournal[]) => rechain(js, (j) => j.entityId, journalHash);
const rechainAudit = (es: readonly AuditEntry[]) => rechain(es, (a) => a.scopeEntityId ?? "", auditHash);

describe("journal chains against their heads (#28 M5, LED-2)", () => {
  it("the memory store keeps each entity's head, and a whole ledger verifies against them", async () => {
    const store = await ledger();
    const all = store.allJournals();
    expect([...store.chainHeads()].sort((a, b) => a.entityId.localeCompare(b.entityId))).toEqual([
      { entityId: US, sequenceNo: 3, hash: at(all, US, 3).hash },
      { entityId: UK, sequenceNo: 2, hash: at(all, UK, 2).hash },
    ].sort((a, b) => a.entityId.localeCompare(b.entityId)));
    expect(verifyChains(all, store.chainHeads())).toEqual({ ok: true, journalsChecked: 5, problems: [] });
  });

  it("finds a deleted tail", async () => {
    const store = await ledger();
    const kept = store.allJournals().filter((j) => j !== at(store.allJournals(), US, 3));
    expect(verifyChains(kept, store.chainHeads())).toEqual({
      ok: false, journalsChecked: 4,
      problems: [{ entityId: US, sequenceNo: 3, problem: "the chain head is at 3, but the last journal stored is 2" }],
    });
  });

  it("finds a deleted journal in the middle", async () => {
    const store = await ledger();
    const kept = store.allJournals().filter((j) => j !== at(store.allJournals(), US, 2));
    expect(verifyChains(kept, store.chainHeads()).problems).toEqual([
      { entityId: US, sequenceNo: 3, problem: "sequence gap: expected 2" },
      { entityId: US, sequenceNo: 3, problem: "does not link to the previous journal" },
    ]);
  });

  it("finds a whole chain deleted", async () => {
    const store = await ledger();
    const kept = store.allJournals().filter((j) => j.entityId !== UK);
    expect(verifyChains(kept, store.chainHeads()).problems).toEqual([
      { entityId: UK, sequenceNo: 2, problem: "the chain head is at 2, but no journal is stored" },
    ]);
  });

  it("finds a sequence number used twice, even by a journal whose own hash and link are right", async () => {
    const store = await ledger();
    const all = store.allJournals();
    // A second journal 2 that links to journal 1, with a hash that matches its content. Its ID sorts after the real one's.
    const { hash: _h, ...rest } = { ...at(all, US, 2), id: "zz-forged" };
    const forged: PostedJournal = { ...rest, hash: journalHash(rest) };
    expect(verifyChains([...all, forged], store.chainHeads()).problems).toEqual([
      { entityId: US, sequenceNo: 2, problem: "repeats sequence number 2" },
    ]);
  });

  it("finds swapped sequence numbers, also when every hash is recomputed after the swap", async () => {
    const store = await ledger();
    const all = store.allJournals();
    const swap = (j: PostedJournal): PostedJournal => (j.entityId !== US || j.sequenceNo === 1 ? j : { ...j, sequenceNo: 5 - j.sequenceNo });
    // Rows alone show a plain swap: each swapped journal's hash covers its number.
    expect(verifyChains(all.map(swap), store.chainHeads()).ok).toBe(false);
    // Recomputed, the rows agree with each other. Only the head shows it.
    expect(verifyChains(rechainJournals(all.map(swap)), store.chainHeads()).problems).toEqual([
      { entityId: US, sequenceNo: 3, problem: "does not match the chain head's hash" },
    ]);
  });

  it("finds an edit hidden by recomputing every hash after it", async () => {
    const store = await ledger();
    const edited = rechainJournals(store.allJournals().map((j) => (j === at(store.allJournals(), US, 2)
      ? { ...j, lines: j.lines.map((l) => ({ ...l, functionalAmount: -l.functionalAmount, reportingAmount: -l.reportingAmount, txAmount: -l.txAmount })) }
      : j)));
    expect(verifyChains(edited, []).ok).toBe(false); // no heads: every row is unaccounted for
    expect(verifyChains(edited, store.chainHeads()).problems).toEqual([
      { entityId: US, sequenceNo: 3, problem: "does not match the chain head's hash" },
    ]);
  });

  it("finds journals with no head, and a head ahead of its rows; a head at zero with no rows is an empty chain", async () => {
    const store = await ledger();
    const all = store.allJournals();
    expect(verifyChains(all, store.chainHeads().filter((h) => h.entityId !== UK)).problems).toEqual([
      { entityId: UK, sequenceNo: 2, problem: "no chain head is stored for these journals" },
    ]);
    expect(verifyChains(all, [...store.chainHeads().filter((h) => h.entityId !== UK), { entityId: UK, sequenceNo: 1, hash: at(all, UK, 1).hash }]).problems).toEqual([
      { entityId: UK, sequenceNo: 2, problem: "the chain head is at 1, but the last journal stored is 2" },
    ]);
    expect(verifyChains([], [{ entityId: US, sequenceNo: 0, hash: ZERO_HASH }])).toEqual({ ok: true, journalsChecked: 0, problems: [] });
  });

  it("checkInvariants checks the chains against the reader's heads", async () => {
    const store = await ledger();
    const kept = store.allJournals().filter((j) => j !== at(store.allJournals(), US, 3));
    const reader: LedgerReader = {
      allJournals: () => kept,
      chainHeads: () => store.chainHeads(),
      balanceRows: () => store.balanceRows(),
      dimensionSet: (id) => store.dimensionSet(id),
    };
    expect(checkInvariants(reader)).toContain(`chain ${US} #3: the chain head is at 3, but the last journal stored is 2`);
    expect(checkInvariants(store)).toEqual([]);
  });
});

describe("audit chains against their heads (#28 M5, CTL-6)", () => {
  /** Four entries on the organization's chain and two on the US entity's. */
  async function audited() {
    const { store } = setup();
    const commands = new CommandEngine(store);
    let n = 0;
    const run = async (command: SetupCommand) => {
      const r = await commands.execute({ key: `c${n++}`, principalId: MICHAEL, command });
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    };
    for (let i = 0; i < 4; i++) await run({ type: "taxCode.create", code: `T${i}`, name: `Tax ${i}` });
    await run({ type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "soft_closed" });
    await run({ type: "period.setStatus", entityId: US, periodId: DEC, module: "gl", status: "open" });
    return store;
  }
  const entry = (es: readonly AuditEntry[], scope: string | undefined, sequenceNo: number) =>
    es.find((a) => a.scopeEntityId === scope && a.sequenceNo === sequenceNo)!;

  it("the memory store keeps each audit chain's head, and the log verifies against them", async () => {
    const store = await audited();
    const all = store.allAuditEntries();
    expect([...store.auditChainHeads()].sort((a, b) => (a.scopeEntityId ?? "").localeCompare(b.scopeEntityId ?? ""))).toEqual([
      { scopeEntityId: undefined, sequenceNo: 4, hash: entry(all, undefined, 4).hash },
      { scopeEntityId: US, sequenceNo: 2, hash: entry(all, US, 2).hash },
    ]);
    expect(verifyAuditChains(all, store.auditChainHeads())).toEqual({ ok: true, journalsChecked: 6, problems: [] });
  });

  it("finds a deleted tail, a deleted middle entry and a deleted chain", async () => {
    const store = await audited();
    const all = store.allAuditEntries();
    expect(verifyAuditChains(all.filter((a) => a !== entry(all, undefined, 4)), store.auditChainHeads()).problems).toEqual([
      { entityId: "organization", sequenceNo: 4, problem: "the chain head is at 4, but the last entry stored is 3" },
    ]);
    expect(verifyAuditChains(all.filter((a) => a !== entry(all, undefined, 2)), store.auditChainHeads()).problems).toEqual([
      { entityId: "organization", sequenceNo: 3, problem: "sequence gap: expected 2" },
      { entityId: "organization", sequenceNo: 3, problem: "does not link to the previous entry" },
    ]);
    expect(verifyAuditChains(all.filter((a) => a.scopeEntityId !== US), store.auditChainHeads()).problems).toEqual([
      { entityId: US, sequenceNo: 2, problem: "the chain head is at 2, but no entry is stored" },
    ]);
  });

  it("finds a sequence number used twice, swapped numbers and an edit, also with every hash recomputed", async () => {
    const store = await audited();
    const all = store.allAuditEntries();
    const { hash: _h, ...rest } = { ...entry(all, undefined, 2), id: "zz-forged" };
    expect(verifyAuditChains([...all, { ...rest, hash: auditHash(rest) }], store.auditChainHeads()).problems).toEqual([
      { entityId: "organization", sequenceNo: 2, problem: "repeats sequence number 2" },
    ]);
    const swapped = all.map((a) => (a.scopeEntityId === undefined && a.sequenceNo >= 3 ? { ...a, sequenceNo: 7 - a.sequenceNo } : a));
    expect(verifyAuditChains(swapped, store.auditChainHeads()).ok).toBe(false);
    expect(verifyAuditChains(rechainAudit(swapped), store.auditChainHeads()).problems).toEqual([
      { entityId: "organization", sequenceNo: 4, problem: "does not match the chain head's hash" },
    ]);
    const edited = rechainAudit(all.map((a) => (a === entry(all, undefined, 2) ? { ...a, newValue: { code: "T9", name: "Tax 9" } } : a)));
    expect(verifyAuditChains(edited, store.auditChainHeads()).problems).toEqual([
      { entityId: "organization", sequenceNo: 4, problem: "does not match the chain head's hash" },
    ]);
  });
});
