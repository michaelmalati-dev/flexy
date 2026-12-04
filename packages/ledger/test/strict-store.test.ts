// The memory store's strict mode (#28 M6, LED-14). The Postgres store loads
// only what a CommitPlan lists; a strict memory store refuses to read
// anything else inside a commit. The shared fixtures are strict, so every
// engine and documents test also checks the engine's plans.

import { describe, expect, it } from "vitest";
import { InMemoryLedgerStore, type CommitPlan, type CommitTx } from "../src";
import { A, CONTROLLER, DEC, US, post, setup, simple } from "./fixtures";

const empty: CommitPlan = { entityIds: [], keys: [], journalIds: [] };

describe("strict memory store: commit reads only what the plan lists", () => {
  const reads: [string, (tx: CommitTx) => unknown][] = [
    ["a request key", (tx) => tx.findPosting("scope", "k")],
    ["a proposal's key", (tx) => tx.findProposalByKey("scope", "k")],
    ["an entity chain", (tx) => tx.chainHead(US)],
    ["a journal", (tx) => tx.journal("j-1")],
    ["a reversal flag", (tx) => tx.isReversed("j-1")],
    ["a command key", (tx) => tx.findCommand("scope", "k")],
    ["an audit chain", (tx) => tx.auditHead(undefined)],
    ["a document", (tx) => tx.documentState("d-1")],
    ["a number sequence", (tx) => tx.allocateNumber(US, "invoice")],
    ["an open item", (tx) => tx.openItem("i-1")],
    ["an item balance", (tx) => tx.itemBalance("i-1")],
    ["an item opening", (tx) => tx.itemOpening("i-1")],
    ["a settlement", (tx) => tx.settlement("s-1")],
    ["a release flag", (tx) => tx.isReleased("s-1")],
    ["a tax entry", (tx) => tx.taxEntryExists("e-1")],
    ["a tax entry's return", (tx) => tx.filedIn("e-1")],
    ["a tax entry's reports", (tx) => tx.reportedTo("e-1")],
    ["a tax return", (tx) => tx.taxReturn("r-1")],
  ];

  it.each(reads)("refuses to read %s the plan doesn't list", async (_name, read) => {
    const { store } = setup();
    await expect(store.commit(empty, read)).rejects.toThrow(/^Not in the commit plan/);
  });

  it("reads what the plan lists, and all of setup", async () => {
    const { store } = setup();
    const plan: CommitPlan = {
      entityIds: [US], keys: [{ keyScope: "scope", key: "k" }], journalIds: ["j-1"], auditScopes: [null],
      commandKey: { keyScope: "scope", key: "k" }, openItemIds: ["i-1"], settlementIds: ["s-1"], taxEntryIds: ["e-1"], taxReturnIds: ["r-1"],
    };
    await store.commit(plan, (tx) => {
      for (const [name, read] of reads) {
        if (name === "a document" || name === "a number sequence") continue;
        read(tx);
      }
      // Setup is never limited: Postgres loads all of it under the locks.
      expect(tx.account(A.cash)?.code).toBe("1000");
      expect(tx.principal(CONTROLLER)?.kind).toBe("person");
      expect(tx.periodStatus(US, DEC, "gl", tx.baseLayerId())).toBe("open");
    });
  });

  it("stays lenient unless asked: a plain store reads everything", async () => {
    const store = new InMemoryLedgerStore({ id: "o", name: "Plain", reportingCurrency: "USD" });
    await store.commit(empty, (tx) => {
      expect(tx.findPosting("scope", "k")).toBeUndefined();
      expect(tx.openItem("i-1")).toBeUndefined();
    });
  });

  it("fails a posting whose plan leaves out the entity it posts to", async () => {
    const { store, engine } = setup();
    const commit = store.commit.bind(store);
    store.commit = (plan, work) => commit({ ...plan, entityIds: [] }, work);
    await expect(engine.submit(post("k", [simple()]))).rejects.toThrow(/^Not in the commit plan: entity chain/);
    expect(store.allJournals()).toHaveLength(0);
  });
});
