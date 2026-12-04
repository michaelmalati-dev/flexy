// DOC-25 on Postgres: contacts, addresses and default recipients round-trip
// exactly as the memory store keeps them, another organization can't see or
// change them as flexy_app, and a document's addresses are copies that an
// edit to the party never reaches.

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { CommandEngine, InMemoryLedgerStore, verifyAuditChains, type PartyAddress, type PartyContact, type SetupCommand } from "@flexy/ledger";
import { DocumentService } from "@flexy/documents";
import { appTransaction, PgDocumentStore } from "../src";
import { savePartyDetails } from "../src/party-contacts";
import { DATABASE_URL, newOrg, scratchDatabase, type Org } from "./support";

async function failure(p: Promise<unknown>): Promise<string> {
  try { await p; return "resolved"; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

function people() {
  const jo: PartyContact = { id: randomUUID(), name: "Jo Park", email: "jo@acme.example", phone: "+1 (918) 555-0100", roles: ["primary", "billing"] };
  const sam: PartyContact = { id: randomUUID(), name: "Sam Ortiz", email: "sam@acme.example", roles: [] };
  const hq: PartyAddress = { id: randomUUID(), kind: "billing", lines: ["1 Main St", "Suite 400"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US", isDefault: true };
  const dock: PartyAddress = { id: randomUUID(), kind: "shipping", label: "Dock", lines: ["9 Port Rd"], city: "Houston", region: "TX", postalCode: "77002", country: "US", isDefault: false };
  const yard: PartyAddress = { id: randomUUID(), kind: "shipping", lines: ["77 Rig Ln"], country: "CA", isDefault: true };
  return { jo, sam, hq, dock, yard };
}
const postal = ({ lines, city, region, postalCode, country }: PartyAddress) => ({ lines, city, region, postalCode, country });

/** A customer with contacts, addresses and recipients, made by an audited command. */
async function customer(o: Org) {
  const x = { acme: randomUUID(), ...people() };
  const command: SetupCommand = { type: "party.create", party: {
    id: x.acme, name: "Acme Corp", roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }],
    // Sam first: order is kept as given, not sorted.
    contacts: [x.sam, x.jo], addresses: [x.hq, x.dock, x.yard], defaultRecipients: { statement: [x.sam.id, x.jo.id], invoice: [x.jo.id] },
  } };
  const r = await o.commands.execute({ key: "acme", principalId: o.ids.michael!, command });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return { ...x, command };
}

if (!DATABASE_URL) {
  describe("Party contacts on Postgres", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  const db = await scratchDatabase();
  afterAll(() => db.drop());

  describe("Party contacts on Postgres", () => {
    it("round-trips contacts, addresses and default recipients exactly as the memory store keeps them", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const p = (await o.store.setup()).party(x.acme)!;
      expect(p.contacts).toEqual([x.sam, x.jo]);
      expect(p.addresses).toEqual([x.hq, x.dock, x.yard]);
      expect(p.defaultRecipients).toEqual({ statement: [x.sam.id, x.jo.id], invoice: [x.jo.id] });

      // The same command on the memory store leaves the same party.
      const memory = new InMemoryLedgerStore({ id: "org", name: "Org", reportingCurrency: "USD" });
      memory.addPrincipal({ id: "me", kind: "person", name: "Me", roles: ["admin"] });
      memory.addAccount({ id: o.ids.receivables!, code: "1100", name: "Accounts receivable", type: "asset", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "receivables", version: 1 });
      const done = await new CommandEngine(memory).execute({ key: "acme", principalId: "me", command: x.command });
      expect(done.status).toBe("done");
      expect(p).toEqual(memory.party(x.acme));

      // A party without any has empty lists, as in memory.
      const bare = randomUUID();
      await o.commands.execute({ key: "bare", principalId: o.ids.michael!, command: { type: "party.create", party: { id: bare, name: "Bare", roles: [] } } });
      expect((await o.store.setup()).party(bare)).toMatchObject({ contacts: [], addresses: [], defaultRecipients: {} });
    });

    it("an update replaces them in one commit, is audited with old and new values, and replays", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const moved = { ...x.dock, lines: ["1 New Port Rd"], isDefault: true };
      const command: SetupCommand = { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: { contacts: [x.jo], addresses: [x.hq, moved], defaultRecipients: { invoice: [x.jo.id] } } };
      const a = await o.commands.execute({ key: "move", principalId: o.ids.michael!, command });
      const b = await o.commands.execute({ key: "move", principalId: o.ids.michael!, command });
      expect(a).toMatchObject({ status: "done", replay: false });
      expect(b).toMatchObject({ status: "done", replay: true });
      const p = (await o.store.setup()).party(x.acme)!;
      expect(p).toMatchObject({ version: 2, contacts: [x.jo], addresses: [x.hq, moved], defaultRecipients: { invoice: [x.jo.id] } });
      const { rows } = await db.owner.query("select principal_id, old_value, new_value from audit_log where org_id = $1 and request_key = 'move'", [o.orgId]);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.principal_id).toBe(o.ids.michael);
      const audit = rows[0] as { principal_id: string; old_value: { contacts: PartyContact[] }; new_value: { addresses: PartyAddress[] } };
      expect(audit.old_value.contacts.map((c) => c.name)).toEqual(["Sam Ortiz", "Jo Park"]);
      expect(audit.new_value.addresses[1]!.lines).toEqual(["1 New Port Rd"]);
      const log = await o.store.loadAuditChains();
      expect(verifyAuditChains(log.entries, log.heads).ok).toBe(true);
    });

    it("a refused change writes nothing", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const r = await o.commands.execute({ key: "bad", principalId: o.ids.michael!, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: {
        contacts: [{ ...x.jo, email: "nope" }], addresses: [{ ...x.hq, country: "ZZ" }], defaultRecipients: { invoice: [randomUUID()] } } } });
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["EMAIL_INVALID", "COUNTRY_UNKNOWN", "RECIPIENT_UNKNOWN"]);
      const p = (await o.store.setup()).party(x.acme)!;
      expect(p).toMatchObject({ version: 1, contacts: [x.sam, x.jo], addresses: [x.hq, x.dock, x.yard] });
    });

    it("another organization can't see or change contacts and addresses as flexy_app", async () => {
      const a = await newOrg(db.pool);
      const x = await customer(a);
      const b = await newOrg(db.pool);
      for (const table of ["party_contact", "party_address", "party_default_recipient"]) {
        // No where clause: row-level security alone keeps the other organization out.
        const seen = await appTransaction(db.pool, b.orgId, (c) => c.query(`select count(*)::int as n from ${table}`), { readOnly: true });
        expect(seen.rows[0]!.n).toBe(0);
        const own = await appTransaction(db.pool, a.orgId, (c) => c.query(`select count(*)::int as n from ${table}`), { readOnly: true });
        expect(own.rows[0]!.n).toBeGreaterThan(0);
        const gone = await appTransaction(db.pool, b.orgId, (c) => c.query(`delete from ${table} where party_id = $1`, [x.acme]));
        expect(gone.rowCount).toBe(0);
        // The application role can't edit a row in place, in any organization.
        expect(await failure(appTransaction(db.pool, a.orgId, (c) => c.query(`update ${table} set position = 9`)))).toMatch(/permission denied/);
      }
      // Organization B can't add a contact or an address to A's party, under its own org ID or A's.
      for (const org of [b.orgId, a.orgId]) {
        expect(await failure(appTransaction(db.pool, b.orgId, (c) => c.query(
          "insert into party_contact (party_id, id, org_id, position, name) values ($1, $2, $3, 9, 'Mallory')", [x.acme, randomUUID(), org]))))
          .toMatch(/row-level security|foreign key/);
        expect(await failure(appTransaction(db.pool, b.orgId, (c) => c.query(
          "insert into party_address (party_id, id, org_id, position, kind, lines, country) values ($1, $2, $3, 9, 'shipping', '{\"1 Evil St\"}', 'US')", [x.acme, randomUUID(), org]))))
          .toMatch(/row-level security|foreign key/);
      }
      // B's own party.update naming A's party is refused, and A's rows are as they were.
      const r = await b.commands.execute({ key: "steal", principalId: b.ids.michael!, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: { contacts: [] } } });
      expect(r.status === "refused" && r.errors.map((e) => e.code)).toEqual(["PARTY_UNKNOWN"]);
      expect((await b.store.setup()).party(x.acme)).toBeUndefined();
      expect((await a.store.setup()).party(x.acme)).toMatchObject({ contacts: [x.sam, x.jo], addresses: [x.hq, x.dock, x.yard] });
    });

    it("the database itself keeps one billing address, one default shipping address, and recipients among the party's contacts", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const address = (kind: string, isDefault: boolean) => db.owner.query(
        "insert into party_address (party_id, id, org_id, position, kind, lines, country, is_default) values ($1, $2, $3, 9, $4, '{\"x\"}', 'US', $5)",
        [x.acme, randomUUID(), o.orgId, kind, isDefault]);
      expect(await failure(address("billing", true))).toMatch(/party_address_one_billing/);
      expect(await failure(address("shipping", true))).toMatch(/party_address_one_default_shipping/);
      expect(await failure(db.owner.query(
        "insert into party_default_recipient (party_id, document_type, contact_id, org_id, position) values ($1, 'quote', $2, $3, 0)", [x.acme, randomUUID(), o.orgId])))
        .toMatch(/foreign key/);
      expect(await failure(db.owner.query("update party_address set country = 'usa' where party_id = $1", [x.acme]))).toMatch(/value too long|check constraint/);
    });

    it("a document keeps the addresses it was issued with; a ship-to change on an approved invoice posts nothing", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const me = o.ids.michael!;
      const header = { entityId: o.ids.us!, partyId: x.acme, documentDate: "2026-12-03" };
      const lines = [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "500.00" }];
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: me, header, lines });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      const stored = (await docs.loadVersion(d.documentId, 1))!;
      expect(stored.header.billTo).toEqual(postal(x.hq));
      expect(stored.header.sources).toEqual({ billTo: "party", shipTo: "party" });
      expect(stored.header.shipTo).toEqual(postal(x.yard));
      expect((await service.approve(d.documentId, 1, me)).status).toBe("saved");

      // The customer moves after the invoice is issued.
      const moved = await o.commands.execute({ key: "move", principalId: me, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: { addresses: [{ ...x.hq, lines: ["500 Tower Blvd"] }, { ...x.yard, lines: ["1 Elsewhere"] }] } } });
      expect(moved.status).toBe("done");
      expect((await docs.loadVersion(d.documentId, 1))!.header.billTo).toEqual(postal(x.hq));
      expect((await docs.loadVersion(d.documentId, 1))!.header.shipTo).toEqual(postal(x.yard));

      const journals = async () => (await db.owner.query("select count(*)::int as n from journal where org_id = $1", [o.orgId])).rows[0]!.n as number;
      const before = await journals();
      const typed = { lines: ["5 Elm St"], city: "Calgary", region: "AB", postalCode: "T2P 1J9", country: "CA" };
      const c = await service.correct({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: me, header: { ...header, shipTo: typed }, lines });
      if (c.status !== "saved") throw new Error(JSON.stringify(c));
      expect(c.record).toMatchObject({ status: "approved", currentVersion: 2 });
      expect(await journals()).toBe(before);
      const v2 = (await docs.loadVersion(d.documentId, 2))!;
      // The bill-to it was issued with stays, though the party's has changed.
      expect(v2.header).toMatchObject({ shipTo: typed, billTo: postal(x.hq), sources: { shipTo: "entered", billTo: "party" } });
      expect((await docs.loadVersion(d.documentId, 1))!.header.shipTo).toEqual(postal(x.yard));
    });

    it("IDs that Postgres would reject are refused with a code, never thrown (review #66)", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const run = (changes: object) => o.commands.execute({ key: randomUUID(), principalId: o.ids.michael!, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes } as SetupCommand });
      const codes = async (changes: object) => { const r = await run(changes); return r.status === "refused" ? r.errors.map((e) => e.code) : [r.status]; };
      expect(await codes({ contacts: [{ ...x.jo, id: "contact-1" }], defaultRecipients: {} })).toEqual(["CONTACT_INVALID"]);
      expect(await codes({ contacts: [{ ...x.jo, id: "  " }], defaultRecipients: {} })).toEqual(["CONTACT_INVALID"]);
      expect(await codes({ contacts: [x.jo, { ...x.sam, id: x.jo.id.toUpperCase() }], defaultRecipients: {} })).toEqual(["CONTACT_INVALID"]);
      expect(await codes({ addresses: [{ ...x.hq, id: "addr-1" }] })).toEqual(["ADDRESS_INVALID"]);
      expect(await codes({ addresses: [x.dock, { ...x.yard, id: x.dock.id.toUpperCase() }] })).toEqual(["ADDRESS_INVALID"]);
      expect(await codes({ id: randomUUID() })).toEqual(["PARTY_INVALID"]);
      const { rows } = await db.owner.query("select count(*)::int as n from party where org_id = $1", [o.orgId]);
      expect(rows[0]!.n).toBe(1);
      // Capitals come back in lower case, the same as from the memory store.
      expect(await codes({ contacts: [{ ...x.jo, id: x.jo.id.toUpperCase() }], addresses: [{ ...x.hq, id: x.hq.id.toUpperCase() }], defaultRecipients: { invoice: [x.jo.id.toUpperCase()] } })).toEqual(["done"]);
      expect((await o.store.setup()).party(x.acme)).toMatchObject({ contacts: [x.jo], addresses: [x.hq], defaultRecipients: { invoice: [x.jo.id] } });
    });

    it("of several people saving contacts at once from one version, one wins and the rest are told (review #66)", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const added = Array.from({ length: 8 }, (_, i) => ({ id: randomUUID(), name: `Person ${i}`, roles: [] }));
      const results = await Promise.all(added.map((p, i) => o.commands.execute({
        key: `race-${i}`, principalId: o.ids.michael!, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: { contacts: [x.sam, x.jo, p] } } })));
      const done = results.flatMap((r, i) => (r.status === "done" ? [i] : []));
      expect(done).toHaveLength(1);
      expect(results.flatMap((r) => (r.status === "refused" ? r.errors.map((e) => e.code) : []))).toEqual(Array.from({ length: 7 }, () => "VERSION_STALE"));
      const p = (await o.store.setup()).party(x.acme)!;
      expect(p.version).toBe(2);
      expect(p.contacts).toEqual([x.sam, x.jo, added[done[0]!]]);
      // A change that doesn't say where it started is refused before anything is replaced.
      const blind = await o.commands.execute({ key: "blind", principalId: o.ids.michael!, command: { type: "party.update", partyId: x.acme, changes: { contacts: [] } } });
      expect(blind.status === "refused" && blind.errors.map((e) => e.code)).toEqual(["VERSION_REQUIRED"]);
    });

    it("unapprove, edit and approve again keeps the issued addresses; a draft keeps its chosen ship-to and 'no bill-to' (review #66)", async () => {
      const o = await newOrg(db.pool);
      const x = await customer(o);
      const docs = new PgDocumentStore(db.pool, o.orgId);
      const service = new DocumentService(docs, o.engine);
      const me = o.ids.michael!;
      const header = { entityId: o.ids.us!, partyId: x.acme, documentDate: "2026-12-03" };
      const lines = [{ accountId: o.ids.software!, description: "Work", quantity: "1", unitPrice: "500.00" }];
      const d = await service.saveDraft({ kind: "invoice", direction: "sales", principalId: me, header: { ...header, shipToAddressId: x.dock.id, billTo: null }, lines });
      if (d.status !== "saved") throw new Error(JSON.stringify(d));
      const moved = await o.commands.execute({ key: "move", principalId: me, command: { type: "party.update", partyId: x.acme, expectedVersion: 1, changes: { addresses: [{ ...x.hq, lines: ["500 Tower Blvd"] }, { ...x.dock, lines: ["1 New Port"] }, x.yard] } } });
      expect(moved.status).toBe("done");
      // Saved again as a draft, with nothing said about addresses: null and the chosen dock survive the round trip through jsonb.
      const d2 = await service.saveDraft({ documentId: d.documentId, expectedVersion: 1, kind: "invoice", direction: "sales", principalId: me, header, lines });
      if (d2.status !== "saved") throw new Error(JSON.stringify(d2));
      const v2 = (await docs.loadVersion(d.documentId, 2))!.header;
      expect(v2.billTo).toBeNull();
      expect(v2.shipTo).toEqual(postal(x.dock));
      expect(v2.shipToAddressId).toBe(x.dock.id);
      const issued = await service.approve(d.documentId, 2, me);
      if (issued.status !== "saved") throw new Error(JSON.stringify(issued));
      expect((await service.unapprove(d.documentId, 2, me)).status).toBe("saved");
      const d3 = await service.saveDraft({ documentId: d.documentId, expectedVersion: 2, kind: "invoice", direction: "sales", principalId: me, header: { ...header, memo: "Per call" }, lines });
      if (d3.status !== "saved") throw new Error(JSON.stringify(d3));
      const again = await service.approve(d.documentId, 3, me);
      if (again.status !== "saved") throw new Error(JSON.stringify(again));
      expect(again.record.number).toBe(issued.record.number);
      const v3 = (await docs.loadVersion(d.documentId, 3))!.header;
      expect(v3.billTo).toBeNull();
      expect(v3.shipTo).toEqual(postal(x.dock));
      expect(v3.memo).toBe("Per call");
    });

    it("the store's own SQL names the organization: run as the owner, with no row-level security, it can't touch another organization's rows", async () => {
      const a = await newOrg(db.pool);
      const x = await customer(a);
      const b = await newOrg(db.pool);
      const count = async () => (await db.owner.query(
        `select (select count(*) from party_contact where party_id = $1)::int as contacts,
                (select count(*) from party_address where party_id = $1)::int as addresses,
                (select count(*) from party_default_recipient where party_id = $1)::int as recipients`, [x.acme])).rows[0];
      const before = await count();
      expect(before).toEqual({ contacts: 2, addresses: 3, recipients: 3 });
      // The owner pool's role owns the tables, so no policy applies here: only the SQL's org_id keeps B out.
      const who = await db.owner.query("select current_user as u");
      expect(who.rows[0]!.u).not.toBe("flexy_app");
      // Organization B saving a party that carries A's party ID, with empty lists, must remove nothing of A's.
      const c = await db.owner.connect();
      try {
        await savePartyDetails(c, b.orgId, { id: x.acme, name: "Not Acme", roles: [], contacts: [], addresses: [], defaultRecipients: {}, archived: false, version: 1 });
      } finally {
        c.release();
      }
      expect(await count()).toEqual(before);
      expect((await a.store.setup()).party(x.acme)).toMatchObject({ contacts: [x.sam, x.jo], addresses: [x.hq, x.dock, x.yard] });
      // The same call under A's own organization does replace them.
      const own = await db.owner.connect();
      try {
        await savePartyDetails(own, a.orgId, { id: x.acme, name: "Acme Corp", roles: [], contacts: [], addresses: [], defaultRecipients: {}, archived: false, version: 2 });
      } finally {
        own.release();
      }
      expect(await count()).toEqual({ contacts: 0, addresses: 0, recipients: 0 });
    });
  });
}
