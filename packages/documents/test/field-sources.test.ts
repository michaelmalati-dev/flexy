// Coding without typing (documents design; DIM-5, AI-1, AI-2, AI-5): sources in
// order, each filled field with its source and what stands behind it, a
// suggestion a person changes counted as a miss at approval, accuracy by
// source, model version, party and field, and "always for this supplier"
// showing its reach before it spreads.

import { describe, expect, it, vi } from "vitest";
import { CommandEngine } from "@flexy/ledger";
import { CodingService, fieldLabel, type DocumentResult, type DraftLineInput } from "../src";
import { A, BOT, CONTROLLER, DEPT, MICHAEL, NOV, OPS_DEPT, SALES_DEPT, US } from "../../ledger/test/fixtures";
import { AP, BOTH, PAPERCO, WIDGET, world } from "./world";

const SUPPLIER2 = "party-supplier2";

function saved(r: DocumentResult): Extract<DocumentResult, { status: "saved" }> {
  if (r.status !== "saved") throw new Error(`expected saved, got ${JSON.stringify(r, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return r;
}
function codes(r: DocumentResult | { status: string; errors?: { code: string }[] }): string[] {
  return r.status === "refused" ? (r.errors ?? []).map((e) => e.code) : [];
}

async function coded() {
  const w = await world();
  w.store.addPrincipal({ id: "p-chart", kind: "person", name: "Chart keeper", roles: ["manage_chart", "manage_parties"] });
  const must = async (r: Promise<{ status: string }>) => { const x = await r; if (x.status !== "done") throw new Error(JSON.stringify(x)); };
  // Account defaults: Rent's department is Operations in the US entity, Sales elsewhere. Michael's own is Sales.
  await must(w.cmd({ type: "dimensionDefaults.set", accountId: A.rent, values: { [DEPT]: SALES_DEPT } }));
  await must(w.cmd({ type: "dimensionDefaults.set", accountId: A.rent, entityId: US, values: { [DEPT]: OPS_DEPT } }));
  await must(w.cmd({ type: "dimensionDefaults.set", principalId: MICHAEL, values: { [DEPT]: SALES_DEPT } }));
  // A supplier whose role defaults a department.
  await must(w.cmd({ type: "party.create", party: { id: SUPPLIER2, name: "Office Depot", roles: [
    { role: "supplier", controlAccountId: AP, termsDays: 30, defaultDimensions: { [DEPT]: OPS_DEPT } },
  ] } }));
  const coding = new CodingService(w.docs, w.service, new CommandEngine(w.store));
  const bill = (partyId: string, lines: DraftLineInput[], extra: object = {}) =>
    w.draft("invoice", "purchase", { header: { entityId: US, partyId, documentDate: "2026-12-03" }, lines, ...extra });
  return { ...w, coding, bill };
}

describe("where a value comes from, in order (DIM-5)", () => {
  it("an account: entered, then the item, then the party, then history, then an AI suggestion", async () => {
    const w = await coded();
    const ai = { field: "accountId", value: A.software, reason: "Invoice says 'annual licence'", sourceText: "Annual licence renewal", modelVersion: "capture-2026-11" };
    const d = saved(await w.bill(PAPERCO, [
      { accountId: A.rent, description: "Typed", unitPrice: "10.00", dimensions: { [DEPT]: OPS_DEPT } },
      { itemId: WIDGET, quantity: "10", aiSuggestions: [ai] },
      { description: "No item", unitPrice: "5.00", aiSuggestions: [ai] },
    ]));
    const [typed, fromItem, fromParty] = d.current.lines;
    expect(typed!.sources).toMatchObject({ accountId: "entered", [`dimensions.${DEPT}`]: "entered" });
    expect(Object.keys(typed!.suggestions ?? {})).toEqual(["taxCode"]);
    expect(fromItem!.sources).toMatchObject({ accountId: "item", unitPrice: "item", description: "item" });
    expect(fromParty!.sources).toMatchObject({ accountId: "party", taxCode: "party" });
    // The AI fills nothing another source filled.
    expect(Object.values(fromParty!.suggestions!).map((x) => x.source)).not.toContain("ai");
    // Northwind has no default account and no history: the AI suggestion fills it, with its reason, text and model.
    const n = saved(await w.bill(BOTH, [{ description: "No item", unitPrice: "5.00", aiSuggestions: [ai] }]));
    const line = n.current.lines[0]!;
    expect(line.accountId).toBe(A.software);
    expect(line.sources.accountId).toBe("ai");
    expect(line.suggestions!.accountId).toMatchObject({ source: "ai", value: A.software, reason: ai.reason, sourceText: ai.sourceText, modelVersion: ai.modelVersion });
    expect(fieldLabel("invoice", "purchase", line, "accountId")).toBe("Invoice says 'annual licence'");
    // A later save that leaves the field out keeps the AI's value and its record: the agent sends its suggestions once.
    const resaved = saved(await w.service.saveDraft({ documentId: n.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" }, lines: [{ lineId: line.lineId, description: "No item", unitPrice: "5.00" }] }));
    expect(resaved.current.lines[0]).toMatchObject({ accountId: A.software, sources: { accountId: "ai" }, suggestions: { accountId: { id: line.suggestions!.accountId!.id } } });
    expect(fieldLabel("invoice", "purchase", fromItem!, "accountId")).toBe("From item");
    expect(fieldLabel("invoice", "purchase", fromParty!, "accountId")).toBe("Party default");
    expect(fieldLabel("invoice", "purchase", typed!, "accountId")).toBeUndefined();
  });

  it("a dimension: entered, the party's, the account's for this entity, for every entity, then the person's; never one the account doesn't allow", async () => {
    const w = await coded();
    const fromParty = saved(await w.bill(SUPPLIER2, [{ accountId: A.rent, unitPrice: "1.00" }])).current.lines[0]!;
    expect([fromParty.dimensions[DEPT], fromParty.sources[`dimensions.${DEPT}`]]).toEqual([OPS_DEPT, "party"]);
    const d = saved(await w.bill(PAPERCO, [
      { accountId: A.rent, unitPrice: "1.00" }, { accountId: A.supplies, unitPrice: "1.00" }, { accountId: A.usOnly, unitPrice: "1.00" },
      { accountId: A.rent, unitPrice: "1.00", dimensions: { [DEPT]: SALES_DEPT } },
    ]));
    const [rent, supplies, usOnly, typed] = d.current.lines;
    expect([rent!.dimensions[DEPT], rent!.sources[`dimensions.${DEPT}`]]).toEqual([OPS_DEPT, "account"]);
    expect(fieldLabel("invoice", "purchase", rent!, `dimensions.${DEPT}`)).toBe("Account default");
    expect([supplies!.dimensions[DEPT], supplies!.sources[`dimensions.${DEPT}`]]).toEqual([SALES_DEPT, "user"]);
    expect(usOnly!.dimensions).toEqual({});
    expect([typed!.dimensions[DEPT], typed!.sources[`dimensions.${DEPT}`]]).toEqual([SALES_DEPT, "entered"]);
    // In the UK entity, Rent's default for every entity applies.
    const uk = saved(await w.draft("invoice", "purchase", { header: { entityId: "entity-uk", partyId: PAPERCO, documentDate: "2026-12-03", currency: "GBP" }, lines: [{ accountId: A.rent, unitPrice: "1.00" }] }));
    expect(uk.current.lines[0]!.dimensions[DEPT]).toBe(SALES_DEPT);
    // The bill approves: every default is one the posting takes.
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
  });

  it("this party's history: the account its most recent bills used on the same line, with how many agree", async () => {
    const w = await coded();
    for (const day of ["01", "02", "03"]) {
      const b = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: `2026-12-${day}` }, lines: [{ accountId: A.software, unitPrice: "9.00" }] }));
      saved(await w.service.approve(b.documentId, 1, MICHAEL));
    }
    const next = saved(await w.bill(BOTH, [{ unitPrice: "9.00" }])).current.lines[0]!;
    expect([next.accountId, next.sources.accountId, next.suggestions!.accountId!.agreeing]).toEqual([A.software, "history", 3]);
    expect(fieldLabel("invoice", "purchase", next, "accountId")).toBe("Same as the last 3 bills");
    // A later bill on another account: the most recent stands alone.
    const other = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-04" }, lines: [{ accountId: A.supplies, unitPrice: "9.00" }] }));
    saved(await w.service.approve(other.documentId, 1, MICHAEL));
    const after = saved(await w.bill(BOTH, [{ unitPrice: "9.00" }])).current.lines[0]!;
    expect([after.accountId, after.suggestions!.accountId!.agreeing]).toEqual([A.supplies, 1]);
    expect(fieldLabel("invoice", "purchase", after, "accountId")).toBe("Same as the last bill");
  });

  it("reads only that party's documents: each save doesn't go through every earlier document (#131's timeout)", async () => {
    const w = await coded();
    for (let i = 0; i < 40; i++) {
      const b = saved(await w.draft("invoice", "purchase", { lines: [{ accountId: A.supplies, unitPrice: "1.00" }] }));
      saved(await w.service.approve(b.documentId, 1, MICHAEL));
    }
    const one = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" }, lines: [{ accountId: A.software, unitPrice: "9.00" }] }));
    saved(await w.service.approve(one.documentId, 1, MICHAEL));
    const reads = vi.spyOn(w.store, "documentStateOf");
    const history = await w.docs.partyHistory({ entityId: US, partyId: BOTH, kind: "invoice", direction: "purchase", limit: 5 });
    expect(history.map((v) => v.documentId)).toEqual([one.documentId]);
    // PaperCo's 40 bills aren't read to find Northwind's one.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("a bill corrected to another party is in that party's history, and no longer in the first's", async () => {
    const w = await coded();
    const header = { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" };
    const b = saved(await w.draft("invoice", "purchase", { header, lines: [{ accountId: A.software, unitPrice: "9.00" }] }));
    saved(await w.service.approve(b.documentId, 1, MICHAEL));
    // The correction's version is saved by the posting's commit, in the ledger store.
    saved(await w.service.correct({ documentId: b.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { ...header, partyId: BOTH }, lines: [{ accountId: A.software, unitPrice: "9.00" }] }));
    const of = (partyId: string) => w.docs.partyHistory({ entityId: US, partyId, kind: "invoice", direction: "purchase", limit: 5 });
    expect((await of(BOTH)).map((v) => [v.documentId, v.version])).toEqual([[b.documentId, 2]]);
    expect(await of(PAPERCO)).toEqual([]);
  });

  it("a bank rule's or template's values count as entered, with it named", async () => {
    const w = await coded();
    const d = saved(await w.bill(BOTH, [{ accountId: A.supplies, unitPrice: "3.00", origin: { kind: "rule", id: "rule-7", version: 2 } }]));
    const line = d.current.lines[0]!;
    expect(line.sources.accountId).toBe("entered");
    expect(line.suggestions!.accountId).toMatchObject({ source: "rule", ruleId: "rule-7", version: 2, value: A.supplies });
    expect(fieldLabel("invoice", "purchase", line, "accountId")).toBe("Bank rule rule-7");
    const t = saved(await w.bill(BOTH, [{ accountId: A.supplies, unitPrice: "3.00", origin: { kind: "template", id: "tpl-1" } }])).current.lines[0]!;
    expect(fieldLabel("invoice", "purchase", t, "accountId")).toBe("Template tpl-1");
    // Its values are measured like any suggestion, by rule.
    saved(await w.service.approve(d.documentId, 1, MICHAEL));
    expect((await w.coding.accuracy({ by: ["source", "ruleId"] })).filter((r) => r.source === "rule")).toEqual([
      { source: "rule", ruleId: "rule-7", suggested: 2, kept: 2, changed: 0, accuracyBasisPoints: 10000 },
    ]);
  });

  it("refuses an AI suggestion with no reason or model, and skips one the ledger can't take", async () => {
    const w = await coded();
    const bad = await w.bill(BOTH, [{ unitPrice: "1.00", aiSuggestions: [{ field: "accountId", value: A.software, reason: "", modelVersion: "m1" }] }]);
    expect(codes(bad)).toEqual(["SUGGESTION_INVALID"]);
    expect(codes(await w.bill(BOTH, [{ unitPrice: "1.00", aiSuggestions: [{ field: "amount", value: "1", reason: "x", modelVersion: "m1" }] }]))).toEqual(["SUGGESTION_INVALID"]);
    expect(codes(await w.bill(BOTH, [{ unitPrice: "1.00", origin: { kind: "script", id: "x" } as never }]))).toEqual(["SUGGESTION_INVALID"]);
    // A control account, or one that doesn't exist, is never suggested: the field stays blank.
    const skipped = saved(await w.bill(BOTH, [{ unitPrice: "1.00", aiSuggestions: [
      { field: "accountId", value: AP, reason: "Looks like payables", modelVersion: "m1" },
      { field: `dimensions.${DEPT}`, value: "dept-nope", reason: "x", modelVersion: "m1" },
    ] }]));
    expect(skipped.current.lines[0]!.accountId).toBeUndefined();
    expect(skipped.current.lines[0]!.dimensions[DEPT]).toBe(SALES_DEPT);
  });
});

describe("each field remembers its source, and a changed suggestion is a measured miss (AI-1)", () => {
  it("a suggestion sent back unchanged stays one; one a person changes counts as changed at approval", async () => {
    const w = await coded();
    const first = saved(await w.bill(PAPERCO, [{ description: "Paper", unitPrice: "10.00" }]));
    const line = first.current.lines[0]!;
    expect(line.sources.accountId).toBe("party");
    const id = line.suggestions!.accountId!.id;
    // The screen sends every value back as it was: nothing changes.
    const again = saved(await w.service.saveDraft({ documentId: first.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" },
      lines: [{ lineId: line.lineId, accountId: line.accountId, description: "Paper", unitPrice: "10.00", taxCode: line.taxCode, dimensions: line.dimensions }] }));
    expect(again.current.lines[0]!.sources).toEqual(line.sources);
    expect(again.current.lines[0]!.suggestions!.accountId!.id).toBe(id);
    // The person picks another account.
    const changed = saved(await w.service.saveDraft({ documentId: first.documentId, expectedVersion: 2, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" },
      lines: [{ lineId: line.lineId, accountId: A.software, description: "Paper", unitPrice: "10.00", taxCode: line.taxCode, dimensions: line.dimensions }] }));
    expect(changed.current.lines[0]!.sources.accountId).toBe("entered");
    expect(changed.current.lines[0]!.suggestions!.accountId).toMatchObject({ id, source: "party", value: A.supplies });
    // A second bill whose party default is kept.
    const kept = saved(await w.bill(PAPERCO, [{ description: "Toner", unitPrice: "20.00" }]));
    expect(await w.coding.accuracy()).toEqual([]);
    saved(await w.service.approve(first.documentId, 3, MICHAEL));
    saved(await w.service.approve(kept.documentId, 1, MICHAEL));

    // Done when a changed suggestion shows in the accuracy count.
    expect(await w.coding.accuracy({ by: ["source", "field"] })).toEqual([
      { source: "party", field: "accountId", suggested: 2, kept: 1, changed: 1, accuracyBasisPoints: 5000 },
      { source: "party", field: "taxCode", suggested: 2, kept: 2, changed: 0, accuracyBasisPoints: 10000 },
      { source: "user", field: `dimensions.${DEPT}`, suggested: 2, kept: 2, changed: 0, accuracyBasisPoints: 10000 },
    ]);
    expect(await w.coding.accuracy({ partyId: PAPERCO, by: ["partyId"] })).toEqual([
      { partyId: PAPERCO, suggested: 6, kept: 5, changed: 1, accuracyBasisPoints: 8333 },
    ]);
  });

  it("lines keep their suggestions when reordered by ID; an ID not on the version is refused", async () => {
    const w = await coded();
    const d = saved(await w.bill(BOTH, [{ accountId: A.supplies, unitPrice: "1.00", origin: { kind: "rule", id: "r1" } }, { accountId: A.software, unitPrice: "2.00" }]));
    const [a, b] = d.current.lines;
    const header = { entityId: US, partyId: BOTH, documentDate: "2026-12-03" };
    const swapped = saved(await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL, header,
      lines: [{ lineId: b!.lineId, accountId: A.software, unitPrice: "2.00" }, { lineId: a!.lineId, accountId: A.supplies, unitPrice: "1.00" }] }));
    expect(swapped.current.lines.map((l) => [l.lineId, l.suggestions?.accountId?.ruleId])).toEqual([[b!.lineId, undefined], [a!.lineId, "r1"]]);
    const bad = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 2, kind: "invoice", direction: "purchase", principalId: MICHAEL, header,
      lines: [{ lineId: "not-a-line", accountId: A.software, unitPrice: "2.00" }] });
    expect(codes(bad)).toEqual(["LINE_UNKNOWN"]);
  });

  it("counts only approvals that posted: not a refused one, an agent's until a person releases it, and each suggestion once, at its latest", async () => {
    const w = await coded();
    // Dated in November, which is closed: refused, and nothing counts.
    const nov = saved(await w.draft("invoice", "purchase", { header: { entityId: US, partyId: PAPERCO, documentDate: "2026-11-20" }, lines: [{ description: "Paper", unitPrice: "10.00" }] }));
    expect(codes(await w.service.approve(nov.documentId, 1, MICHAEL))).toEqual(["PERIOD_CLOSED"]);
    expect(await w.coding.accuracy()).toEqual([]);
    expect(NOV).toBeDefined();
    // An agent's approval is a proposal: it counts once a person releases it.
    const d = saved(await w.bill(PAPERCO, [{ description: "Paper", unitPrice: "10.00" }]));
    const proposed = await w.service.approve(d.documentId, 1, BOT);
    if (proposed.status !== "proposed") throw new Error(JSON.stringify(proposed));
    expect(await w.coding.accuracy()).toEqual([]);
    expect((await w.engine.approve(proposed.proposalId, CONTROLLER)).status).toBe("posted");
    expect(await w.coding.accuracy()).toEqual([{ source: "party", suggested: 2, kept: 2, changed: 0, accuracyBasisPoints: 10000 }, { source: "user", suggested: 1, kept: 1, changed: 0, accuracyBasisPoints: 10000 }]);
    // Unapproved, the account changed, approved again: the suggestion counts once, as changed.
    saved(await w.service.unapprove(d.documentId, 1, MICHAEL));
    const line = (await w.docs.loadVersion(d.documentId, 1))!.lines[0]!;
    saved(await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
      header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03" },
      lines: [{ lineId: line.lineId, accountId: A.software, description: "Paper", unitPrice: "10.00", taxCode: line.taxCode, dimensions: line.dimensions }] }));
    saved(await w.service.approve(d.documentId, 2, MICHAEL));
    expect(await w.coding.accuracy({ by: ["source", "field"] })).toEqual([
      { source: "party", field: "accountId", suggested: 1, kept: 0, changed: 1, accuracyBasisPoints: 0 },
      { source: "party", field: "taxCode", suggested: 1, kept: 1, changed: 0, accuracyBasisPoints: 10000 },
      { source: "user", field: `dimensions.${DEPT}`, suggested: 1, kept: 1, changed: 0, accuracyBasisPoints: 10000 },
    ]);
  });

  it("reports by model version", async () => {
    const w = await coded();
    const ai = (modelVersion: string) => ({ field: "accountId", value: A.software, reason: "Software vendor", modelVersion });
    // All three drafted before any is approved, so no history stands ahead of the AI.
    const drafts = [];
    for (const [m, account] of [["m1", A.software], ["m1", A.supplies], ["m2", A.software]] as const) {
      const d = saved(await w.bill(BOTH, [{ unitPrice: "1.00", aiSuggestions: [ai(m)], dimensions: { [DEPT]: OPS_DEPT } }]));
      const l = d.current.lines[0]!;
      drafts.push(account === A.software ? d : saved(await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "purchase", principalId: MICHAEL,
        header: { entityId: US, partyId: BOTH, documentDate: "2026-12-03" }, lines: [{ lineId: l.lineId, accountId: account, unitPrice: "1.00", dimensions: l.dimensions }] })));
    }
    for (const d of drafts) saved(await w.service.approve(d.documentId, d.version, MICHAEL));
    expect((await w.coding.accuracy({ by: ["source", "modelVersion"] })).filter((r) => r.source === "ai")).toEqual([
      { source: "ai", modelVersion: "m1", suggested: 2, kept: 1, changed: 1, accuracyBasisPoints: 5000 },
      { source: "ai", modelVersion: "m2", suggested: 1, kept: 1, changed: 0, accuracyBasisPoints: 10000 },
    ]);
  });
});

describe("always for this supplier (AI-5)", () => {
  it("shows the default and every open draft it would recode, then makes exactly that change", async () => {
    const w = await coded();
    const open = saved(await w.bill(PAPERCO, [{ description: "From default", unitPrice: "1.00" }, { accountId: A.rent, description: "Typed", unitPrice: "2.00" }]));
    const done = saved(await w.bill(PAPERCO, [{ description: "Approved", unitPrice: "1.00" }]));
    saved(await w.service.approve(done.documentId, 1, MICHAEL));
    saved(await w.bill(BOTH, [{ accountId: A.supplies, unitPrice: "1.00" }]));
    const req = { principalId: "p-chart", partyId: PAPERCO, role: "supplier" as const, field: "accountId" as const, value: A.software };
    const preview = await w.coding.previewAlways(req);
    if (preview.status !== "preview") throw new Error(JSON.stringify(preview));
    // The typed line, the approved bill and another supplier's draft don't change.
    expect(preview).toMatchObject({
      from: A.supplies, to: A.software, templates: [],
      drafts: [{ documentId: open.documentId, version: 1, lines: [{ lineNo: 1, from: A.supplies, to: A.software }] }],
    });
    expect(preview.drafts).toHaveLength(1);

    const applied = await w.coding.applyAlways({ ...req, key: "always-1", preview });
    expect(applied).toMatchObject({ status: "done", default: { from: A.supplies, to: A.software }, drafts: [{ documentId: open.documentId, status: "saved", version: 2 }] });
    expect((await w.store.setup()).party(PAPERCO)!.roles[0]!.defaultAccountId).toBe(A.software);
    const v2 = (await w.docs.loadVersion(open.documentId, 2))!;
    expect(v2.lines.map((l) => [l.accountId, l.sources.accountId])).toEqual([[A.software, "entered"], [A.rent, "entered"]]);
    // The default it replaced was a miss: it counts as changed at approval.
    saved(await w.service.approve(open.documentId, 2, MICHAEL));
    expect((await w.coding.accuracy({ by: ["source", "field"] })).find((r) => r.source === "party" && r.field === "accountId"))
      .toMatchObject({ suggested: 2, kept: 1, changed: 1 });
    // New bills start from the new default.
    expect(saved(await w.bill(PAPERCO, [{ unitPrice: "1.00" }])).current.lines[0]!.accountId).toBe(A.software);
  });

  it("is refused when anything moved since the preview, and for an AI agent", async () => {
    const w = await coded();
    const open = saved(await w.bill(PAPERCO, [{ description: "From default", unitPrice: "1.00" }]));
    const req = { principalId: "p-chart", partyId: PAPERCO, role: "supplier" as const, field: `dimensions.${DEPT}` as const, value: OPS_DEPT };
    const preview = await w.coding.previewAlways(req);
    if (preview.status !== "preview") throw new Error(JSON.stringify(preview));
    expect(preview.drafts[0]!.lines).toEqual([{ lineNo: 1, lineId: open.current.lines[0]!.lineId, from: SALES_DEPT, to: OPS_DEPT }]);
    saved(await w.bill(PAPERCO, [{ description: "Another", unitPrice: "1.00" }]));
    expect(codes(await w.coding.applyAlways({ ...req, key: "k1", preview }))).toEqual(["PREVIEW_STALE"]);
    const fresh = await w.coding.previewAlways(req);
    if (fresh.status !== "preview") throw new Error(JSON.stringify(fresh));
    expect(codes(await w.coding.applyAlways({ ...req, principalId: BOT, key: "k2", preview: fresh }))).toEqual(["AI_PROPOSE_ONLY"]);
    expect(codes(await w.coding.previewAlways({ ...req, value: A.cash }))).toEqual(["VALUE_INVALID"]);
    expect(codes(await w.coding.previewAlways({ ...req, field: "accountId", value: AP }))).toEqual(["VALUE_INVALID"]);
    expect(codes(await w.coding.previewAlways({ ...req, role: "customer" }))).toEqual(["PARTY_ROLE_MISSING"]);
  });
});
