// DOC-25: parties hold contact people with roles, billing and shipping
// addresses, and default recipients per document type. Documents carry a
// copy of the addresses they were issued with.

import { describe, expect, it } from "vitest";
import { CommandEngine, recipientsFor, type CommandResult, type PartyAddress, type PartyContact, type SetupCommand } from "@flexy/ledger";
import { MICHAEL, US } from "../../ledger/test/fixtures";
import { ACME, PAPERCO, world } from "./world";

const JO: PartyContact = { id: "00000000-0000-4000-8000-0000000000a1", name: "Jo Park", email: "jo@acme.example", phone: "+1 (918) 555-0100", roles: ["primary", "billing"] };
const SAM: PartyContact = { id: "00000000-0000-4000-8000-0000000000a2", name: "Sam Ortiz", email: "sam@acme.example", roles: ["purchasing"] };
const HQ: PartyAddress = { id: "00000000-0000-4000-8000-0000000000b1", kind: "billing", lines: ["1 Main St", "Suite 400"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US" };
const DOCK: PartyAddress = { id: "00000000-0000-4000-8000-0000000000b2", kind: "shipping", label: "Dock", lines: ["9 Port Rd"], city: "Houston", region: "TX", postalCode: "77002", country: "US", isDefault: true };
const YARD: PartyAddress = { id: "00000000-0000-4000-8000-0000000000b3", kind: "shipping", label: "Yard", lines: ["77 Rig Ln"], city: "Midland", region: "TX", postalCode: "79701", country: "US" };

type World = Awaited<ReturnType<typeof world>>;
/** A party.update built on the party's version as it is now, as an editor that just opened it would send. */
const update = async (w: World, changes: Extract<SetupCommand, { type: "party.update" }>["changes"], partyId = ACME): Promise<SetupCommand> =>
  ({ type: "party.update", partyId, expectedVersion: (await w.store.setup()).party(partyId)!.version, changes });
const codes = (r: CommandResult) => (r.status === "refused" ? r.errors.map((e) => e.code) : []);
const fields = (r: CommandResult) => (r.status === "refused" ? r.errors.map((e) => e.field) : []);
const postal = ({ lines, city, region, postalCode, country }: PartyAddress) => ({ lines, city, region, postalCode, country });

async function withDetails() {
  const w = await world();
  const r = await w.cmd(await update(w, { contacts: [JO, SAM], addresses: [HQ, DOCK, YARD], defaultRecipients: { invoice: [JO.id], statement: [JO.id, SAM.id] } }));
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
    const first = await w.cmd(await update(w, { contacts: [JO] }));
    const command = await update(w, { contacts: [JO, SAM] });
    const commands = new CommandEngine(w.store);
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
    const bad = async (contacts: unknown) => w.cmd(await update(w, { contacts: contacts as PartyContact[] }));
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
    const bad = async (addresses: unknown) => w.cmd(await update(w, { addresses: addresses as PartyAddress[] }));
    let r = await bad([{ ...HQ, country: "ZZ" }]);
    expect(codes(r)).toEqual(["COUNTRY_UNKNOWN"]);
    expect(fields(r)).toEqual(["addresses[0].country"]);
    expect(codes(await bad([{ ...HQ, country: "USA" }]))).toEqual(["COUNTRY_UNKNOWN"]);
    expect(codes(await bad([{ ...HQ, country: undefined }]))).toEqual(["COUNTRY_UNKNOWN"]);
    expect(codes(await bad([{ ...HQ, lines: [] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, lines: ["a", "b", "c", "d", "e"] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, lines: ["  "] }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([{ ...HQ, kind: "home" }]))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await bad([HQ, { ...HQ, id: "00000000-0000-4000-8000-0000000000b4" }]))).toEqual(["ADDRESS_INVALID"]); // one billing address
    r = await bad([DOCK, { ...YARD, isDefault: true }]);
    expect(codes(r)).toEqual(["ADDRESS_INVALID"]); // one default shipping address
    expect(codes(await bad([DOCK, { ...YARD, id: DOCK.id }]))).toEqual(["ADDRESS_INVALID"]);
  });

  it("tidies what it stores: a lower-case country, spaces, and the first shipping address as the default", async () => {
    const w = await world();
    const r = await w.cmd(await update(w, {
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
    const noEmail = { id: "00000000-0000-4000-8000-0000000000a3", name: "Pat", roles: [] };
    let r = await w.cmd(await update(w, { contacts: [JO], defaultRecipients: { invoice: ["00000000-0000-4000-8000-0000000000a9"] } }));
    expect(codes(r)).toEqual(["RECIPIENT_UNKNOWN"]);
    expect(fields(r)).toEqual(["defaultRecipients.invoice"]);
    expect(codes(await w.cmd(await update(w, { contacts: [JO, noEmail], defaultRecipients: { invoice: [noEmail.id] } })))).toEqual(["RECIPIENT_NO_EMAIL"]);
    expect(codes(await w.cmd(await update(w, { contacts: [JO], defaultRecipients: { payslip: [JO.id] } as never })))).toEqual(["RECIPIENT_INVALID"]);
    expect(codes(await w.cmd(await update(w, { contacts: [JO], defaultRecipients: { invoice: [JO.id, JO.id] } })))).toEqual(["RECIPIENT_INVALID"]);
    expect((await w.cmd(await update(w, { contacts: [JO, SAM], defaultRecipients: { invoice: [SAM.id] } }))).status).toBe("done");
    // Removing a contact who still receives invoices is refused until the recipients change too.
    r = await w.cmd(await update(w, { contacts: [JO] }));
    expect(codes(r)).toEqual(["RECIPIENT_UNKNOWN"]);
    expect((await w.cmd(await update(w, { contacts: [JO], defaultRecipients: {} }))).status).toBe("done");
    expect((await w.store.setup()).party(ACME)).toMatchObject({ contacts: [JO], defaultRecipients: {} });
  });
});

describe("Party changes are safe (review #66)", () => {
  it("contact and address IDs are UUIDs, compared without regard to case, in both stores", async () => {
    const w = await world();
    const contacts = async (list: unknown) => w.cmd(await update(w, { contacts: list as PartyContact[] }));
    const addresses = async (list: unknown) => w.cmd(await update(w, { addresses: list as PartyAddress[] }));
    for (const id of ["contact-1", "  ", ` ${JO.id}`, "00000000-0000-4000-8000-0000000000zz", 7]) {
      const r = await contacts([{ ...JO, id }]);
      expect(codes(r)).toEqual(["CONTACT_INVALID"]);
      expect(fields(r)).toEqual(["contacts[0].id"]);
      expect(codes(await addresses([{ ...HQ, id }]))).toEqual(["ADDRESS_INVALID"]);
    }
    // The same ID in other letters is the same ID.
    expect(fields(await contacts([JO, { ...SAM, id: JO.id.toUpperCase() }]))).toEqual(["contacts[1].id"]);
    expect(fields(await addresses([DOCK, { ...YARD, id: DOCK.id.toUpperCase() }]))).toEqual(["addresses[1].id"]);
    // Capitals are stored in lower case, as Postgres stores a uuid, and recipients still find their contact.
    const r = await w.cmd(await update(w, { contacts: [{ ...JO, id: JO.id.toUpperCase() }], addresses: [{ ...HQ, id: HQ.id.toUpperCase() }], defaultRecipients: { invoice: [JO.id.toUpperCase()] } }));
    expect(r.status).toBe("done");
    expect((await w.store.setup()).party(ACME)).toMatchObject({ contacts: [JO], addresses: [{ id: HQ.id }], defaultRecipients: { invoice: [JO.id] } });
  });

  it("refuses control characters and says which line is too long", async () => {
    const w = await world();
    const r = await w.cmd(await update(w, { addresses: [{ ...HQ, lines: ["1 Main St\nSuite 4"] }] }));
    expect(codes(r)).toEqual(["ADDRESS_INVALID"]);
    const long = await w.cmd(await update(w, { addresses: [{ ...HQ, lines: ["x".repeat(201)] }] }));
    expect(long).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_INVALID", message: expect.stringContaining("200 characters") }] });
    // A character no store can keep is refused with the one code every field gives it (#99).
    expect(codes(await w.cmd(await update(w, { contacts: [{ ...JO, name: "Jo\u0000Park" }] })))).toEqual(["TEXT_INVALID"]);
  });

  it("a change to contacts or addresses names the party version it started from; a stale one is refused", async () => {
    const w = await world();
    const cmd = (expectedVersion: number | undefined, contacts: PartyContact[]): SetupCommand => ({ type: "party.update", partyId: ACME, expectedVersion, changes: { contacts } });
    // Two people open version 1 and each add a contact.
    expect((await w.cmd(cmd(1, [JO]))).status).toBe("done");
    const second = await w.cmd(cmd(1, [SAM]));
    expect(second).toMatchObject({ status: "refused", errors: [{ code: "VERSION_STALE", field: "expectedVersion" }] });
    expect((await w.store.setup()).party(ACME)).toMatchObject({ version: 2, contacts: [JO] });
    // Left out, it is refused: nothing is replaced blind.
    for (const changes of [{ contacts: [SAM] }, { addresses: [HQ] }, { defaultRecipients: {} }]) {
      expect(await w.cmd({ type: "party.update", partyId: ACME, changes })).toMatchObject({ status: "refused", errors: [{ code: "VERSION_REQUIRED", field: "expectedVersion" }] });
    }
    // Other changes may still leave it out, and are checked when it is given.
    expect((await w.cmd({ type: "party.update", partyId: ACME, changes: { name: "Acme Corporation" } })).status).toBe("done");
    expect(codes(await w.cmd({ type: "party.update", partyId: ACME, expectedVersion: 2, changes: { name: "Acme" } }))).toEqual(["VERSION_STALE"]);
    expect((await w.cmd(cmd(3, [JO, SAM]))).status).toBe("done");
  });

  it("of several people saving contacts at once from one version, one wins and the rest are told", async () => {
    const w = await world();
    const commands = new CommandEngine(w.store);
    const people = Array.from({ length: 8 }, (_, i) => ({ id: `00000000-0000-4000-8000-00000000010${i}`, name: `Person ${i}`, roles: [] }));
    const results = await Promise.all(people.map((p, i) => commands.execute({
      key: `race-${i}`, principalId: MICHAEL, command: { type: "party.update", partyId: ACME, expectedVersion: 1, changes: { contacts: [p] } } })));
    expect(results.filter((r) => r.status === "done")).toHaveLength(1);
    expect(results.filter((r) => r.status === "refused").map(codes)).toEqual(Array.from({ length: 7 }, () => ["VERSION_STALE"]));
    const p = (await w.store.setup()).party(ACME)!;
    expect(p.version).toBe(2);
    expect(p.contacts).toEqual([people[results.findIndex((r) => r.status === "done")]]);
  });

  it("a party's identity can't be changed by an update, and a list can't be cleared with null", async () => {
    const w = await withDetails();
    const before = (await w.store.setup()).parties().length;
    const update2 = (changes: object) => w.cmd({ type: "party.update", partyId: ACME, expectedVersion: 2, changes } as SetupCommand);
    for (const [key, value] of [["id", "party-clone"], ["version", 9], ["nickname", "x"]] as const) {
      expect(await update2({ [key]: value })).toMatchObject({ status: "refused", errors: [{ code: "PARTY_INVALID", field: key }] });
    }
    expect(codes(await update2({ contacts: null }))).toEqual(["CONTACT_INVALID"]);
    expect(codes(await update2({ addresses: null }))).toEqual(["ADDRESS_INVALID"]);
    expect(codes(await update2({ defaultRecipients: null }))).toEqual(["RECIPIENT_INVALID"]);
    const s = await w.store.setup();
    expect(s.parties().length).toBe(before);
    expect(s.party("party-clone")).toBeUndefined();
    expect(s.party(ACME)).toMatchObject({ version: 2, contacts: [JO, SAM] });
    // A list left undefined is left alone.
    expect((await update2({ name: "Acme Two", contacts: undefined })).status).toBe("done");
    expect((await w.store.setup()).party(ACME)).toMatchObject({ name: "Acme Two", contacts: [JO, SAM] });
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
    expect(b.current.header.billTo).toBeNull();
    expect(b.current.header.sources).toEqual({ shipTo: "entered" });
  });

  it("refuses an unknown address choice, a bad typed address, and addresses where they don't belong", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "1" }];
    const save = (h: object, kind: "invoice" | "expense_claim" = "invoice", direction: "sales" | "purchase" = "sales") =>
      w.service.saveDraft({ kind, direction, principalId: MICHAEL, header: { ...header, ...h }, lines });
    expect(await save({ shipToAddressId: "00000000-0000-4000-8000-0000000000b9" })).toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_UNKNOWN", field: "shipToAddressId" }] });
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
    const office: PartyAddress = { id: "00000000-0000-4000-8000-0000000000c1", kind: "billing", lines: ["2 Mill Rd"], city: "Dayton", region: "OH", postalCode: "45402", country: "US" };
    const depot: PartyAddress = { id: "00000000-0000-4000-8000-0000000000c2", kind: "shipping", lines: ["3 Depot Way"], city: "Dayton", region: "OH", country: "US" };
    expect((await w.cmd(await update(w, { addresses: [office, depot] }, PAPERCO))).status).toBe("done");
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

  it("a saved version is a copy, and an approved document keeps its addresses when the party changes", async () => {
    const w = await withDetails();
    const d = await w.draft("invoice", "sales");
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    expect((await w.service.approve(d.documentId, 1, MICHAEL)).status).toBe("saved");
    expect((await w.cmd(await update(w, { addresses: [{ ...HQ, lines: ["500 Tower Blvd"] }, { ...DOCK, city: "Galveston" }, YARD] }))).status).toBe("done");
    expect((await w.docs.loadVersion(d.documentId, 1))!.header).toMatchObject({ billTo: postal(HQ), shipTo: postal(DOCK) });
    // A correction that says nothing about addresses keeps the issued ones.
    const memo = await w.service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, memo: "Thanks" }, lines });
    if (memo.status !== "saved") throw new Error(JSON.stringify(memo));
    expect(memo.current.header).toMatchObject({ memo: "Thanks", billTo: postal(HQ), shipTo: postal(DOCK), sources: { billTo: "party", shipTo: "party" } });
  });

  it("unapprove, edit and approve again keeps the addresses the invoice was issued with (review #66, blocking)", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    const d = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: YARD.id }, lines });
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    const issued = await w.service.approve(d.documentId, 1, MICHAEL);
    if (issued.status !== "saved") throw new Error(JSON.stringify(issued));
    // The customer moves.
    expect((await w.cmd(await update(w, { addresses: [{ ...HQ, lines: ["500 Tower Blvd"] }, { ...DOCK, lines: ["1 New Port"] }, YARD] }))).status).toBe("done");
    expect((await w.service.unapprove(d.documentId, 1, MICHAEL)).status).toBe("saved");
    const edited = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, memo: "Per call" }, lines });
    if (edited.status !== "saved") throw new Error(JSON.stringify(edited));
    const again = await w.service.approve(d.documentId, 2, MICHAEL);
    if (again.status !== "saved") throw new Error(JSON.stringify(again));
    expect(again.record.number).toBe(issued.record.number);
    expect(again.current.header).toMatchObject({ memo: "Per call", billTo: postal(HQ), shipTo: postal(YARD), shipToAddressId: YARD.id });
  });

  it("a draft keeps a chosen ship-to and a deliberate 'no bill-to' through later saves", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    const d = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: YARD.id.toUpperCase(), billTo: null }, lines });
    if (d.status !== "saved") throw new Error(JSON.stringify(d));
    expect(d.current.header).toMatchObject({ shipTo: postal(YARD), shipToAddressId: YARD.id, billTo: null, sources: { shipTo: "party" } });
    // The party changes; the draft is saved again without a word about addresses.
    expect((await w.cmd(await update(w, { addresses: [HQ, DOCK, { ...YARD, lines: ["78 Rig Ln"] }] }))).status).toBe("done");
    const again = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, memo: "x" }, lines });
    if (again.status !== "saved") throw new Error(JSON.stringify(again));
    expect(again.current.header).toMatchObject({ shipTo: postal(YARD), shipToAddressId: YARD.id, billTo: null, sources: { shipTo: "party" } });
    expect(again.current.header.sources).toEqual({ shipTo: "party" });
    // Asking for the party's addresses takes them as they are now: the person's own act.
    const reset = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 2, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, resetAddresses: ["billTo", "shipTo"] }, lines });
    if (reset.status !== "saved") throw new Error(JSON.stringify(reset));
    expect(reset.current.header.billTo).toEqual(postal(HQ));
    expect(reset.current.header.shipTo).toEqual(postal(DOCK));
    expect(reset.current.header.shipToAddressId).toBeUndefined();
    // A typed address also sticks.
    const typed = { lines: ["5 Elm St"], country: "CA" };
    const t = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 3, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipTo: typed }, lines });
    const kept = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 4, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines });
    if (t.status !== "saved" || kept.status !== "saved") throw new Error(JSON.stringify([t, kept]));
    expect(kept.current.header.shipTo).toEqual(typed);
    expect(kept.current.header.sources).toEqual({ billTo: "party", shipTo: "entered" });
  });

  it("only an address never set takes the party's default at a later save, and never on a document that was issued", async () => {
    const w = await world();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    const a = await w.draft("invoice", "sales");
    const b = await w.draft("invoice", "sales");
    if (a.status !== "saved" || b.status !== "saved") throw new Error("setup");
    expect((await w.service.approve(b.documentId, 1, MICHAEL)).status).toBe("saved");
    expect((await w.cmd(await update(w, { addresses: [HQ, DOCK] }))).status).toBe("done");
    const later = await w.service.saveDraft({ documentId: a.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines });
    if (later.status !== "saved") throw new Error(JSON.stringify(later));
    expect(later.current.header).toMatchObject({ billTo: postal(HQ), shipTo: postal(DOCK), sources: { billTo: "party", shipTo: "party" } });
    // Issued with no addresses: unapproving and saving doesn't quietly add any.
    expect((await w.service.unapprove(b.documentId, 1, MICHAEL)).status).toBe("saved");
    const edited = await w.service.saveDraft({ documentId: b.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header, lines });
    if (edited.status !== "saved") throw new Error(JSON.stringify(edited));
    expect(edited.current.header.shipTo).toBeUndefined();
    expect(edited.current.header.billTo).toBeUndefined();
  });

  it("an empty address choice means nothing was chosen, not an unknown address", async () => {
    const w = await withDetails();
    const header = { entityId: US, partyId: ACME, documentDate: "2026-12-03" };
    const lines = [{ itemId: "item-consult", quantity: "3" }];
    for (const empty of [null, ""]) {
      const d = await w.service.saveDraft({ kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: empty }, lines });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      expect(d.current.header.shipTo).toEqual(postal(DOCK));
      // On a later save it leaves a chosen address alone too.
      const chosen = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: YARD.id }, lines });
      const after = await w.service.saveDraft({ documentId: d.documentId, expectedVersion: 2, kind: "invoice", direction: "sales", principalId: MICHAEL, header: { ...header, shipToAddressId: empty }, lines });
      if (chosen.status !== "saved" || after.status !== "saved") throw new Error(JSON.stringify([chosen, after]));
      expect(after.current.header).toMatchObject({ shipTo: postal(YARD), shipToAddressId: YARD.id });
    }
    // A purchase order's ship-to is ours: it can't be chosen from the supplier's addresses.
    expect(await w.service.saveDraft({ kind: "order", direction: "purchase", principalId: MICHAEL, header: { entityId: US, partyId: PAPERCO, documentDate: "2026-12-03", shipToAddressId: YARD.id }, lines: [] }))
      .toMatchObject({ status: "refused", errors: [{ code: "ADDRESS_NOT_APPLICABLE", field: "shipToAddressId" }] });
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
    expect(cleared.current.header.shipTo).toBeNull();
    expect(cleared.current.header.sources).toEqual({ billTo: "party" });
  });

  it("a correction that changes the customer takes the new customer's addresses", async () => {
    const w = await withDetails();
    const there: PartyAddress = { id: "00000000-0000-4000-8000-0000000000c3", kind: "shipping", lines: ["8 North Rd"], city: "Fargo", region: "ND", country: "US" };
    expect((await w.cmd(await update(w, { addresses: [there] }, "party-both"))).status).toBe("done");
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
