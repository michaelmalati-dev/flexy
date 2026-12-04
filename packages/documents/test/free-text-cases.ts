// Every free-text field the commands, documents, payments and tax returns
// accept, as one table (#99). `mismatchesOf` runs a field with text no store
// can keep, with one character too many, and with clean text at its cap, and
// lists every outcome that isn't the expected one. The memory store's test and
// the Postgres test run the same table, so both stores must give the same
// refusals with the same codes (the QA plan's parity rule). A field with a
// text rule of its own (contacts, addresses, receipt references and mileage
// rate reasons) refuses with its own code.

import type { CommandEngine, CommandResult, PostingEngine, PostingRequest, PostingResult, SetupCommand } from "@flexy/ledger";
import type { DocumentResult, DocumentService, DocumentStore, MoneyResult, PaymentService, PreparedReturn, TaxReturnService } from "../src";

export interface TextWorld {
  engine: PostingEngine;
  commands: CommandEngine;
  service: DocumentService;
  payments: PaymentService;
  returns: TaxReturnService;
  docs: DocumentStore;
  ids: {
    /** An admin person. */
    michael: string;
    /** A person with the close_periods role. */
    closer: string;
    us: string; cal: string;
    /** A closed general-ledger period of `us`, with a lock holder. */
    nov: string;
    cash: string; software: string; receivables: string; rounding: string; badDebt: string;
    /** A customer, and an employee with no login. */
    acme: string; employee: string;
    dimension: string; value: string; item: string;
    /** An approved sales invoice at 100.00, with no tax, and its open item. */
    invoice: string; invoiceItem: string;
  };
  /** A new UUID. */
  fresh: () => string;
}

type Outcome = PostingResult | CommandResult | DocumentResult | MoneyResult | PreparedReturn | { status: string; errors?: { code: string; field?: string | undefined }[] };

export interface FreeTextCase {
  field: string;
  /** Where the refusal points. */
  path: string;
  /** The code a field with a text rule of its own refuses with. Otherwise TEXT_INVALID. */
  code?: string;
  /**
   * "storable": the field reaches the engine, or names what setup already holds, so only what no store can
   * keep is refused (NUL, unpaired surrogates); other control characters and noncharacters are taken, and
   * there is no cap. Otherwise the rule for new text applies.
   */
  rule?: "storable";
  /** The field's length cap (TEXT_CAPS). None where the field has its own rules (contacts and addresses). */
  cap?: number;
  /** Clean text the field takes; it is padded to the cap. */
  clean?: string;
  run: (w: TextWorld, text: string) => Promise<Outcome>;
}

/** Text no store can keep, and why. */
export const UNSTORABLE: Readonly<Record<string, string>> = {
  "NUL": "a\u0000b",
  "an unpaired high surrogate": "a\ud800b",
  "an unpaired low surrogate": "a\udc00b",
};

/** Text Postgres keeps, but new text may not hold: refused where new text arrives, by choice. */
export const NOT_ALLOWED: Readonly<Record<string, string>> = {
  "a noncharacter": "a\uffffb",
  "a control character": "a\u0007b",
  "a C1 control": "a\u0085b",
};

const DATE = "2026-12-03";
const cmd = (w: TextWorld, command: SetupCommand, key = w.fresh(), principalId = w.ids.michael) => w.commands.execute({ key, principalId, command });

function manual(w: TextWorld, over: { key?: string; description?: string; line?: string; source?: PostingRequest["source"]; unit?: string } = {}): PostingRequest {
  return {
    mode: "post", key: over.key ?? w.fresh(), principalId: w.ids.michael, source: over.source ?? { type: "manual_journal" },
    journals: [{ entityId: w.ids.us, effectiveDate: DATE, description: over.description, lines: [
      { accountId: w.ids.cash, amount: 1000n, currency: "USD", description: over.line, quantity: over.unit === undefined ? undefined : { value: 1n, scale: 0, unit: over.unit } },
      { accountId: w.ids.software, amount: -1000n, currency: "USD" },
    ] }],
  };
}

const newAccount = (w: TextWorld, over: { code?: string; name?: string }) => ({
  type: "account.create" as const,
  account: { id: w.fresh(), code: over.code ?? w.fresh().slice(0, 8), name: over.name ?? "Account", type: "expense" as const, statistical: false, activeFrom: "2020-01-01", dimensionRules: {} },
});

