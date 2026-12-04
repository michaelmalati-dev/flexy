// Migrations 0042 and 0043 on a database that already holds data (#100,
// review of #107; CLS-11, ENT-1, LED-14). The database is built the way a
// running one was: 0025 to 0027 merged before 0020 and 0021, so it took them
// first; then every other migration but these two, in name order, later
// numbers included. The stores fill it, and these two are applied last, each
// in one transaction as migrate.sh does.

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { checkInvariants, reversalDraft, verifyChains, type DraftJournal, type SettlementDraft } from "@flexy/ledger";
import { DocumentService, PaymentService, type DocumentResult } from "@flexy/documents";
import { PgDocumentStore, type SqlPool } from "../src";
import { DATABASE_URL, DIRECT_SQL_ON_APP_POOL, TEST_LOGIN, newOrg, type Org } from "./support";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
const held = (f: string) => f.startsWith("0042_") || f.startsWith("0043_");
/** On main before 0020 and 0021 were merged. */
const early = (f: string) => f < "0020" || ["0025_", "0026_", "0027_"].some((n) => f.startsWith(n));
/**
 * Each test builds a scratch database from every migration, waiting its turn for the
 * migration lock that other test files hold, then fills it through the stores. That
 * grows with every new migration and with the load on the runner (it passed CI in about
 * 5 s, then timed out at vitest's default 5 s once a PR added a migration), so this
 * timeout covers building the database. It isn't what the tests check.
 */
const BUILD_TIMEOUT = 120_000;

