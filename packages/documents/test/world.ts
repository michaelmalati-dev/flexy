// Shared setup for the documents tests: the ledger fixture company plus
// payables and employee claims accounts, four parties, two items, and tax
// registrations with the fixture's authorities, all made by audited commands.

import { CommandEngine, PostingEngine, type CommandResult, type Id, type IsoDate, type SetupCommand } from "@flexy/ledger";
import { DocumentService, InMemoryDocumentStore, PaymentService, type Direction, type DocumentKind, type SaveDraftRequest } from "../src";
import { A, DEPT, MICHAEL, SALES_DEPT, UK, US, setup } from "../../ledger/test/fixtures";

export const AP = "acct-2000";
/** What the business owes its employees for their expense claims (DOC-15). */
export const CLAIMS = "acct-2150";
/** FX is the fixture entities' realized currency gain and loss account (A.realizedFx). */
export const DISCOUNTS = "acct-4900", FX = "acct-7900", TRANSIT = "acct-1050", BADDEBT = "acct-6900";
export const RECEIPTS_TRANSIT = "acct-1060", FEES = "acct-6950";
export const DEPOSITS = "acct-2300", REFUNDABLE = "acct-2310", ADVANCES = "acct-1400";
export const ACME = "party-acme", PAPERCO = "party-paperco", BOTH = "party-both", ANN = "party-ann";
export const CONSULT = "item-consult", WIDGET = "item-widget";

