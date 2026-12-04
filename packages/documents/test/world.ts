// Shared setup for the documents tests: the ledger fixture company plus
// payables and employee claims accounts, four parties and two items, all made
// by audited commands.

import { CommandEngine, PostingEngine, type SetupCommand } from "@flexy/ledger";
import { DocumentService, InMemoryDocumentStore, PaymentService, type Direction, type DocumentKind, type SaveDraftRequest } from "../src";
import { A, DEPT, MICHAEL, SALES_DEPT, US, setup } from "../../ledger/test/fixtures";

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