/** As migrate.sh applies a file: its begin and commit lines left out, the rest in one transaction. */
async function applyFile(c: { query(text: string): Promise<unknown> }, file: string): Promise<void> {
  const text = readFileSync(join(dir, file), "utf8").split("\n").filter((l) => !/^(begin|commit);\s*$/i.test(l)).join("\n");
  await c.query("begin");
  try {
    await c.query(text);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
}

/** A scratch database with every migration but 0042 and 0043, a pool for the stores (as support.ts), and the owner's. */
async function heldDatabase() {
  const name = `flexy_it_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  await admin.query(`create database ${name}`);
  const url = DATABASE_URL!.replace(/\/[^/]*$/, `/${name}`);
  const owner = new pg.Pool({ connectionString: url, max: 3 });
  const apply = async (which: (f: string) => boolean) => {
    // The migrations create a server-wide role: take turns with the other test files.
    const lock = await admin.connect();
    const c = await owner.connect();
    try {
      await lock.query("select pg_advisory_lock(hashtextextended('flexy:test-migrations', 0))");
      for (const f of files.filter(which)) await applyFile(c, f);
      const { rows } = await lock.query("select 1 from pg_roles where rolname = $1", [TEST_LOGIN]);
      if (rows.length === 0) await lock.query(`create role ${TEST_LOGIN} login password '${TEST_LOGIN}' noinherit`);
      await lock.query(`grant flexy_app to ${TEST_LOGIN} with inherit true`);
    } finally {
      c.release();
      await lock.query("select pg_advisory_unlock(hashtextextended('flexy:test-migrations', 0))");
      lock.release();
    }
  };
  await apply(early);
  await apply((f) => !early(f) && !held(f));
  const appUrl = new URL(url);
  appUrl.username = TEST_LOGIN;
  appUrl.password = TEST_LOGIN;
  const app = new pg.Pool({ connectionString: appUrl.toString(), max: 10 });
  const pool: SqlPool = { query: () => { throw new Error(DIRECT_SQL_ON_APP_POOL); }, connect: () => app.connect() };
  return {
    pool,
    owner,
    /** 0042, then 0043. */
    applyHeld: async () => {
      const c = await owner.connect();
      try {
        for (const f of files.filter(held)) await applyFile(c, f);
      } finally {
        c.release();
      }
    },
    drop: async () => {
      await app.end();
      await owner.end();
      for (let attempt = 0; attempt < 50; attempt++) {
        const { rows } = await admin.query("select count(*)::int as n from pg_stat_activity where datname = $1", [name]);
        if (rows[0]!.n === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await admin.query(`drop database if exists ${name}`);
      await admin.end();
    },
  };
}
type HeldDatabase = Awaited<ReturnType<typeof heldDatabase>>;

function saved(r: DocumentResult) { if (r.status !== "saved") throw new Error(JSON.stringify(r)); return r; }

/** A customer with a contact and an address, made by an audited command. */
async function customer(o: Org, key: string): Promise<string> {
  const id = randomUUID();
  const r = await o.commands.execute({ key, principalId: o.ids.michael!, command: { type: "party.create", party: {
    id, name: `Customer ${key}`, roles: [{ role: "customer", controlAccountId: o.ids.receivables!, termsDays: 30 }],
    contacts: [{ id: randomUUID(), name: "Jo Park", email: "jo@acme.example", roles: ["billing"] }],
    addresses: [{ id: randomUUID(), kind: "billing", lines: ["1 Main St"], city: "Tulsa", region: "OK", postalCode: "74103", country: "US", isDefault: true }],
  } } });
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return id;
}

/**
 * What the stores write that the new keys and the party check read: an
 * invoice paid in part and voided (a settlement and its release); a EUR
 * settlement that owns a currency difference journal and a tax journal,
 * released with both reversed; and a plain journal to reverse later.
 */
async function fill(o: Org, pool: SqlPool, tag: string) {
  const i = o.ids;
  const acme = await customer(o, `acme-${tag}`);
  const docs = new PgDocumentStore(pool, o.orgId);
  const service = new DocumentService(docs, o.engine, { now: () => "2026-12-03T20:00:00.000Z" });
  const payments = new PaymentService(docs, o.engine);
  const d = saved(await service.saveDraft({ kind: "invoice", direction: "sales", principalId: i.michael!,
    header: { entityId: i.us!, partyId: acme, documentDate: "2026-12-03", dueDate: "2027-01-02" },
    lines: [{ accountId: i.software!, description: "Fee", quantity: "1", unitPrice: "100.00" }] }));
  saved(await service.approve(d.documentId, 1, i.michael!));
  const item = (await docs.openItemsFor(d.documentId))[0]!.item.id;
  const pay = await payments.record({ key: `pay-${tag}`, principalId: i.michael!, entityId: i.us!, partyId: acme, role: "customer", direction: "in",
    date: "2026-12-05", currency: "USD", amount: "60.00", via: { accountId: i.cash! }, applications: [{ itemId: item, amount: "60.00" }] });
  if (pay.status !== "posted") throw new Error(JSON.stringify(pay));
  saved(await service.void(d.documentId, 1, i.michael!));

  const eur = (id: string) => ({ id, entityId: i.uk!, partyId: acme, controlAccountId: i.receivables!, subledger: "receivables", currency: "EUR", openedOn: "2026-12-01" });
  const ar = (amount: bigint, itemId: string, extra: object = {}) => ({ accountId: i.receivables!, amount, currency: "EUR", partyId: acme, subledgerRecordId: itemId, ...extra });
  const dr = randomUUID(), cr = randomUUID(), st = randomUUID();
  const settled = await o.engine.submit({
    mode: "post", key: `settle-${tag}`, principalId: i.controller!, source: { type: "money.in" }, openItems: [eur(dr), eur(cr)],
    settlements: [{ id: st, entityId: i.uk!, type: "cash", debitItemId: dr, creditItemId: cr, amount: 10000n, functionalAmount: 8333n, date: "2026-12-03", differenceJournal: 2, taxJournal: 3 }],
    journals: [
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [ar(10000n, dr), { accountId: i.software!, amount: -10000n, currency: "EUR" }] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.eurBank!, amount: 10000n, currency: "EUR", rate: "0.8333" }, ar(-10000n, cr, { rate: "0.8333" })] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", type: "settlement", lines: [{ accountId: i.fx!, amount: 0n, functionalAmount: 17n, partyId: acme }, ar(0n, dr, { functionalAmount: -17n })] },
      { entityId: i.uk!, effectiveDate: "2026-12-03", lines: [{ accountId: i.supplies!, amount: 500n }, { accountId: i.software!, amount: -500n }] },
    ],
  });
  if (settled.status !== "posted") throw new Error(JSON.stringify(settled));
  const [, , difference, tax] = settled.journalIds as [string, string, string, string];
  const reversal = async (id: string): Promise<DraftJournal> => reversalDraft((await o.store.loadJournal(id))!);
  const release: SettlementDraft = { id: randomUUID(), entityId: i.uk!, type: "cash", debitItemId: dr, creditItemId: cr, amount: -10000n, functionalAmount: -8333n, date: "2026-12-03", releasesSettlementId: st };
  const released = await o.engine.submit({ mode: "post", key: `release-${tag}`, principalId: i.controller!, source: { type: "settlement.release" },
    journals: [await reversal(difference), await reversal(tax)], settlements: [release] });
  if (released.status !== "posted") throw new Error(JSON.stringify(released));

  const plain = await o.engine.submit({ mode: "post", key: `plain-${tag}`, principalId: i.michael!, source: { type: "manual_journal" },
    journals: [{ entityId: i.us!, effectiveDate: "2026-12-03", lines: [{ accountId: i.supplies!, amount: 700n }, { accountId: i.cash!, amount: -700n }] }] });
  if (plain.status !== "posted") throw new Error(JSON.stringify(plain));
  return { acme, plainJournal: plain.journalIds[0]! };
}

/** Every row of the tables 0042 and 0043 touch or check against, as the owner reads them. */
async function rows(owner: pg.Pool): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const t of ["journal", "journal_line", "open_item", "settlement", "audit_log", "audit_chain", "party", "party_role", "party_contact", "party_address", "document"]) {
    out[t] = (await owner.query(`select to_jsonb(t) as r from ${t} t order by to_jsonb(t)::text`)).rows.map((r) => r.r);
  }
  return out;
}

/** The foreign keys that point at party: their table, name and definition, and the unique index each one uses. */
async function partyKeys(owner: pg.Pool) {
  const { rows: keys } = await owner.query(
    `select c.conrelid::regclass::text as tbl, c.conname as name, pg_get_constraintdef(c.oid) as def, c.convalidated as valid,
            c.conindid::regclass::text as index
       from pg_constraint c where c.contype = 'f' and c.confrelid = 'party'::regclass order by 1, 2`);
  return keys as { tbl: string; name: string; def: string; valid: boolean; index: string }[];
}

async function functionPath(owner: pg.Pool, fn: string): Promise<string[] | null> {
  const { rows: r } = await owner.query("select proconfig from pg_proc where oid = $1::regprocedure", [fn]);
  return r[0]!.proconfig as string[] | null;
}

if (!DATABASE_URL) {
  describe("Migrations 0042 and 0043 on a database with data", () => {
    it("is skipped: set DATABASE_URL to run it", () => {});
  });
} else {
  describe("Migrations 0042 and 0043 on a database with data", () => {
    it("apply after every other migration, keep every row, and the stores go on working", async () => {
      const db: HeldDatabase = await heldDatabase();
      try {
        // As on a database that took 0027 before 0021: the party keys use 0027's unique key, which 0043 drops.
        const keysBefore = await partyKeys(db.owner);
        expect(keysBefore.filter((k) => k.index === "party_id_org_key").map((k) => k.name))
          .toEqual(expect.arrayContaining(["journal_line_party_fk", "open_item_party_fk", "party_contact_party_id_org_id_fkey", "party_role_party_fk"]));
        const o = await newOrg(db.pool);
        const other = await newOrg(db.pool);
        const w = await fill(o, db.pool, "a");
        await fill(other, db.pool, "b");
        const before = await rows(db.owner);

        await db.applyHeld();

        // Every row is as it was.
        expect(await rows(db.owner)).toEqual(before);
        // The party keys are the same keys, checked, on the one unique key left.
        const keysAfter = await partyKeys(db.owner);
        expect(keysAfter.map(({ tbl, name, def }) => ({ tbl, name, def }))).toEqual(keysBefore.map(({ tbl, name, def }) => ({ tbl, name, def })));
        expect(keysAfter.every((k) => k.valid && k.index === (k.name === "party_parent_id_fkey" ? "party_pkey" : "party_org_id_id_uq"))).toBe(true);
        const { rows: uniques } = await db.owner.query("select conname from pg_constraint where conrelid = 'party'::regclass and contype = 'u'");
        expect(uniques.map((r) => r.conname)).toEqual(["party_org_id_id_uq"]);
        // ... and still refuse another organization's party.
        await expect(db.owner.query("insert into party_contact (party_id, id, org_id, position, name) values ($1, $2, $3, 0, 'Jo')",
          [w.acme, randomUUID(), other.orgId])).rejects.toMatchObject({ code: "23503" });
        expect(await functionPath(db.owner, "check_subledger_line()")).toEqual(["search_path=pg_catalog, public, pg_temp"]);

        // The stores go on working, under the new keys and the party check.
        await fill(o, db.pool, "c");
        expect((await o.engine.reverse({ journalId: w.plainJournal, key: "reverse-old", principalId: o.ids.michael! })).status).toBe("posted");
        for (const org of [o, other]) {
          const reader = await org.store.reader();
          expect(checkInvariants(reader)).toEqual([]);
          expect(verifyChains(reader.allJournals(), reader.chainHeads()).ok).toBe(true);
        }
      } finally {
        await db.drop();
      }
    }, BUILD_TIMEOUT);

    it("0042 stops, and changes nothing, when a posted line names an item but carries another party", async () => {
      const db: HeldDatabase = await heldDatabase();
      try {
        const o = await newOrg(db.pool);
        const { acme } = await fill(o, db.pool, "a");
        const other = await customer(o, "other");
        // Before #107 a direct posting could do this; written here as the owner, so the test doesn't depend on that engine.
        const { rows: [acmeItem] } = await db.owner.query("select id from open_item where org_id = $1 and party_id = $2 and entity_id = $3 limit 1", [o.orgId, acme, o.ids.us]);
        const journal = randomUUID();
        const c = await db.owner.connect();
        try {
          await c.query("begin");
          const { rows: [p] } = await c.query(
            "insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result) values ($1, 'natural', 'bad-party', $2, $3, '{}') returning id",
            [o.orgId, "e".repeat(64), o.ids.michael]);
          await c.query(
            `insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                                  journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
             select $1, $2, $3, $4, $5, c.last_sequence_no + 1, '2026-12-03', $6, now(), 'standard', 'receivables', 'money.in', $7, 'USD', 'USD',
                    c.last_hash, $8
               from entity_chain c where c.entity_id = $4`,
            [journal, o.orgId, p.id, o.ids.us, o.ids.base, o.ids.dec, o.ids.michael, "b".repeat(64)]);
          const set = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
          for (const [n, account, amount, party, item, kind] of [
            [1, o.ids.receivables, 100, other, acmeItem.id, "receivables"], [2, o.ids.software, -100, null, null, null],
          ] as const) {
            await c.query(
              `insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                         dimension_set_id, party_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                         reporting_scale, reporting_amount, tax_code, subledger_kind, subledger_record_id)
               values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, '2026-12-03', $7, $8, $9, 'USD', 2, $10, 2, $10, 2, $10, 'OUT_OF_SCOPE', $11, $12)`,
              [journal, n, o.orgId, o.ids.us, o.ids.base, o.ids.dec, account, set, party, amount, kind, item]);
          }
          await c.query("commit");
        } finally {
          c.release();
        }
        const before = await rows(db.owner);

        await expect(db.applyHeld()).rejects.toThrow(`Lines that name an open item carry another party than the item's, in journals: ${journal}`);

        expect(await rows(db.owner)).toEqual(before);
        expect(await functionPath(db.owner, "check_subledger_line()")).toBeNull();
        expect(await functionPath(db.owner, "refuse_change()")).toBeNull();
      } finally {
        await db.drop();
      }
    }, BUILD_TIMEOUT);
  });
}