async function partyVersion(w: TextWorld): Promise<number> {
  return (await w.docs.setup()).party(w.ids.acme)!.version;
}

async function contact(w: TextWorld, over: { name?: string; email?: string; phone?: string }) {
  return cmd(w, { type: "party.update", partyId: w.ids.acme, expectedVersion: await partyVersion(w), changes: {
    contacts: [{ id: w.fresh(), name: over.name ?? "Jo Park", email: over.email, phone: over.phone, roles: ["billing"] }],
  } });
}

async function address(w: TextWorld, over: { line?: string; city?: string; label?: string }) {
  return cmd(w, { type: "party.update", partyId: w.ids.acme, expectedVersion: await partyVersion(w), changes: {
    addresses: [{ id: w.fresh(), kind: "billing", label: over.label, lines: [over.line ?? "1 Main St"], city: over.city ?? "Tulsa", country: "US" }],
  } });
}

function draft(w: TextWorld, over: { memo?: string; reference?: string; description?: string; billToLine?: string; shipToCity?: string }) {
  return w.service.saveDraft({
    kind: "invoice", direction: "sales", principalId: w.ids.michael,
    header: {
      entityId: w.ids.us, partyId: w.ids.acme, documentDate: DATE, memo: over.memo, reference: over.reference,
      billTo: over.billToLine === undefined ? undefined : { lines: [over.billToLine], country: "US" },
      shipTo: over.shipToCity === undefined ? undefined : { lines: ["9 Port Rd"], city: over.shipToCity, country: "US" },
    },
    lines: [{ accountId: w.ids.software, description: over.description ?? "Work", quantity: "1", unitPrice: "10.00" }],
  });
}

const futureRates = new WeakMap<TextWorld, Promise<unknown>>();
/** A mileage rate not yet in force, added once: what a withdrawal can take back. */
function futureRate(w: TextWorld): Promise<unknown> {
  if (!futureRates.has(w)) {
    futureRates.set(w, cmd(w, { type: "mileageRate.add", rate: { entityId: w.ids.us, unit: "km", currency: "USD", rate: "0.45", from: "2027-02-01" } }).then((r) => {
      if (r.status !== "done") throw new Error(JSON.stringify(r));
    }));
  }
  return futureRates.get(w)!;
}

