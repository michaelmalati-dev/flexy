// Creating an organization. The organization row and its first admin are the
// root of trust: there is no principal yet to run a command, so these two rows
// are written directly. Everything after them, starting with the base layer
// and the default book, goes through audited commands (CTL-6).

import { randomUUID } from "node:crypto";
import { CommandEngine, textErrors, uuidv7, type Id } from "@flexy/ledger";
import { beginAppTransaction } from "./app-role";
import { PgLedgerStore, type SqlPool } from "./pg-store";

export interface NewOrganization {
  name: string;
  reportingCurrency: string;
  owner: { name: string };
}

export interface CreatedOrganization {
  orgId: Id;
  ownerId: Id;
  baseLayerId: Id;
  bookId: Id;
  store: PgLedgerStore;
}

export async function createOrganization(pool: SqlPool, input: NewOrganization): Promise<CreatedOrganization> {
  // Its text is checked before anything is written, as a command's is (#99).
  const bad = [...textErrors(input.name, "name"), ...textErrors(input.reportingCurrency, "reportingCurrency"), ...textErrors(input.owner.name, "owner.name")][0];
  if (bad) throw new Error(`${bad.code}: ${bad.field}: ${bad.message}`);
  const orgId = uuidv7();
  const ownerId = uuidv7();
  const client = await pool.connect();
  let broken = false;
  try {
    // The new organization's ID scopes the transaction, so row-level
    // security admits exactly its own first two rows.
    await beginAppTransaction(client, orgId);
    await client.query("insert into organization (id, name, reporting_currency) values ($1, $2, $3)",
      [orgId, input.name, input.reportingCurrency]);
    await client.query(
      "insert into principal (id, org_id, kind, name, roles) values ($1, $2, 'person', $3, '{admin}')",
      [ownerId, orgId, input.owner.name]);
    await client.query("commit");
  } catch (e) {
    try { await client.query("rollback"); } catch { broken = true; }
    throw e;
  } finally {
    client.release(broken ? true : undefined);
  }

  const store = new PgLedgerStore(pool, orgId);
  const commands = new CommandEngine(store);
  const baseLayerId = uuidv7();
  const bookId = uuidv7();
  const setup = [
    { key: `bootstrap:layer:${randomUUID()}`, command: { type: "layer.create", layer: { id: baseLayerId, code: "BASE", kind: "base" } } },
    { key: `bootstrap:book:${randomUUID()}`, command: { type: "book.create", book: { id: bookId, code: "GAAP", layerIds: [baseLayerId] } } },
  ] as const;
  for (const { key, command } of setup) {
    const r = await commands.execute({ key, principalId: ownerId, command });
    if (r.status !== "done") throw new Error(`Bootstrap failed: ${JSON.stringify(r)}`);
  }
  return { orgId, ownerId, baseLayerId, bookId, store };
}
