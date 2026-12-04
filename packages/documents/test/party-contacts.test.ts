// DOC-25: parties hold contact people with roles, billing and shipping
// addresses, and default recipients per document type. Documents carry a
// copy of the addresses they were issued with.

import { describe, expect, it } from "vitest";
import { recipientsFor, type CommandResult, type PartyAddress, type PartyContact, type SetupCommand } from "@flexy/ledger";
import { MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, world } from "./world";

const JO: PartyContact = { id: "contact-jo", name: "Jo Park", email: "jo@acme.example", phone: "+1 (918) 555-0100", roles: ["primary", "billing"] };
const SAM: PartyContact = { id: "contact-sam", name: "Sam Ortiz", email: "sam@acme.example", roles: ["purchasing"] };
const HQ: PartyAddress = { id: "addr-hq", kind: "billing", lines: ["1 Main St", "Suite 400"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US" };
const DOCK: PartyAddress = { id: "addr-dock", kind: "shipping", label: "Dock", lines: ["9 Port Rd"], city: "Houston", region: "TX", postalCode: "77002", country: "US", isDefault: true };
const YARD: PartyAddress = { id: "addr-yard", kind: "shipping", label: "Yard", lines: ["77 Rig Ln"], city: "Midland", region: "TX", postalCode: "79701", country: "US" };

const update = (changes: Extract<SetupCommand, { type: "party.update" }>["changes"], partyId = ACME): SetupCommand => ({ type: "party.update", partyId, changes });
const codes = (r: CommandResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const fields = (r: CommandResult) => (r.status === "refused" ? r.errors.map((e) => e.field) : []);
const postal = ({ lines, city, region, postalCode, country }: PartyAddress) => ({ lines, city, region, postalCode, country });

async function withDetails() {
  const w = await world();
  const r = await w.cmd(update({ contacts: [JO, SAM], addresses: [HQ, DOCK, YARD], defaultRecipients: { invoice: [JO.id], statement: [JO.id, SAM.id] } }));
  expect(r).toMatchObject({ status: "done" });
  return w;
}

describe("Party contacts and addresses (DOC-25)", () => {
  it("a party holds contacts with roles, addresses and default recipients", async () => {
    const w = await withDetails();
    const p = (await w.store.setup()).party(ACME)!;
    expect(p.version).toBe(2);
    expect(p.contacts).toEqual([JO, SAM]);
    expect(p.addresses).toEqual([{ ...HQ, isDefault: true }, DOCK, { ...YARD, isDefault: false }]);
    expect(p.defaultRecipients).toEqual({ invoice: [JO.id], statement: [JO.id, SAM.id] });
    expect(recipientsFor(p, "statement").map((c) => c.email)).toEqual(["jo@acme.example", "sam@acme.example"]);
    expect(recipientsFor(p, "remittance_advice")).toEqual([]);
  });

  it("a new party can be created with them, and one without them has empty lists", async () => {
    const w = await world();
    const r = await w.cmd({ type: "party.create", party: { id: "party-new", name: "Newco", roles: [], contacts: [JO], addresses: [YARD], defaultRecipients: { quote: [JO.id] } } });
    expect(r).toMatchObject({ status: "done" });
    const s = await w.store.setup();
    // The only shipping address is the default.
    expect(s.party("party-new")).toMatchObject({ contacts: [JO], addresses: [{ ...YARD, isDefault: true }], defaultRecipients: { quote: [JO.id] } });
    await w.cmd({ type: "party.create", party: { id: "party-bare", name: "Bare", roles: [] } });
    expect((await w.store.setup()).party("party-bare")).toMatchObject({ contacts: [], addresses: [], defaultRecipients: {} });
  });

  it("every change names its actor and is audited with old and new values; a retry replays", async () => {
    const w = await world();
    const first = await w.cmd(update({ contacts: [JO] }));
    const command = update({ contacts: [JO, SAM] });
    const commands = new (await import("@flexy/ledger")).CommandEngine(w.store);
    const a = await commands.execute({ key: "add-sam", principalId: MICHAEL, command });
    const b = await commands.execute({ key: "add-sam", principalId: MICHAEL, command });
    expect(a).toMatchObject({ status: "done", replay: false });
    expect(b).toMatchObject({ status: "done", replay: true, auditId: (a as { auditId: string }).auditId });
    expect((await w.store.setup()).party(ACME)!.version).toBe(3);
    const entry = w.store.allAuditEntries().find((e) => e.id === (a as { auditId: string }).auditId)!;
    expect(entry).toMatchObject({ principalId: MICHAEL, command: "party.update", targetId: ACME, oldValue: { contacts: [JO] }, newValue: { contacts: [JO, SAM] } });
    expect(first.status).toBe("done");
    expect(await commands.execute({ key: "x", principalId: "nobody", command })).toMatchObject({ status: "refused", errors: [{ code: "PRINCIPAL_UNKNOWN" }] });
  });

  it("refuses bad contacts with coded errors", async () => {
    const w = await world();
    const bad = async (contacts: unknown) => w.cmd(update({ contacts: contacts as PartyContact[] }));
    let r = await bad([{ ...JO, email: "not-an-email" }]);
    expect(codes(r)).toEqual(["EMAIL_INVALID"]);
    expect(fields(r)).toEqual(["contacts[0].email"]);
    expect(codes(await bad([{ ...JO, email: "a@b" }]))).toEqual(["EMAIL_INVALID"]);
    expect(codes(await bad([{ ...JO, phone: "call me" }]))).toEqual(["PHONE_INVALID"]);
    expect(codes(await bad([{ ...JO, name: "  " }]))).toEqual(["CONTACT_INVALID"]);
    expect(codes(await bad([{ ...JO, roles: ["boss"] }]))).toEqual(["CONTACT_INVALID"]);
    expect(codes(await bad([{ ...JO, roles: ["billing", "billing"] }]))).toEqual(["CONTACT_INVALID"]);
    r = await bad([JO, { ...SAM, id: JO.id }]);
    expect(codes(r)).toEqual(["CONTACT_INVALID"]);
    expect(fields(r)).toEqual(["contacts[1].id"]);
    expect(codes(await bad([{ ...JO, id: "" }]))).toEqual(["CONTACT_INVALID"]);
    expect(codes(await bad("jo"))).toEqual(["CONTACT_INVALID"]);
    // Nothing was saved.
    expect((await w.store.setup()).party(ACME)!.version).toBe(1);
  });

  it("refuses bad addresses with coded errors", async () => {
    const w = await world();
    const bad = async (addresses: unknown) => w.cmd(update({ addresses: addresses as PartyAddress[] }));
    let r = await bad([{ ...HQ, country: "ZZ" }]);
    expect(codes(r)).toEqual(["COUNTRY_UNKNOWN"]);
    expect(fields(r)).toEqual(["addresses[0].country"]);
    expect(codes(await bad([{ ...HQ, country: "USA" }]))).toEqual(["COUNTRY_UNKNOWN"]);
    expect(codes(await bad([{ ...HQ, country: undefined }]))).toEqual(["COUNTRY_UNKNOWN"]);
    expect(codes(await bad([{ ...HQ, lines: [] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, lines: ["a", "b", "c", "d", "e"] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, lines: ["  "] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, kind: "home" }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([HQ, { ...HQ, id: "addr-hq2" }]))).toEqual(["ADDRESS_INVALID"]); // one billing address
    r = await bad([DOCK, { ...YARD, isDefault: true }]);
    expect(codes(r)).toEqual(["ADDRESS_INVALID"]); // one default shipping address
    expect(codes(await bad([DOCK, { ...YARD, id: DOCK.id }]))).toEqual(["ADDRESS_INVALID"]);
  });

  it("tidies what it stores: a lower-case country, spaces, and the first shipping address as the default", async () => {
    const w = await world();
    const r = await w.cmd(update({
      contacts: [{ ...JO, name: " Jo Park ", email: " Jo@Acme.example " }],
      addresses: [{ ...DOCK, isDefault: undefined, country: "us", city: " Houston " }, YARD],
    }));
    expect(r.status).toBe("done");
    const p = (await w.store.setup()).party(ACME)!;
    expect(p.contacts![0]).toMatchObject({ name: "Jo Park", email: "Jo@Acme.example" });
    expect(p.addresses).toEqual([{ ...DOCK, isDefault: true }, { ...YARD, isDefault: false }]);
  });

  it("a default recipient is one of the party's contacts, with an email", async () => {
    const w = await world();
    const noEmail = { id: "contact-pat", name: "Pat", roles: [] };
    let r = await w.cmd(update({ contacts: [JO], defaultRecipients: { invoice: ["contact-ghost"] } }));
    expect(codes(r)).toEqual(["RECIPIENT_UNKNOWN"]);
    expect(fields(r)).toEqual(["defaultRecipients.invoice"]);
    expect(codes(await w.cmd(update({ contacts: [JO, noEmail], defaultRecipients: { invoice: [noEmail.id] } })))).toEqual(["RECIPIENT_NO_EMAIL"]);
    expect(codes(await w.cmd(update({ contacts: [JO], defaultRecipients: { payslip: [JO.id] } as never })))).toEqual(["RECIPIENT_INVALID"]);
    expect(codes(await w.cmd(update({ contacts: [JO], defaultRecipients: { invoice: [JO.id, JO.id] } })))).toEqual(["RECIPIENT_INVALID"]);
    expect((await w.cmd(update({ contacts: [JO, SAM], defaultRecipients: { invoice: [SAM.id] } }))).status).toBe("done");
    // Removing a contact who still receives invoices is refused until the recipients change too.
    r = await w.cmd(update({ contacts: [JO] }));
    expect(codes(r)).toEqual(["RECIPIENT_UNKNOWN"]);
    expect((await w.cmd(update({ contacts: [JO], defaultRecipients: {} }))).status).toBe("done");
    expect((await w.store.setup()).party(ACME)).toMatchObject({ contacts: [JO], defaultRecipients: {} });
  });
});

describe("Addresses on documents (DOC-25)", () => {
  it("a sales document takes bill-to and ship-to from the customer, and says so", async () => {
    const w = await withDetails();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect(d.current.header.billTo).toEqual(postal(HQ));
    expect(d.current.header.shipTo).toEqual(postal(DOCK));
    expect(d.current.header.sources).toEqual({ billTo: "party", shipTo: "party" });
    expect(d.current.header.supplierAddress).toBeUndefined();
  });

  it("another of the customer's shipping addresses can be chosen, or an address typed", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "1" }];
    const a = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: YARD.id }, lines });
    if (a.status !== "saved") throw new Error(JSON.stringify(a));
    expect(a.current.header.shipTo).toEqual(postal(YARD));
    expect(a.current.header.sources).toMatchObject({ shipTo: "party" });
    const typed = { lines: ["5 Elm St"], city: "Calgary", region: "AB", postalCode: "T2P 1J9", country: "ca" };
    const b = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipTo: typed, billTo: null }, lines });
    if (b.status !== "saved") throw new Error(JSON.stringify(b));
    expect(b.current.header.shipTo).toEqual({ ...typed, country: "CA" });
    expect(b.current.header.billTo).toBeUndefined();
    expect(b.current.header.sources).toEqual({ shipTo: "entered" });
  });

  it("refuses an unknown address choice, a bad typed address, and addresses where they don't belong", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "1" }];
    const save = (h: object, kind: "invoice" | "expense_claim" = "invoice", direction: "sales" | "purchase" = "sales") =>
      w.service.saveDraft({ kind, direction, principalId: MICHAEL, header: { ...header, ...h }, lines });
    expect(await save({ shipToAddressId: "addr-nowhere" })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_UNKNOWN", field: "shipToAddressId" }] });
    // The billing address isn't a shipping address.
    expect(await save({ shipToAddressId: HQ.id })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_UNKNOWN" }] });
    expect(await save({ shipToAddressId: YARD.id, shipTo: postal(DOCK) })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_INVALID", field: "shipToAddressId" }] });
    expect(await save({ shipTo: { lines: ["5 Elm St"], country: "XX" } })).toMatchObject({ status: "refused", errors: [{ code: "COUNTRY_UNKNOWN", field: "shipTo.country" }] });
    expect(await save({ billTo: { lines: [], country: "US" } })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_INVALID", field: "billTo.lines" }] });
    expect(await save({ supplierAddress: postal(HQ) })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_NOT_APPLICABLE", field: "supplierAddress" }] });
    expect(await save({ partyId: "party-ann", shipTo: postal(HQ) }, "expense_claim", "purchase")).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_NOT_APPLICABLE", field: "shipTo" }] });
  });

  it("a bill carries the supplier's address; where we receive is typed, never taken from the supplier", async () => {
    const w = await world();
    const office: PartyAddress = { id: "addr-pc", kind: "billing", lines: ["2 Mill Rd"], city: "Dayton", region: "OH", postalCode: "45402", country: "US" };
    const depot: PartyAddress = { id: "addr-pc-ship", kind: "shipping", lines: ["3 Depot Way"], city: "Dayton", region: "OH", country: "US" };
    expect((await w.cmd(update({ addresses: [office, depot] }, PAPERCO))).status).toBe("done");
    const d = await w.draft("invoice", "purchase");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect(d.current.header.supplierAddress).toEqual(postal(office));
    expect(d.current.header.shipTo).toBeUndefined();
    expect(d.current.header.billTo).toBeUndefined();
    expect(d.current.header.sources).toEqual({ supplierAddress: "party" });
    const ours = { lines: ["400 Warehouse Ave"], city: "Tulsa", region: "OK", postalCode: "74110", country: "US" };
    const po = await w.draft("order", "purchase", { header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03", shipTo: ours } });
    if (po.status !== "saved") throw new Error(JSON.stringify(po));
    expect(po.current.header).toMatchObject({ shipTo: ours, supplierAddress: postal(office), sources: { shipTo: "entered", supplierAddress: "party" } });
  });

  it("a document without addresses on the party simply has none", async () => {
    const w = await world();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect(d.current.header.shipTo).toBeUndefined();
    expect(d.current.header.sources).toBeUndefined();
    const t = await w.draft("quote", "sales", { header: { entityId: US, documentDate: "2026-12-03" } });
    expect(t.status).toBe("saved");
  });

  it("a draft follows the party until it is approved; an approved document never changes when the party does", async () => {
    const w = await withDetails();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    const moved = { ...DOCK, lines: ["1 New Port Rd"] };
    expect((await w.cmd(update({ addresses: [HQ, moved, YARD] }))).status).toBe("done");
    // The saved version is a copy: the party's edit didn't reach it.
    expect((await w.docs.loadVersion(d.documentId, 1))!.header.shipTo).toEqual(postal(DOCK));
    // Saving the draft again without an address picks up the party's address as it is now.
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    const again = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines });
    if (again.status !== "saved") throw new Error(JSON.stringify(again));
    expect(again.current.header.shipTo).toEqual(postal(moved));
    const approved = await w.service.approve(d.documentId, 2, MICHAEL);
    expect(approved.status).toBe("saved");

    // The customer moves again after the invoice is issued.
    expect((await w.cmd(update({ addresses: [{ ...HQ, lines: ["500 Tower Blvd"] }, { ...moved, city: "Galveston" }, YARD] }))).status).toBe("done");
    expect((await w.docs.loadVersion(d.documentId, 2))!.header).toMatchObject({ billTo: postal(HQ), shipTo: postal(moved) });
    // A correction that says nothing about addresses keeps the issued ones.
    const memo = await w.service.correct({ documentId: d.documentId, expectedVersion: 2, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, memo: "Thanks" }, lines });
    if (memo.status !== "saved") throw new Error(JSON.stringify(memo));
    expect(memo.current.header).toMatchObject({ memo: "Thanks", billTo: postal(HQ), shipTo: postal(moved), sources: { billTo: "party", shipTo: "party" } });
  });

  it("changing the ship-to on an approved invoice is a words-only correction: a new version, nothing posts", async () => {
    const w = await withDetails();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    await w.service.approve(d.documentId, 1, MICHAEL);
    const before = w.store.allJournals().length;
    const req = {
      documentId: d.documentId, expectedVersion: 1, kind: "invoice" as const, direction: "sales" as const, principalId: MICHAEL,
      header: { entityId: US, partyId: ACME, documentDate: "2026-12-03", shipToAddressId: YARD.id }, lines: [{ itemId: "item-consult", quantity: "3" }],
    };
    expect(await w.service.previewCorrection(req)).toMatchObject({ status: "preview", kind: "words", changes: [] });
    const c = await w.service.correct(req);
    if (c.status !== "saved") throw new Error(JSON.stringify(c));
    expect(c.version).toBe(2);
    expect(c.record.status).toBe("approved");
    expect(c.current.header.shipTo).toEqual(postal(YARD));
    expect(c.current.header.billTo).toEqual(postal(HQ));
    expect(w.store.allJournals().length).toBe(before);
    // The version it was issued with is still there, unchanged.
    expect((await w.docs.loadVersion(d.documentId, 1))!.header.shipTo).toEqual(postal(DOCK));
    // Clearing it is also words only.
    const cleared = await w.service.correct({ ...req, expectedVersion: 2, header: { entityId: US, partyId: ACME, documentDate: "2026-12-03", shipTo: null } });
    if (cleared.status !== "saved") throw new Error(JSON.stringify(cleared));
    expect(cleared.current.header.shipTo).toBeUndefined();
    expect(cleared.current.header.sources).toEqual({ billTo: "party" });
  });

  it("a correction that changes the customer takes the new customer's addresses", async () => {
    const w = await withDetails();
    const there: PartyAddress = { id: "addr-nw", kind: "shipping", lines: ["8 North Rd"], city: "Fargo", region: "ND", country: "US" };
    expect((await w.cmd(update({ addresses: [there] }, "party-both"))).status).toBe("done");
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    await w.service.approve(d.documentId, 1, MICHAEL);
    const c = await w.service.correct({
      documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL,
      header: { entityId: US, partyId: "party-both", documentDate: "2026-12-03" }, lines: [{ itemId: "item-consult", quantity: "3" }],
    });
    if (c.status !== "saved") throw new Error(JSON.stringify(c));
    expect(c.current.header.shipTo).toEqual(postal(there));
    expect(c.current.header.billTo).toBeUndefined();
  });
});