const returns = new WeakMap<TextWorld, Map<string, Promise<string>>>();
/** A nil return for an authority of its own, filed once: what a remittance can close. */
function filedReturn(w: TextWorld, authority: string): Promise<string> {
  const mine = returns.get(w) ?? new Map<string, Promise<string>>();
  returns.set(w, mine);
  if (!mine.has(authority)) {
    mine.set(authority, (async () => {
      const p = await w.returns.prepare({ entityId: w.ids.us, authorities: [authority], from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") throw new Error(JSON.stringify(p));
      const f = await w.returns.file({ prepared: p, principalId: w.ids.michael, filedOn: "2026-12-31" });
      if (f.status !== "filed") throw new Error(JSON.stringify(f));
      return p.id;
    })());
  }
  return mine.get(authority)!;
}

export const FREE_TEXT_CASES: readonly FreeTextCase[] = [
  // ---- A posting, as any caller sends it to the engine: its key is new text; the rest may carry text
  // copied from stored records, so it is only held to what a store can keep (review of #115) ----
  { field: "posting key", path: "key", cap: 200, run: (w, t) => w.engine.submit(manual(w, { key: t })) },
  { field: "journal description", path: "journals.0.description", rule: "storable", run: (w, t) => w.engine.submit(manual(w, { description: t })) },
  { field: "journal line description", path: "journals.0.lines.0.description", rule: "storable", run: (w, t) => w.engine.submit(manual(w, { line: t })) },
  // A journal's source and a line's unit keep #108's own rules and codes.
  { field: "journal source type", path: "source.type", code: "SOURCE_INVALID", run: (w, t) => w.engine.submit(manual(w, { source: { type: t } })) },
  { field: "journal source ID", path: "source.id", code: "SOURCE_INVALID", run: (w, t) => w.engine.submit(manual(w, { source: { type: "manual_journal", id: t } })) },
  { field: "journal line unit", path: "quantity.unit", code: "QUANTITY_INVALID", run: (w, t) => w.engine.submit(manual(w, { unit: t })) },
  {
    field: "open item reference", path: "openItems.0.reference", rule: "storable",
    run: (w, t) => {
      const item = w.fresh();
      return w.engine.submit({
        mode: "post", key: w.fresh(), principalId: w.ids.michael, source: { type: "import" }, module: "receivables",
        journals: [{ entityId: w.ids.us, effectiveDate: DATE, lines: [
          { accountId: w.ids.receivables, amount: 1000n, currency: "USD", partyId: w.ids.acme, subledgerRecordId: item },
          { accountId: w.ids.software, amount: -1000n, currency: "USD" },
        ] }],
        openItems: [{ id: item, entityId: w.ids.us, partyId: w.ids.acme, controlAccountId: w.ids.receivables, subledger: "receivables", currency: "USD", openedOn: DATE, kind: "invoice", reference: t }],
      });
    },
  },
  {
    field: "filed return reference (a raw filing)", path: "taxReturn.taxReturn.reference", rule: "storable",
    run: (w, t) => w.engine.submit({
      mode: "post", key: w.fresh(), principalId: w.ids.michael, source: { type: "tax.return.file" }, journals: [],
      taxReturn: { action: "file", taxReturn: { id: w.fresh(), entityId: w.ids.us, authorities: ["Raw"], from: "2026-12-01", to: "2026-12-31",
        status: "filed", entryIds: [], amountDue: 0n, figures: {}, filedBy: w.ids.michael, filedOn: "2026-12-31", reference: t } },
    }),
  },

  // ---- Setup commands ----
  { field: "command key", path: "key", cap: 200, run: (w, t) => cmd(w, newAccount(w, {}), t) },
  { field: "account name", path: "account.name", cap: 200, run: (w, t) => cmd(w, newAccount(w, { name: t })) },
  { field: "account code", path: "account.code", cap: 100, run: (w, t) => cmd(w, newAccount(w, { code: t })) },
  { field: "account name, changed", path: "changes.name", cap: 200, run: (w, t) => cmd(w, { type: "account.update", accountId: w.ids.software, changes: { name: t } }) },
  { field: "account code, changed", path: "code", cap: 100, run: (w, t) => cmd(w, { type: "account.changeCode", accountId: w.ids.rounding, code: t, effectiveDate: "2026-12-15" }) },
  { field: "dimension code", path: "dimension.code", cap: 100, run: (w, t) => cmd(w, { type: "dimension.create", dimension: { id: w.fresh(), code: t, name: "Region", balancing: false } }) },
  { field: "dimension name", path: "dimension.name", cap: 200, run: (w, t) => cmd(w, { type: "dimension.create", dimension: { id: w.fresh(), code: w.fresh().slice(0, 8), name: t, balancing: false } }) },
  {
    field: "dimension value code", path: "value.code", cap: 100,
    run: (w, t) => cmd(w, { type: "dimensionValue.create", value: { id: w.fresh(), dimensionId: w.ids.dimension, code: t, name: "West", activeFrom: "2020-01-01", acceptsPostings: true } }),
  },
  {
    field: "dimension value name", path: "value.name", cap: 200,
    run: (w, t) => cmd(w, { type: "dimensionValue.create", value: { id: w.fresh(), dimensionId: w.ids.dimension, code: w.fresh().slice(0, 8), name: t, activeFrom: "2020-01-01", acceptsPostings: true } }),
  },
  { field: "dimension value name, changed", path: "changes.name", cap: 200, run: (w, t) => cmd(w, { type: "dimensionValue.update", valueId: w.ids.value, changes: { name: t } }) },
  {
    field: "entity code", path: "entity.code", cap: 100,
    run: (w, t) => cmd(w, { type: "entity.create", entity: { id: w.fresh(), code: t, name: "Branch", kind: "legal", functionalCurrency: "USD", calendarId: w.ids.cal, roundingAccountId: w.ids.rounding } }),
  },
  {
    field: "entity name", path: "entity.name", cap: 200,
    run: (w, t) => cmd(w, { type: "entity.create", entity: { id: w.fresh(), code: w.fresh().slice(0, 8), name: t, kind: "legal", functionalCurrency: "USD", calendarId: w.ids.cal, roundingAccountId: w.ids.rounding } }),
  },
  { field: "entity name, changed", path: "changes.name", cap: 200, run: (w, t) => cmd(w, { type: "entity.update", entityId: w.ids.us, changes: { name: t } }) },
  { field: "calendar name", path: "calendar.name", cap: 200, run: (w, t) => cmd(w, { type: "calendar.create", calendar: { id: w.fresh(), name: t, kind: "monthly", startMonth: 1 }, fiscalYears: [2030] }) },
  { field: "principal name", path: "principal.name", cap: 200, run: (w, t) => cmd(w, { type: "principal.create", principal: { id: w.fresh(), kind: "person", name: t, roles: [] } }) },
  { field: "principal role", path: "principal.roles.0", cap: 100, run: (w, t) => cmd(w, { type: "principal.create", principal: { id: w.fresh(), kind: "person", name: "Pat", roles: [t] } }) },
  { field: "party name", path: "party.name", cap: 200, run: (w, t) => cmd(w, { type: "party.create", party: { id: w.fresh(), name: t, roles: [] } }) },
  { field: "party tax ID", path: "party.taxId", cap: 100, run: (w, t) => cmd(w, { type: "party.create", party: { id: w.fresh(), name: "Globex", taxId: t, roles: [] } }) },
  { field: "party email", path: "party.email", cap: 254, run: (w, t) => cmd(w, { type: "party.create", party: { id: w.fresh(), name: "Globex", email: t, roles: [] } }) },
  { field: "party name, changed", path: "changes.name", cap: 200, run: async (w, t) => cmd(w, { type: "party.update", partyId: w.ids.acme, changes: { name: t } }) },
  // Contacts and addresses keep their own rules and codes (#66): one line, 200 characters.
  { field: "contact name", path: "contacts[0].name", code: "CONTACT_INVALID", run: (w, t) => contact(w, { name: t }) },
  { field: "contact email", path: "contacts[0].email", code: "EMAIL_INVALID", clean: "jø@acme.example", run: (w, t) => contact(w, { email: t }) },
  { field: "contact phone", path: "contacts[0].phone", code: "PHONE_INVALID", clean: "+1 918 555 0100", run: (w, t) => contact(w, { phone: t }) },
  { field: "address line", path: "addresses[0].lines", code: "ADDRESS_INVALID", run: (w, t) => address(w, { line: t }) },
  { field: "address city", path: "addresses[0].city", code: "ADDRESS_INVALID", run: (w, t) => address(w, { city: t }) },
  { field: "address label", path: "addresses[0].label", code: "ADDRESS_INVALID", run: (w, t) => address(w, { label: t }) },
  {
    field: "item code", path: "item.code", cap: 100,
    run: (w, t) => cmd(w, { type: "item.create", item: { id: w.fresh(), code: t, name: "Gadget", unit: "each", currency: "USD", incomeAccountId: w.ids.software, tracked: false } }),
  },
  {
    field: "item name", path: "item.name", cap: 200,
    run: (w, t) => cmd(w, { type: "item.create", item: { id: w.fresh(), code: w.fresh().slice(0, 8), name: t, unit: "each", currency: "USD", incomeAccountId: w.ids.software, tracked: false } }),
  },
  {
    field: "item unit", path: "item.unit", cap: 100,
    run: (w, t) => cmd(w, { type: "item.create", item: { id: w.fresh(), code: w.fresh().slice(0, 8), name: "Gadget", unit: t, currency: "USD", incomeAccountId: w.ids.software, tracked: false } }),
  },
  { field: "item name, changed", path: "changes.name", cap: 200, run: (w, t) => cmd(w, { type: "item.update", itemId: w.ids.item, changes: { name: t } }) },
  { field: "tax code", path: "code", cap: 100, run: (w, t) => cmd(w, { type: "taxCode.create", code: t, name: "Exempt", kind: "exempt" }) },
  { field: "tax code name", path: "name", cap: 200, run: (w, t) => cmd(w, { type: "taxCode.create", code: w.fresh().slice(0, 8), name: t, kind: "exempt" }) },
  {
    field: "tax component name", path: "components.0.name", cap: 200,
    run: (w, t) => cmd(w, { type: "taxCode.create", code: w.fresh().slice(0, 8), name: "Levy", kind: "taxable", components: [
      { id: "levy", name: t, authority: "County", accountId: w.ids.rounding, rates: [{ from: "2026-01-01", rate: "0.01" }] }] }),
  },
  {
    field: "tax authority", path: "components.0.authority", cap: 100,
    run: (w, t) => cmd(w, { type: "taxCode.create", code: w.fresh().slice(0, 8), name: "Levy", kind: "taxable", components: [
      { id: "levy", name: "Levy", authority: t, accountId: w.ids.rounding, rates: [{ from: "2026-01-01", rate: "0.01" }] }] }),
  },
  { field: "rate source", path: "rate.source", cap: 200, run: (w, t) => cmd(w, { type: "rate.add", rate: { from: "EUR", to: "USD", date: "2026-12-20", type: "daily", rate: "1.05", source: t } }) },
  {
    field: "reopen reason", path: "reason", cap: 500,
    run: (w, t) => cmd(w, { type: "period.requestReopen", requestId: w.fresh(), entityId: w.ids.us, periodId: w.ids.nov, module: "gl", status: "open", reason: t }, w.fresh(), w.ids.closer),
  },
  {
    field: "lock takeover reason", path: "reason", cap: 500,
    run: (w, t) => cmd(w, { type: "period.reassignLock", entityId: w.ids.us, periodId: w.ids.nov, module: "gl", lockHolderId: w.ids.closer, reason: t }),
  },
  // A mileage rate's reason keeps its own rule and code (#107): one line, 500 characters.
  {
    field: "mileage rate reason", path: "reason", code: "REASON_INVALID",
    run: (w, t) => cmd(w, { type: "mileageRate.add", rate: { entityId: w.ids.us, unit: "mi", currency: "USD", rate: "0.70", from: "2027-01-01" }, reason: t }),
  },
  {
    field: "mileage rate withdrawal reason", path: "reason", code: "REASON_INVALID",
    run: async (w, t) => {
      await futureRate(w);
      return cmd(w, { type: "mileageRate.withdraw", entityId: w.ids.us, unit: "km", currency: "USD", from: "2027-02-01", reason: t });
    },
  },

  // ---- Documents ----
  { field: "document memo", path: "memo", cap: 4000, run: (w, t) => draft(w, { memo: t }) },
  { field: "document reference", path: "reference", cap: 200, run: (w, t) => draft(w, { reference: t }) },
  { field: "document line description", path: "description", cap: 4000, run: (w, t) => draft(w, { description: t }) },
  { field: "document bill-to line", path: "billTo.lines", code: "ADDRESS_INVALID", run: (w, t) => draft(w, { billToLine: t }) },
  { field: "document ship-to city", path: "shipTo.city", code: "ADDRESS_INVALID", run: (w, t) => draft(w, { shipToCity: t }) },
  // A receipt reference keeps its own rule and code (#107): one line, 500 characters.
  {
    field: "receipt reference", path: "receipt", code: "RECEIPT_INVALID",
    run: (w, t) => w.service.saveDraft({
      kind: "expense_claim", direction: "purchase", principalId: w.ids.michael, header: { entityId: w.ids.us, partyId: w.ids.employee, documentDate: DATE },
      lines: [{ accountId: w.ids.software, description: "Taxi", quantity: "1", unitPrice: "23.45", receipt: t }],
    }),
  },
  {
    field: "corrected memo", path: "memo", cap: 4000,
    run: async (w, t) => w.service.correct({
      documentId: w.ids.invoice, expectedVersion: (await w.docs.loadDocument(w.ids.invoice))!.currentVersion, kind: "invoice", direction: "sales", principalId: w.ids.michael,
      header: { entityId: w.ids.us, partyId: w.ids.acme, documentDate: DATE, memo: t },
      lines: [{ accountId: w.ids.software, description: "Work", quantity: "1", unitPrice: "100.00" }],
    }),
  },

  // ---- Payments ----
  {
    field: "payment key", path: "key", cap: 200,
    run: (w, t) => w.payments.record({ key: t, principalId: w.ids.michael, entityId: w.ids.us, partyId: w.ids.acme, role: "customer", direction: "in", date: DATE, currency: "USD", amount: "1.00", via: { accountId: w.ids.cash } }),
  },
  {
    field: "payment reference", path: "reference", cap: 200,
    run: (w, t) => w.payments.record({ key: w.fresh(), principalId: w.ids.michael, entityId: w.ids.us, partyId: w.ids.acme, role: "customer", direction: "in", date: DATE, currency: "USD", amount: "1.00", via: { accountId: w.ids.cash }, reference: t }),
  },
  {
    field: "write-off reason", path: "reason", cap: 500,
    run: (w, t) => w.payments.adjust({ key: w.fresh(), principalId: w.ids.michael, itemId: w.ids.invoiceItem, amount: "0.01", accountId: w.ids.badDebt, type: "write_off", date: DATE, reason: t }),
  },

  // ---- Tax returns ----
  // A return's authorities name what tax codes already hold.
  { field: "return authority", path: "authorities.0", rule: "storable", run: (w, t) => w.returns.prepare({ entityId: w.ids.us, authorities: [t], from: "2026-12-01", to: "2026-12-31" }) },
  {
    field: "filing reference", path: "reference", cap: 200,
    run: async (w, t) => {
      const p = await w.returns.prepare({ entityId: w.ids.us, authorities: ["Filing"], from: "2026-12-01", to: "2026-12-31" });
      if (p.status !== "prepared") return p;
      return w.returns.file({ prepared: p, principalId: w.ids.michael, filedOn: "2026-12-31", reference: t });
    },
  },
  { field: "remittance key", path: "key", cap: 200, run: async (w, t) => w.returns.remit({ key: t, principalId: w.ids.michael, returnId: await filedReturn(w, "Remit"), date: "2026-12-31", viaAccountId: w.ids.cash }) },
];

const OK = new Set(["posted", "done", "saved", "prepared", "filed"]);

function outcome(r: Outcome): string {
  if (r.status === "refused" && "errors" in r && r.errors) return r.errors.map((e) => `${e.code} at ${e.field ?? "?"}`).join("; ");
  return OK.has(r.status) ? "ok" : r.status;
}

async function attempt(c: FreeTextCase, w: TextWorld, text: string): Promise<string> {
  try {
    return outcome(await c.run(w, text));
  } catch (e) {
    return `threw ${(e as Error).message.split("\n")[0]!.slice(0, 120)}`;
  }
}

/**
 * Runs one case, and lists what didn't come out as it should: each kind of
 * unstorable text refused as TEXT_INVALID (or the field's own code) at the
 * field; text Postgres keeps but new text may not hold refused the same way,
 * or taken where only the storable rule applies; a character past the cap
 * refused as TEXT_TOO_LONG; and clean text at the cap accepted.
 */
export async function mismatchesOf(w: TextWorld, c: FreeTextCase): Promise<string[]> {
  const out: string[] = [];
  const refused = `${c.code ?? "TEXT_INVALID"} at ${c.path}`;
  for (const [what, text] of Object.entries(UNSTORABLE)) {
    const got = await attempt(c, w, text);
    if (got !== refused) out.push(`with ${what}: ${got}`);
  }
  for (const [what, text] of Object.entries(NOT_ALLOWED)) {
    const got = await attempt(c, w, text);
    if (got !== (c.rule === "storable" ? "ok" : refused)) out.push(`with ${what}: ${got}`);
  }
  if (c.cap !== undefined) {
    const got = await attempt(c, w, "x".repeat(c.cap + 1));
    if (got !== `TEXT_TOO_LONG at ${c.path}`) out.push(`one past its cap: ${got}`);
  }
  // Accents, an emoji and a line's worth of plain text: what a person types, kept as typed.
  const clean = c.clean ?? `Ünïcödé 😀 ${c.field}`.slice(0, c.cap ?? Infinity);
  const got = await attempt(c, w, c.cap !== undefined ? clean.padEnd(c.cap, "x") : clean);
  if (got !== "ok") out.push(`clean${c.cap !== undefined ? " at its cap" : ""}: ${got}`);
  return out;
}