export async function world() {
  const { store } = setup();
  const commands = new CommandEngine(store);
  let n = 0;
  const cmd = (command: SetupCommand) => commands.execute({ key: `c${n++}`, principalId: MICHAEL, command });
  const must = async (command: SetupCommand) => {
    const r = await cmd(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await must({ type: "account.create", account: { id: AP, code: "2000", name: "Accounts payable", type: "liability", statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, controlSubledger: "payables" } });
  const acct = (id: string, code: string, name: string, type: "asset" | "expense" | "liability", extra: object = {}) =>
    must({ type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
  await acct(DISCOUNTS, "4900", "Discounts allowed", "expense");
  await acct(BADDEBT, "6900", "Bad debts", "expense");
  await acct(TRANSIT, "1050", "Payments in transit", "asset", { controlSubledger: "payments_in_transit" });
  await acct(RECEIPTS_TRANSIT, "1060", "Receipts in transit", "asset", { controlSubledger: "receipts_in_transit" });
  await acct(FEES, "6950", "Processing fees", "expense");
  await acct(DEPOSITS, "2300", "Customer deposits", "liability", { controlSubledger: "customer_deposits" });
  await acct(REFUNDABLE, "2310", "Refundable customer deposits", "liability", { controlSubledger: "customer_deposits_refundable" });
  await acct(ADVANCES, "1400", "Supplier advances", "asset", { controlSubledger: "supplier_advances" });
  await acct(CLAIMS, "2150", "Employee claims payable", "liability", { controlSubledger: "employee_claims" });
  await must({ type: "party.create", party: { id: ACME, name: "Acme Corp", email: "ap@acme.example", roles: [
    { role: "customer", controlAccountId: A.receivables, termsDays: 30, defaultDimensions: { [DEPT]: SALES_DEPT } },
  ] } });
  await must({ type: "party.create", party: { id: PAPERCO, name: "PaperCo", taxId: "12-3456789", roles: [
    { role: "supplier", controlAccountId: AP, termsDays: 15, defaultAccountId: A.supplies, defaultTaxCode: "EXEMPT" },
  ] } });
  await must({ type: "party.create", party: { id: BOTH, name: "Northwind", roles: [
    { role: "customer", controlAccountId: A.receivables, termsDays: 10 },
    { role: "supplier", controlAccountId: AP, termsDays: 45 },
  ] } });
  // An employee says whether they sign in before anything of theirs posts; this Ann has no login.
  await must({ type: "party.create", party: { id: ANN, name: "Ann Lee", roles: [{ role: "employee", controlAccountId: CLAIMS, termsDays: 0, noSignIn: true }] } });
  await must({ type: "item.create", item: { id: CONSULT, code: "CONSULT", name: "Consulting hour", unit: "hour", salePrice: "125.00", currency: "USD", incomeAccountId: A.software, salesTaxCode: "OUT_OF_SCOPE", tracked: false } });
  await must({ type: "item.create", item: { id: WIDGET, code: "WIDGET", name: "Widget", unit: "each", salePrice: "0.125", purchasePrice: "0.08", currency: "USD", incomeAccountId: A.software, expenseAccountId: A.supplies, tracked: true } });
  // A code charges only an authority the entity is registered with (LED-15): US with each fixture authority, UK with HMRC.
  for (const [entityId, authority] of REGISTERED) {
    await must({ type: "taxRegistration.create", registration: { id: registrationId(entityId, authority), entityId, authority, validFrom: "2020-01-01", filingFrequency: "monthly", dueOn: "invoice" } });
  }

  const docs = new InMemoryDocumentStore(store);
  const engine = new PostingEngine(store);
  const service = new DocumentService(docs, engine, { now: () => "2026-12-03T20:00:00.000Z" });
  const draft = (kind: DocumentKind, direction: Direction, extra: Partial<SaveDraftRequest> = {}) =>
    service.saveDraft({
      kind, direction, principalId: MICHAEL,
      header: { entityId: US, partyId: direction === "sales" ? ACME : kind === "expense_claim" ? ANN : PAPERCO, documentDate: "2026-12-03" },
      lines: direction === "sales" ? [{ itemId: CONSULT, quantity: "3" }] : [{ accountId: A.supplies, description: "Paper", quantity: "3", unitPrice: "125.00" }],
      ...extra,
    });
  const payments = new PaymentService(docs, engine);
  return { store, cmd, docs, service, draft, engine, payments };
}


/** Whom the fixture entities are registered with, from 2020, with tax due on the invoice. */
export const REGISTERED: readonly (readonly [Id, string])[] = [[US, "State"], [US, "City"], [US, "County"], [US, "District"], [US, "HMRC"], [UK, "HMRC"], [UK, "State"]];
export const registrationId = (entityId: Id, authority: string) => `reg-${entityId}-${authority}`;

/** One registration's dates and basis: due on the invoice, or on payment with the account its tax waits in. */
export interface Basis {
  from: IsoDate;
  to?: IsoDate | undefined;
  dueOn: "invoice" | "payment";
  notYetDueAccountId?: Id | undefined;
}

/**
 * Puts an entity's registration with an authority on the bases given, each
 * from its own day (LED-15): the fixture's registration is withdrawn, as one
 * made in error is, and each basis is a registration of its own.
 */
export async function registerBases(w: { cmd: (c: SetupCommand) => Promise<CommandResult> }, authority: string, bases: readonly Basis[], entityId: Id = US) {
  const must = async (command: SetupCommand) => {
    const r = await w.cmd(command);
    if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
  };
  await must({ type: "taxRegistration.update", registrationId: registrationId(entityId, authority), changes: { validTo: "2019-12-31" } });
  for (const b of bases) {
    await must({ type: "taxRegistration.create", registration: {
      id: `${registrationId(entityId, authority)}-${b.from}`, entityId, authority, validFrom: b.from, validTo: b.to, filingFrequency: "monthly",
      dueOn: b.dueOn, notYetDueAccountId: b.notYetDueAccountId,
    } });
  }
}

/** An entity's tax for an authority falls due on payment from a day (on the invoice before it), waiting in `notYetDueAccountId`. */
export function dueOnPayment(w: { cmd: (c: SetupCommand) => Promise<CommandResult> }, authority: string, notYetDueAccountId: Id, from: IsoDate = "2020-01-01", entityId: Id = US) {
  const before: Basis[] = from > "2020-01-01" ? [{ from: "2020-01-01", to: dayBefore(from), dueOn: "invoice" }] : [];
  return registerBases(w, authority, [...before, { from, dueOn: "payment", notYetDueAccountId }], entityId);
}

function dayBefore(date: IsoDate): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
