// Flexy ledger demo: the real posting engine and command engine from
// packages/ledger, running in the browser against an in-memory store.
// Nothing here is a mock: every refusal, hash and balance comes from the engine.

import {
  CommandEngine, InMemoryLedgerStore, PostingEngine, checkInvariants,
  postingsWhileReopened, trialBalance, verifyAuditChains, verifyChains,
  type Account, type DraftLine, type LedgerError, type PostedJournal, type PostingResult, type SetupCommand,
} from "@flexy/ledger";
import {
  DOCUMENT_TYPES, DocumentService, InMemoryDocumentStore, PaymentService,
  type DocumentRecord, type DocumentResult, type DocumentVersion, type MoneyResult,
} from "@flexy/documents";

// ---------------------------------------------------------------------------
// The sample company
// ---------------------------------------------------------------------------

const USERS = [
  { id: "u-michael", name: "Michael Malati", title: "Owner (admin)" },
  { id: "u-dana", name: "Dana Ortiz", title: "Controller" },
  { id: "u-sam", name: "Sam Lee", title: "Bookkeeper" },
  { id: "u-ai", name: "Coding assistant", title: "AI agent, owned by Michael" },
] as const;
const US = "e-us", UK = "e-uk", CAL = "cal", DEPT = "d-dept";
const DEPTS = [["v-sales", "Sales"], ["v-ops", "Operations"], ["v-admin", "Admin"]] as const;
const ACCOUNTS: [string, string, string, Account["type"], Partial<Account>?][] = [
  ["a-1000", "1000", "Cash", "asset"],
  ["a-1010", "1010", "Euro bank account", "asset", { fixedCurrency: "EUR" }],
  ["a-1050", "1050", "Payments in transit", "asset", { controlSubledger: "payments_in_transit" }],
  ["a-1060", "1060", "Receipts in transit (card processor)", "asset", { controlSubledger: "receipts_in_transit" }],
  ["a-1100", "1100", "Accounts receivable", "asset", { controlSubledger: "receivables" }],
  ["a-2000", "2000", "Accounts payable", "liability", { controlSubledger: "payables" }],
  ["a-3000", "3000", "Owner's equity", "equity"],
  ["a-4000", "4000", "Consulting income", "revenue"],
  ["a-6000", "6000", "Operating expenses", "expense"],
  ["a-6100", "6100", "Rent", "expense", { parentId: "a-6000" }],
  ["a-6200", "6200", "Office supplies", "expense", { parentId: "a-6000" }],
  ["a-6300", "6300", "Software", "expense", { parentId: "a-6000" }],
  ["a-6400", "6400", "Travel", "expense", { parentId: "a-6000" }],
  ["a-4900", "4900", "Discounts allowed", "expense"],
  ["a-6950", "6950", "Processing fees", "expense"],
  ["a-6900", "6900", "Bad debts", "expense"],
  ["a-7900", "7900", "Realized currency gains and losses", "expense"],
  ["a-7999", "7999", "Currency rounding", "expense"],
];

const PARTIES = [
  { id: "p-acme", name: "Acme Corp", role: "customer" as const, control: "a-1100", terms: 30, account: "a-4000" },
  { id: "p-bright", name: "Brightline LLC", role: "customer" as const, control: "a-1100", terms: 15, account: "a-4000" },
  { id: "p-paper", name: "PaperCo", role: "supplier" as const, control: "a-2000", terms: 30, account: "a-6200" },
  { id: "p-euro", name: "EuroPrint GmbH", role: "supplier" as const, control: "a-2000", terms: 30, account: "a-6300" },
];

let store: InMemoryLedgerStore;
let engine: PostingEngine;
let commands: CommandEngine;
let docs: InMemoryDocumentStore;
let documents: DocumentService;
let payments: PaymentService;
let proposals: string[] = [];
let reopenIds: string[] = [];
let keyN = 0;
const key = () => `demo-${Date.now()}-${keyN++}`;

async function run(command: SetupCommand, as = "u-michael") {
  const r = await commands.execute({ key: key(), principalId: as, command });
  if (r.status !== "done") throw new Error(`${command.type}: ${JSON.stringify(r)}`);
}

async function seed(): Promise<void> {
  store = new InMemoryLedgerStore({ id: "org", name: "Flexy Demo Co", reportingCurrency: "USD" });
  for (const [code, minorScale] of [["USD", 2], ["GBP", 2], ["EUR", 2]] as const) store.addCurrency({ code, minorScale });
  // The root of trust: the first admin and the base layer. Everything after goes through audited commands.
  store.addPrincipal({ id: "u-michael", kind: "person", name: "Michael Malati", roles: ["admin", "soft_close"] });
  store.addLayer({ id: "base", code: "BASE", kind: "base" });
  engine = new PostingEngine(store);
  commands = new CommandEngine(store);
  docs = new InMemoryDocumentStore(store);
  documents = new DocumentService(docs, engine);
  payments = new PaymentService(docs, engine);
  proposals = [];
  reopenIds = [];

  await run({ type: "principal.create", principal: { id: "u-dana", kind: "person", name: "Dana Ortiz", roles: ["close_periods", "manage_chart", "approve_journals"] } });
  await run({ type: "principal.create", principal: { id: "u-sam", kind: "person", name: "Sam Lee", roles: ["close_periods", "approve_journals"] } });
  await run({ type: "principal.create", principal: { id: "u-ai", kind: "ai_agent", name: "Coding assistant", ownerPrincipalId: "u-michael", roles: [] } });
  await run({ type: "calendar.create", calendar: { id: CAL, name: "Calendar year", kind: "monthly", startMonth: 1 }, fiscalYears: [2026, 2027] });
  await run({ type: "dimension.create", dimension: { id: DEPT, code: "DEPT", name: "Department", balancing: false } });
  for (const [id, name] of DEPTS) {
    await run({ type: "dimensionValue.create", value: { id, dimensionId: DEPT, code: name.toUpperCase(), name, activeFrom: "2020-01-01", acceptsPostings: true } });
  }
  for (const [id, code, name, type, extra] of ACCOUNTS) {
    await run({ type: "account.create", account: { id, code, name, type, statistical: false, activeFrom: "2020-01-01", dimensionRules: {}, ...extra } });
  }
  await run({ type: "account.update", accountId: "a-6100", changes: { dimensionRules: { [DEPT]: "required" } } });
  await run({ type: "entity.create", entity: { id: US, code: "US", name: "Flexy Demo Co (US)", kind: "legal", functionalCurrency: "USD", calendarId: CAL, roundingAccountId: "a-7999", realizedFxAccountId: "a-7900" } });
  await run({ type: "entity.create", entity: { id: UK, code: "UK", name: "Flexy Demo Ltd (UK)", kind: "legal", functionalCurrency: "GBP", calendarId: CAL, roundingAccountId: "a-7999", realizedFxAccountId: "a-7900" } });
  await run({ type: "taxCode.create", code: "OUT_OF_SCOPE", name: "Out of scope" });
  for (const [from, to, rate] of [["EUR", "GBP", "0.8350"], ["EUR", "USD", "1.0599"], ["GBP", "USD", "1.2700"]] as const) {
    await run({ type: "rate.add", rate: { from, to, date: "2026-10-01", type: "daily", rate, source: "Sample rates" } });
  }
  for (const e of [US, UK]) for (const m of [10, 11, 12]) {
    await run({ type: "period.setStatus", entityId: e, periodId: pid(2026, m), module: "gl", status: "open" });
  }

  const j = (entityId: string, date: string, description: string, lines: DraftLine[], as = "u-sam") =>
    engine.submit({ mode: "post", key: key(), principalId: as, source: { type: "manual_journal" }, journals: [{ entityId, effectiveDate: date, description, lines }] });
  const L = (accountId: string, amount: bigint, dept?: string, currency?: string): DraftLine =>
    ({ accountId, amount, currency, dimensions: dept ? { [DEPT]: dept } : undefined });
  await j(US, "2026-10-01", "Owner investment", [L("a-1000", 5000000n), L("a-3000", -5000000n)], "u-michael");
  await j(US, "2026-10-05", "October rent", [L("a-6100", 320000n, "v-admin"), L("a-1000", -320000n)]);
  await j(US, "2026-10-20", "Consulting: Acme onboarding", [L("a-1000", 1250000n), L("a-4000", -1250000n, "v-sales")]);
  await j(US, "2026-11-03", "Accounting software, annual", [L("a-6300", 124000n, "v-admin"), L("a-1000", -124000n)]);
  await j(US, "2026-11-18", "Consulting: Brightline audit prep", [L("a-1000", 1875000n), L("a-4000", -1875000n, "v-sales")]);
  await j(US, "2026-11-25", "Client visit, Dallas", [L("a-6400", 86040n, "v-sales"), L("a-1000", -86040n)]);
  await j(US, "2026-12-02", "December rent", [L("a-6100", 200000n, "v-admin"), L("a-6100", 120000n, "v-ops"), L("a-1000", -320000n)]);
  await j(US, "2026-12-03", "Printer paper and toner", [L("a-6200", 24518n, "v-ops"), L("a-1000", -24518n)]);
  await j(UK, "2026-12-01", "Opening euro account", [L("a-1010", 1000000n, undefined, "EUR"), L("a-3000", -1000000n, undefined, "EUR")], "u-michael");
  await j(UK, "2026-12-04", "Design software (EUR)", [L("a-6300", 120000n, "v-ops", "EUR"), L("a-1010", -120000n, undefined, "EUR")]);

  for (const e of [US, UK]) for (const m of [10, 11]) {
    await run({ type: "period.setStatus", entityId: e, periodId: pid(2026, m), module: "gl", status: "closed" }, "u-dana");
  }

  for (const p of PARTIES) {
    await run({ type: "party.create", party: { id: p.id, name: p.name, roles: [{ role: p.role, controlAccountId: p.control, termsDays: p.terms, defaultAccountId: p.account }] } });
  }
  await run({ type: "item.create", item: { id: "i-consult", code: "CONSULT", name: "Consulting hour", unit: "hour", salePrice: "125.00", currency: "USD", incomeAccountId: "a-4000", tracked: false } });
  // Two invoices and a bill to start from.
  const inv = async (partyId: string, date: string, hours: string) => {
    const d = await documents.saveDraft({ kind: "invoice", direction: "sales", principalId: "u-sam", header: { entityId: US, partyId, documentDate: date }, lines: [{ itemId: "i-consult", quantity: hours, dimensions: { [DEPT]: "v-sales" } }] });
    if (d.status === "saved") await documents.approve(d.documentId, 1, "u-sam");
  };
  await inv("p-acme", "2026-12-01", "16");
  await inv("p-bright", "2026-12-02", "10");
  await documents.saveDraft({ kind: "invoice", direction: "purchase", principalId: "u-sam", header: { entityId: US, partyId: "p-paper", documentDate: "2026-12-03" }, lines: [{ accountId: "a-6200", description: "Toner, 12 cartridges", quantity: "12", unitPrice: "38.50", dimensions: { [DEPT]: "v-ops" } }] });
}

/** Period IDs as the calendar command derives them. */
const periodIds = new Map<string, string>();
function pid(year: number, n: number): string {
  const k = `${year}:${n}`;
  if (!periodIds.has(k)) {
    const p = store.periods(CAL).find((x) => x.fiscalYear === year && x.number === n);
    if (p) periodIds.set(k, p.id);
  }
  return periodIds.get(k) ?? "";
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function money(v: bigint, scale = 2): string {
  const neg = v < 0n, a = neg ? -v : v, d = 10n ** BigInt(scale);
  const whole = (a / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = scale ? "." + (a % d).toString().padStart(scale, "0") : "";
  return (neg ? "−" : "") + whole + frac;
}
/** "1,234.56" → 123456n, exactly, with no floating point (LED-9). */
function parseMoney(text: string, scale = 2): bigint | null {
  const t = text.replace(/[,\s]/g, "");
  if (!t) return 0n;
  const m = /^(\d*)(?:\.(\d*))?$/.exec(t);
  if (!m || (m[2] ?? "").length > scale) return null;
  return BigInt((m[1] || "0") + (m[2] ?? "").padEnd(scale, "0"));
}
const userName = (id?: string) => USERS.find((u) => u.id === id)?.name ?? id ?? "";
const acct = (id: string) => store.account(id);
const entityCode = (id: string) => store.entity(id)?.code ?? id;
function periodName(id: string): string {
  const p = store.period(id);
  if (!p) return id;
  if (p.kind === "adjustment") return `${p.fiscalYear} adjustments`;
  return new Date(`${p.start}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}
const short = (h: string) => `${h.slice(0, 8)}…`;
const describe = (j: PostedJournal) => (j.descriptionDigest ? store.text(j.descriptionDigest)?.body : undefined) ?? "";

// ---------------------------------------------------------------------------
// State and rendering
// ---------------------------------------------------------------------------

type View = "documents" | "journals" | "trial" | "periods" | "audit";
const state = {
  view: "documents" as View,
  doc: { kind: "sales" as "sales" | "purchase", entity: US, partyId: "p-acme", date: "2026-12-04", currency: "", description: "", amount: "", accountId: "" },
  pay: null as null | { documentId: string; amount: string; discount: string; date: string; via: string; viaAmount: string },
  fix: null as null | { documentId: string; amount: string; date: string; accountId: string; partyId: string; memo: string; preview: string[] | null },
  openDoc: new Set<string>(),
  docCache: [] as { r: DocumentRecord; v: DocumentVersion }[],
  user: "u-sam",
  entity: US,
  date: localToday(),
  currency: "",
  description: "",
  lines: [blankLine(), blankLine()],
  notice: null as null | { kind: "ok" | "warn" | "err"; title: string; errors?: LedgerError[]; body?: string | undefined },
  preview: null as null | PostingResult,
  open: new Set<string>(),
  tbEntity: US, tbPeriod: "", tbDept: "",
  perEntity: US,
  verify: null as null | { ok: boolean; lines: string[] },
};
function blankLine() { return { accountId: "", deptId: "", debit: "", credit: "" }; }
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const $ = (sel: string) => document.querySelector(sel) as HTMLElement;

async function render(): Promise<void> {
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((a) => a.setAttribute("aria-current", String(a.dataset.nav === state.view)));
  ($("#user") as HTMLSelectElement).value = state.user;
  if (state.view === "documents") await loadDocs();
  $("#main").innerHTML = state.view === "documents" ? viewDocuments() : state.view === "journals" ? viewJournals()
    : state.view === "trial" ? viewTrial() : state.view === "periods" ? viewPeriods() : viewAudit();
}

/** The engine's words, with internal codes swapped for the names people see. */
function friendly(message: string): string {
  return message.replace(/\bThe gl period\b/g, "The general ledger period").replace(/\bDEPT\b/g, "Department")
    .replace(/\bgl\b/g, "general ledger");
}
const STATUS_LABEL: Record<string, string> = { open: "open", soft_closed: "soft-closed", closed: "closed", not_yet_open: "not yet open" };

function notice(): string {
  const n = state.notice;
  if (!n) return "";
  const errs = (n.errors ?? []).map((e) =>
    `<li>${e.line ? `<b>Line ${e.line}:</b> ` : ""}${esc(friendly(e.message))} <code>${esc(e.code)}</code></li>`).join("");
  return `<div class="notice ${n.kind}" role="status"><b>${esc(n.title)}</b>${n.body ? `<p>${esc(n.body)}</p>` : ""}${errs ? `<ul>${errs}</ul>` : ""}</div>`;
}

const postable = () => [...ACCOUNTS].filter(([id]) => !store.accountHasChildren(id)).map(([id]) => acct(id)!);

function viewJournals(): string {
  const accounts = postable();
  const scale = 2;
  let dr = 0n, cr = 0n;
  for (const l of state.lines) { dr += parseMoney(l.debit, scale) ?? 0n; cr += parseMoney(l.credit, scale) ?? 0n; }
  const fc = store.entity(state.entity)!.functionalCurrency;
  const rows = state.lines.map((l, i) => `<tr>
      <td><select data-line="${i}" data-f="accountId" aria-label="Account, line ${i + 1}"><option value="">Choose account</option>
        ${accounts.map((a) => `<option value="${a.id}" ${a.id === l.accountId ? "selected" : ""}>${esc(a.code)} ${esc(a.name)}${a.controlSubledger ? " (control)" : ""}</option>`).join("")}</select></td>
      <td><select data-line="${i}" data-f="deptId" aria-label="Department, line ${i + 1}"><option value="">None</option>
        ${DEPTS.map(([id, n]) => `<option value="${id}" ${id === l.deptId ? "selected" : ""}>${n}</option>`).join("")}</select></td>
      <td><input inputmode="decimal" data-line="${i}" data-f="debit" value="${esc(l.debit)}" aria-label="Debit, line ${i + 1}" placeholder="0.00"></td>
      <td><input inputmode="decimal" data-line="${i}" data-f="credit" value="${esc(l.credit)}" aria-label="Credit, line ${i + 1}" placeholder="0.00"></td>
      <td><button class="icon" data-act="rmline" data-i="${i}" aria-label="Remove line ${i + 1}" ${state.lines.length <= 1 ? "disabled" : ""}>×</button></td></tr>`).join("");

  const journals = [...store.allJournals()].reverse();
  const reversed = new Set(journals.flatMap((j) => (j.reversesJournalId ? [j.reversesJournalId] : [])));
  const list = journals.map((j) => {
    const total = j.lines.reduce((s, l) => s + (l.functionalAmount > 0n ? l.functionalAmount : 0n), 0n);
    const open = state.open.has(j.id);
    const lines = open ? `<tr class="detail"><td colspan="7"><table class="inner"><thead><tr><th>Account</th><th>Department</th><th class="n">Transaction</th><th class="n">Functional (${j.functionalCurrency})</th></tr></thead><tbody>
      ${j.lines.map((l) => `<tr><td>${esc(acct(l.accountId)?.code)} ${esc(acct(l.accountId)?.name)}${l.engineLine ? ` <span class="pill">${l.engineLine}, added by engine</span>` : ""}</td>
        <td>${esc(DEPTS.find(([id]) => id === l.dimensions[DEPT])?.[1] ?? "")}</td>
        <td class="n">${l.txCurrency} ${money(l.txAmount)}${l.functionalRate ? `<small> @ ${l.functionalRate.rate}</small>` : ""}</td>
        <td class="n">${money(l.functionalAmount)}</td></tr>`).join("")}</tbody></table>
      <p class="hash">Hash ${esc(j.hash)}<br>Links to ${esc(j.prevHash)}</p></td></tr>` : "";
    const badge = j.type === "reversal" ? `<span class="pill rev">Reversal</span>` : reversed.has(j.id) ? `<span class="pill muted">Reversed</span>` : "";
    return `<tr class="row" data-act="toggle" data-id="${j.id}" aria-expanded="${open}">
      <td class="mono">${entityCode(j.entityId)}-${String(j.sequenceNo).padStart(4, "0")}</td><td class="nowrap">${j.effectiveDate}</td>
      <td>${esc(describe(j) || (j.reversesJournalId ? "Reversal" : ""))} ${badge}</td><td class="n">${j.functionalCurrency} ${money(total)}</td>
      <td>${esc(userName(j.postedBy))}${j.approvedBy.length ? `<small><br>approved by ${esc(j.approvedBy.map(userName).join(", "))}</small>` : ""}</td>
      <td class="mono">${short(j.hash)}</td>
      <td>${j.type !== "reversal" && !reversed.has(j.id) ? `<button class="ghost" data-act="reverse" data-id="${j.id}">Reverse</button>` : ""}</td></tr>${lines}`;
  }).join("");

  const waiting = proposals.map((id) => store.proposal(id)).filter((p) => p && p.status === "waiting");
  const props = waiting.length ? `<section class="card"><h2>Waiting for approval</h2><p class="sub">An AI agent can only propose. A person with the approval role, other than the agent's owner, approves the exact journal it will post.</p>
    <table><thead><tr><th>Proposed by</th><th>Date</th><th>Description</th><th></th></tr></thead><tbody>
    ${waiting.map((p) => `<tr><td>${esc(userName(p!.proposedBy))}</td><td>${esc(p!.request.journals[0]?.effectiveDate)}</td><td>${esc(p!.request.journals[0]?.description)}</td>
      <td><button class="primary" data-act="approve" data-id="${p!.id}">Approve as ${esc(userName(state.user).split(" ")[0])}</button></td></tr>`).join("")}</tbody></table></section>` : "";

  const snap = state.preview?.status === "valid" ? state.preview.snapshot.journals[0] : undefined;
  const preview = snap ? `<div class="preview"><b>Preview: exactly what will post, in ${esc(periodName(snap.periodId))}</b><table class="inner"><tbody>
    ${snap.lines.map((l) => `<tr><td>${esc(acct(l.accountId)?.code)} ${esc(acct(l.accountId)?.name)}${l.engineLine ? ` <span class="pill">${l.engineLine}, added by engine</span>` : ""}</td><td class="n">${l.txCurrency} ${money(l.txAmount)}</td><td class="n">${snap.functionalCurrency} ${money(l.functionalAmount)}</td></tr>`).join("")}
    </tbody></table></div>` : "";

  return `<header class="head"><div><h1>Manual journals</h1><p class="sub">Post as different people and watch the engine check every line. Sample data.</p></div></header>
  ${notice()}
  <section class="card"><h2>New journal</h2>
    <div class="fields">
      <label>Entity<select data-f="entity">${[US, UK].map((e) => `<option value="${e}" ${e === state.entity ? "selected" : ""}>${esc(store.entity(e)!.name)}</option>`).join("")}</select></label>
      <label>Date<input type="date" data-f="date" value="${state.date}"></label>
      <label>Currency<select data-f="currency"><option value="">${fc} (functional)</option>${["USD", "GBP", "EUR"].filter((c) => c !== fc).map((c) => `<option ${c === state.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
      <label class="grow">Description<input data-f="description" value="${esc(state.description)}" placeholder="What is this for?"></label>
    </div>
    <div class="scroll"><table class="grid"><thead><tr><th>Account</th><th>Department</th><th class="n">Debit</th><th class="n">Credit</th><th></th></tr></thead><tbody>${rows}</tbody>
      <tfoot><tr><td><button class="ghost" data-act="addline">Add line</button></td><td class="n muted">Totals</td><td class="n" id="tot-dr">${money(dr)}</td><td class="n" id="tot-cr">${money(cr)}</td><td></td></tr>
      <tr><td colspan="5" class="n" id="tot-msg">${balanceText(dr, cr)}</td></tr></tfoot></table></div>
    ${preview}
    <div class="actions"><button class="ghost" data-act="preview">Preview</button><button class="primary" data-act="post">Post as ${esc(userName(state.user).split(" ")[0])}</button>
      <button class="link" data-act="tryfix">Try a mistake</button></div>
  </section>
  ${props}
  <section class="card"><h2>Posted journals <span class="count">${journals.length}</span></h2><p class="sub">Click a journal for its lines and hash. Nothing here can be edited: a correction is a reversal.</p>
    <div class="scroll"><table class="list"><thead><tr><th>No.</th><th>Date</th><th>Description</th><th class="n">Amount</th><th>Posted by</th><th>Hash</th><th></th></tr></thead><tbody>${list}</tbody></table></div></section>`;
}

function balanceText(dr: bigint, cr: bigint): string {
  if (dr === cr) return `<span class="${dr === 0n ? "muted" : "good"}">${dr === 0n ? "Enter amounts" : "Balanced"}</span>`;
  return `<span class="bad">Out of balance by ${money(dr > cr ? dr - cr : cr - dr)}</span>`;
}

/** Totals update in place while typing, so focus and the next click are never lost. */
function updateTotals(): void {
  let dr = 0n, cr = 0n;
  for (const l of state.lines) { dr += parseMoney(l.debit) ?? 0n; cr += parseMoney(l.credit) ?? 0n; }
  const set = (id: string, html: string) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
  set("tot-dr", money(dr)); set("tot-cr", money(cr)); set("tot-msg", balanceText(dr, cr));
}

function viewTrial(): string {
  const rows = trialBalance(store, {
    entityIds: [state.tbEntity], periodIds: state.tbPeriod ? [state.tbPeriod] : undefined,
    dimensions: state.tbDept ? { [DEPT]: state.tbDept } : undefined,
  }).sort((a, b) => (acct(a.accountId)!.code < acct(b.accountId)!.code ? -1 : 1));
  const dr = rows.reduce((s, r) => s + r.debit, 0n), cr = rows.reduce((s, r) => s + r.credit, 0n);
  const max = rows.reduce((m, r) => (r.debit > m ? r.debit : r.credit > m ? r.credit : m), 1n);
  const cur = store.entity(state.tbEntity)!.functionalCurrency;
  const periods = [10, 11, 12].map((m) => pid(2026, m));
  return `<header class="head"><div><h1>Trial balance</h1><p class="sub">Read from the balance cache, which the checker proves equals the sum of every line.</p></div></header>
  <section class="card"><div class="fields">
    <label>Entity<select data-tb="tbEntity">${[US, UK].map((e) => `<option value="${e}" ${e === state.tbEntity ? "selected" : ""}>${esc(store.entity(e)!.name)}</option>`).join("")}</select></label>
    <label>Period<select data-tb="tbPeriod"><option value="">All periods</option>${periods.map((p) => `<option value="${p}" ${p === state.tbPeriod ? "selected" : ""}>${periodName(p)}</option>`).join("")}</select></label>
    <label>Department<select data-tb="tbDept"><option value="">All departments</option>${DEPTS.map(([id, n]) => `<option value="${id}" ${id === state.tbDept ? "selected" : ""}>${n}</option>`).join("")}</select></label>
  </div>
  <div class="scroll"><table class="list tb"><thead><tr><th>Account</th><th class="n">Debit (${cur})</th><th class="n">Credit (${cur})</th><th class="bar"></th></tr></thead><tbody>
  ${rows.map((r) => { const a = acct(r.accountId)!; const v = r.debit || r.credit; return `<tr><td><span class="mono">${a.code}</span> ${esc(a.name)}</td><td class="n">${r.debit ? money(r.debit) : ""}</td><td class="n">${r.credit ? money(r.credit) : ""}</td>
    <td class="bar"><span class="${r.debit ? "d" : "c"}" style="width:${Number((v * 100n) / max)}%"></span></td></tr>`; }).join("") || `<tr><td colspan="4" class="muted">Nothing posted for this selection.</td></tr>`}
  </tbody><tfoot><tr><td>Total</td><td class="n">${money(dr)}</td><td class="n">${money(cr)}</td><td class="${dr === cr ? "good" : "bad"}">${dr === cr ? "Debits equal credits" : "Out of balance"}</td></tr></tfoot></table></div>
  ${state.tbDept ? `<p class="sub">A department filter shows one slice, so it need not balance on its own.</p>` : ""}</section>`;
}

function viewPeriods(): string {
  const e = state.perEntity;
  const rows = [[2026, 10], [2026, 11], [2026, 12], [2027, 1]].map(([y, m]) => {
    const p = pid(y!, m!);
    const status = store.periodStatus(e, p, "gl", "base");
    const holder = store.periodLockHolder(e, p, "gl", "base");
    const btn = (to: string, label: string, cls = "ghost") => `<button class="${cls}" data-act="status" data-p="${p}" data-to="${to}">${label}</button>`;
    const acts = status === "open" ? btn("soft_closed", "Soft close") + btn("closed", "Close")
      : status === "soft_closed" ? btn("closed", "Close") + btn("open", "Reopen")
      : status === "closed" ? btn("open", "Reopen") + `<button class="ghost" data-act="ask" data-p="${p}">Ask lock holder to reopen</button>`
      : btn("open", "Open");
    const windows = postingsWhileReopened(store.allJournals(), store.allAuditEntries(), e, p).filter((w) => w.journals.length);
    return `<tr><td><b>${periodName(p)}</b></td><td><span class="pill st-${status}">${STATUS_LABEL[status]}</span></td>
      <td>${holder ? esc(userName(holder)) : `<span class="muted">None</span>`}</td><td class="acts">${acts}</td>
      <td>${windows.map((w) => `${w.journals.length} posted while reopened`).join("; ") || `<span class="muted">None</span>`}</td></tr>`;
  }).join("");
  const reqs = reopenIds.map((id) => store.reopenRequest(id)!).filter(Boolean);
  return `<header class="head"><div><h1>Periods</h1><p class="sub">Closing records a lock holder. Only the lock holder reopens; anyone else asks. Sample data.</p></div></header>
  ${notice()}
  <section class="card"><div class="fields"><label>Entity<select data-per="perEntity">${[US, UK].map((x) => `<option value="${x}" ${x === e ? "selected" : ""}>${esc(store.entity(x)!.name)}</option>`).join("")}</select></label>
  <label class="grow">Reason for a reopen request<input id="reason" value="Late vendor invoice"></label></div>
  <div class="scroll"><table class="list"><thead><tr><th>Period</th><th>Status</th><th>Lock holder</th><th>Actions as ${esc(userName(state.user).split(" ")[0])}</th><th>Posted while reopened</th></tr></thead><tbody>${rows}</tbody></table></div></section>
  ${reqs.length ? `<section class="card"><h2>Reopen requests</h2><table class="list"><thead><tr><th>Period</th><th>Asked by</th><th>Reason</th><th>Lock holder</th><th>State</th><th></th></tr></thead><tbody>
    ${reqs.map((r) => `<tr><td>${entityCode(r.entityId)} ${periodName(r.periodId)}</td><td>${esc(userName(r.requestedBy))}</td><td>${esc(r.reason)}</td><td>${esc(userName(r.lockHolderId))}</td>
      <td><span class="pill">${r.state}</span></td><td class="acts">${r.state === "waiting" ? `<button class="primary" data-act="decide" data-id="${r.id}" data-d="approve">Approve</button><button class="ghost" data-act="decide" data-id="${r.id}" data-d="reject">Reject</button>` : ""}</td></tr>`).join("")}
  </tbody></table></section>` : ""}`;
}

function viewAudit(): string {
  const audit = [...store.allAuditEntries()].reverse();
  const v = state.verify;
  return `<header class="head"><div><h1>Audit trail</h1><p class="sub">Every setup change, with who did it and the old and new values. Entries are hash-chained like journals.</p></div></header>
  <section class="card verify ${v ? (v.ok ? "ok" : "bad") : ""}"><h2>Prove nothing changed</h2>
    <p class="sub">Recompute every journal and audit hash, and check that balances equal the lines. Then try editing a posted journal behind the engine's back.</p>
    <div class="actions"><button class="primary" data-act="verify">Verify the ledger</button><button class="ghost danger" data-act="tamper">Tamper with a journal</button><button class="ghost" data-act="reset">Reset demo</button></div>
    ${v ? `<ul class="checks">${v.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}</section>
  <section class="card"><h2>Entries <span class="count">${audit.length}</span></h2><div class="scroll"><table class="list"><thead><tr><th>Chain</th><th>No.</th><th>Change</th><th>What</th><th>By</th><th>Hash</th></tr></thead><tbody>
  ${audit.map((a) => `<tr><td>${a.scopeEntityId ? entityCode(a.scopeEntityId) : "Org"}</td><td class="n">${a.sequenceNo}</td><td class="mono">${esc(a.command)}</td><td>${auditWhat(a.command, a.targetId, a.oldValue, a.newValue)}</td><td>${esc(userName(a.principalId))}</td><td class="mono">${short(a.hash)}</td></tr>`).join("")}
  </tbody></table></div></section>`;
}

function auditWhat(cmd: string, target: string, oldV: unknown, newV: unknown): string {
  const n = (newV ?? {}) as Record<string, unknown>, o = (oldV ?? {}) as Record<string, unknown>;
  if (cmd === "period.setStatus" || cmd === "period.decideReopen") {
    const [ent, per] = target.split("/");
    return `${entityCode(ent!)} ${periodName(per!)}: ${esc(o.status ?? "")} → <b>${esc(n.status ?? "")}</b>`;
  }
  if (cmd === "account.create") return `${esc(n.code)} ${esc(n.name)}`;
  if (cmd === "principal.create") return `${esc(n.name)}`;
  if (cmd === "rate.add") return `${esc(n.from)}→${esc(n.to)} ${esc(n.rate)}`;
  if (cmd === "period.requestReopen") return `${esc(n.reason)}`;
  return esc(n.name ?? n.code ?? target);
}


// ---------------------------------------------------------------------------
// Invoices, bills and payments (M2)
// ---------------------------------------------------------------------------

async function loadDocs(): Promise<void> {
  const rows: { r: DocumentRecord; v: DocumentVersion }[] = [];
  for (const r of await docs.listDocuments()) {
    if (r.status === "deleted") continue;
    const v = await docs.loadVersion(r.id, r.currentVersion);
    if (v) rows.push({ r, v });
  }
  state.docCache = rows.reverse();
}

const partyName = (id?: string) => store.party(id ?? "")?.name ?? "";
const docLabel = (r: DocumentRecord) => DOCUMENT_TYPES[r.kind][r.direction]?.label ?? r.kind;
const itemsOf = (documentId: string) => store.allOpenItems().filter((i) => i.documentId === documentId);

/** Paid, part paid or unpaid, worked out from the open item and never typed (DOC-3). */
function dial(r: DocumentRecord): { label: string; cls: string; open: bigint; original: bigint } {
  const items = itemsOf(r.id);
  const original = items.reduce((t, i) => {
    const first = store.allJournals().flatMap((j) => j.lines).find((l) => l.subledgerRecordId === i.id);
    return t + (first ? (first.txAmount < 0n ? -first.txAmount : first.txAmount) : 0n);
  }, 0n);
  const open = items.reduce((t, i) => { const b = store.itemBalance(i.id).tx; return t + (b < 0n ? -b : b); }, 0n);
  if (r.status !== "approved") return { label: r.status, cls: r.status === "voided" ? "muted" : "st-not_yet_open", open, original };
  if (open === 0n && original > 0n) return { label: "paid", cls: "st-open", open, original };
  if (open < original) return { label: "part paid", cls: "st-soft_closed", open, original };
  return { label: "approved · unpaid", cls: "", open, original };
}

function viewDocuments(): string {
  const d = state.doc;
  const role = d.kind === "sales" ? "customer" : "supplier";
  const fc = store.entity(d.entity)!.functionalCurrency;
  const accounts = postable().filter((a) => !a.controlSubledger && (d.kind === "sales" ? a.type === "revenue" : a.type === "expense"));
  const rows = state.docCache.map(({ r, v }) => {
    const st = dial(r);
    const open = state.openDoc.has(r.id);
    const cur = v.header.currency;
    const settled = itemsOf(r.id).flatMap((i) => store.allSettlements().filter((x) => (x.debitItemId === i.id || x.creditItemId === i.id) && !x.releasesSettlementId && !store.isReleased(x.id)));
    const acts = r.status === "draft"
      ? `<button class="primary" data-act="doc-approve" data-id="${r.id}" data-v="${r.currentVersion}">Approve</button>`
      : r.status === "approved" ? [
        st.open > 0n ? `<button class="primary" data-act="doc-pay" data-id="${r.id}">${r.direction === "sales" ? "Record receipt" : "Record payment"}</button>` : "",
        `<button class="ghost" data-act="fix-open" data-id="${r.id}">Edit</button>`,
        settled.length === 0 ? `<button class="ghost" data-act="doc-unapprove" data-id="${r.id}" data-v="${r.currentVersion}">Unapprove</button><button class="ghost danger" data-act="doc-void" data-id="${r.id}" data-v="${r.currentVersion}">Void</button>` : "",
      ].join("") : "";
    const pay = state.pay?.documentId === r.id ? payForm(r, v) : state.fix?.documentId === r.id ? fixForm(r, v) : "";
    const detail = open ? `<tr class="detail"><td colspan="8">${docDetail(r, v)}</td></tr>` : "";
    return `<tr class="row" data-act="doc-toggle" data-id="${r.id}" aria-expanded="${open}">
      <td class="mono nowrap">${esc(r.number ?? "Draft")}</td><td>${esc(docLabel(r))}<br><small>${entityCode(r.entityId)}</small></td><td>${esc(partyName(v.header.partyId))}</td>
      <td class="nowrap">${v.header.documentDate}<br><small>due ${esc(v.header.dueDate ?? "")}</small></td>
      <td class="n">${cur} ${money(v.subtotal)}</td><td class="n">${r.status === "approved" ? `${cur} ${money(st.open)}` : ""}</td>
      <td><span class="pill ${st.cls}">${esc(st.label)}</span></td><td><div class="acts docacts">${acts}</div></td></tr>${pay}${detail}`;
  }).join("");

  const money_ = store.allOpenItems().filter((i) => ["receipt", "payment", "refund"].includes(i.kind ?? "") && store.itemBalance(i.id).tx !== 0n);
  const transit = store.allOpenItems().filter((i) => i.kind === "in_transit" && store.itemBalance(i.id).tx !== 0n);
  const onAccount = money_.length || transit.length ? `<section class="card"><h2>Money not yet matched</h2>
    <p class="sub">An overpayment stays on the customer as a credit until it's used or refunded; it's never written off by a threshold. Money a provider or the mail still holds waits in payments in transit for its bank line.</p>
    <div class="scroll"><table class="list"><thead><tr><th>What</th><th>Party</th><th>Date</th><th class="n">Open</th><th></th></tr></thead><tbody>
    ${money_.map((i) => {
      const targets = state.docCache.filter(({ r, v }) => r.status === "approved" && v.header.partyId === i.partyId && v.header.currency === i.currency && dial(r).open > 0n);
      const b = store.itemBalance(i.id).tx;
      return `<tr><td>${esc(i.kind === "receipt" ? "Credit on account" : i.kind === "payment" ? "Payment on account" : "Refund")}</td><td>${esc(partyName(i.partyId))}</td><td>${i.openedOn}</td>
        <td class="n">${i.currency} ${money(b < 0n ? -b : b)}</td><td class="acts">${targets.length ? `<select id="apply-${i.id}" aria-label="Apply to">${targets.map(({ r }) => `<option value="${r.id}">${esc(r.number)}</option>`).join("")}</select>
        <button class="ghost" data-act="apply" data-id="${i.id}">Apply</button>` : `<span class="muted">Nothing open to apply it to</span>`}</td></tr>`;
    }).join("")}
    ${transit.map((i) => { const b = store.itemBalance(i.id).tx; const a = b < 0n ? -b : b; return `<tr><td>In transit</td><td>${esc(partyName(i.partyId))}</td><td>${i.openedOn}</td><td class="n">${i.currency} ${money(a)}</td>
      <td class="acts"><input id="clear-${i.id}" inputmode="decimal" value="${money(a).replace(/,/g, "")}" aria-label="What the bank moved" style="width:140px"><button class="ghost" data-act="clear" data-id="${i.id}">Bank line arrived</button></td></tr>`; }).join("")}
    </tbody></table></div></section>` : "";

  return `<header class="head"><div><h1>Invoices and bills</h1><p class="sub">Approving posts the journal, issues the number and opens what's owed in one step. Paid is worked out from what's settled; nobody sets it. Sample data.</p></div></header>
  ${notice()}
  <section class="card"><h2>Worked examples from the design</h2><p class="sub">Each runs through the same services as the buttons below, and posts exactly the entries in the design.</p>
    <div class="actions"><button class="ghost" data-act="ex1">1. Part payment with a 2% discount</button><button class="ghost" data-act="ex2">2. Overpayment, then a refund</button><button class="ghost" data-act="ex3">3. Euro bill paid from sterling</button><button class="ghost" data-act="ex4">4. Card receipt, payout and chargeback</button><button class="ghost" data-act="ex5">5. A paid bill turns out to be too high</button></div></section>
  <section class="card"><h2>New ${d.kind === "sales" ? "invoice" : "bill"}</h2>
    <div class="fields">
      <label>Type<select data-d="kind"><option value="sales" ${d.kind === "sales" ? "selected" : ""}>Sales invoice</option><option value="purchase" ${d.kind === "purchase" ? "selected" : ""}>Bill</option></select></label>
      <label>Entity<select data-d="entity">${[US, UK].map((e) => `<option value="${e}" ${e === d.entity ? "selected" : ""}>${esc(store.entity(e)!.name)}</option>`).join("")}</select></label>
      <label>${role === "customer" ? "Customer" : "Supplier"}<select data-d="partyId">${PARTIES.filter((p) => p.role === role).map((p) => `<option value="${p.id}" ${p.id === d.partyId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
      <label>Date<input type="date" data-d="date" value="${d.date}"></label>
      <label>Currency<select data-d="currency"><option value="">${fc}</option>${["USD", "GBP", "EUR"].filter((c) => c !== fc).map((c) => `<option ${c === d.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    </div>
    <div class="fields">
      <label class="grow">Description<input data-d="description" value="${esc(d.description)}" placeholder="${d.kind === "sales" ? "Consulting, December" : "Office chairs"}"></label>
      <label>Account<select data-d="accountId"><option value="">${d.kind === "sales" ? "Customer's default" : "Supplier's default"}</option>${accounts.map((a) => `<option value="${a.id}" ${a.id === d.accountId ? "selected" : ""}>${esc(a.code)} ${esc(a.name)}</option>`).join("")}</select></label>
      <label>Amount<input inputmode="decimal" data-d="amount" value="${esc(d.amount)}" placeholder="0.00" style="text-align:right"></label>
    </div>
    <div class="actions"><button class="ghost" data-act="doc-draft">Save draft</button><button class="primary" data-act="doc-save-approve">Save and approve as ${esc(userName(state.user).split(" ")[0])}</button></div>
  </section>
  ${proposalsCard()}
  <section class="card"><h2>Documents <span class="count">${state.docCache.length}</span></h2><p class="sub">Click a row for its journal, open item and settlements.</p>
    <div class="scroll"><table class="list"><thead><tr><th>No.</th><th>Type</th><th>Party</th><th>Date</th><th class="n">Total</th><th class="n">Still open</th><th>Status</th><th></th></tr></thead><tbody>
    ${rows || `<tr><td colspan="8" class="muted">No documents yet.</td></tr>`}</tbody></table></div></section>
  ${onAccount}`;
}

function payForm(r: DocumentRecord, v: DocumentVersion): string {
  const p = state.pay!;
  const fc = store.entity(r.entityId)!.functionalCurrency;
  const foreign = v.header.currency !== fc;
  return `<tr class="detail"><td colspan="8"><div class="fields">
    <label>Date<input type="date" data-p="date" value="${p.date}"></label>
    <label>Amount (${v.header.currency})<input inputmode="decimal" data-p="amount" value="${esc(p.amount)}" style="text-align:right"></label>
    <label>Early-payment discount<input inputmode="decimal" data-p="discount" value="${esc(p.discount)}" placeholder="0.00" style="text-align:right"></label>
    <label>Through<select data-p="via"><option value="a-1000" ${p.via === "a-1000" ? "selected" : ""}>Bank, at once</option><option value="a-1050" ${p.via === "a-1050" ? "selected" : ""}>Payments in transit</option></select></label>
    ${foreign ? `<label>${fc} the bank moved<input inputmode="decimal" data-p="viaAmount" value="${esc(p.viaAmount)}" placeholder="0.00" style="text-align:right"></label>` : ""}
  </div>${foreign ? `<p class="sub">Both amounts are recorded; their ratio is the payment's rate. The gap against the ${v.header.currency} rate on the ${r.direction === "sales" ? "invoice" : "bill"} posts as a realized currency gain or loss.</p>` : ""}
  <div class="actions"><button class="primary" data-act="pay-post" data-id="${r.id}">Post</button><button class="ghost" data-act="pay-cancel">Cancel</button></div></td></tr>`;
}

/** Editing a posted document: preview in plain words, then one commit (LED-2). */
function fixForm(r: DocumentRecord, v: DocumentVersion): string {
  const f = state.fix!;
  const role = r.direction === "sales" ? "customer" : "supplier";
  const accounts = postable().filter((a) => !a.controlSubledger && (r.direction === "sales" ? a.type === "revenue" : a.type === "expense"));
  return `<tr class="detail"><td colspan="8"><p class="sub">Change anything, then preview. Nothing posted is ever edited: the change posts a reversal and a replacement, and moves payments by what changed.</p><div class="fields">
    <label>${role === "customer" ? "Customer" : "Supplier"}<select data-x="partyId">${PARTIES.filter((p) => p.role === role).map((p) => `<option value="${p.id}" ${p.id === f.partyId ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
    <label>Date<input type="date" data-x="date" value="${f.date}"></label>
    <label>Account<select data-x="accountId">${accounts.map((a) => `<option value="${a.id}" ${a.id === f.accountId ? "selected" : ""}>${esc(a.code)} ${esc(a.name)}</option>`).join("")}</select></label>
    <label>Amount (${v.header.currency})<input inputmode="decimal" data-x="amount" value="${esc(f.amount)}" style="text-align:right"></label>
    <label class="grow">Memo<input data-x="memo" value="${esc(f.memo)}"></label>
  </div>
  ${f.preview ? `<div class="preview"><b>Before saving</b><ul class="checks">${f.preview.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
  <div class="actions"><button class="ghost" data-act="fix-preview" data-id="${r.id}">Preview</button><button class="primary" data-act="fix-save" data-id="${r.id}">Save change as ${esc(userName(state.user).split(" ")[0])}</button><button class="ghost" data-act="fix-cancel">Cancel</button></div></td></tr>`;
}

function fixRequest(id: string) {
  const f = state.fix!;
  const row = state.docCache.find((x) => x.r.id === id)!;
  const amt = parseMoney(f.amount) ?? 0n;
  const first = row.v.lines[0]!;
  return {
    documentId: id, expectedVersion: row.r.currentVersion, kind: row.r.kind, direction: row.r.direction, principalId: state.user,
    header: { entityId: row.r.entityId, partyId: f.partyId, documentDate: f.date, currency: row.v.header.currency, memo: f.memo || undefined },
    lines: [{ accountId: f.accountId, description: first.description, quantity: "1", unitPrice: `${amt / 100n}.${String(amt % 100n).padStart(2, "0")}`, dimensions: first.dimensions }],
  };
}

function docDetail(r: DocumentRecord, v: DocumentVersion): string {
  const journals = r.journalIds.map((id) => store.journal(id)).filter(Boolean) as PostedJournal[];
  const items = itemsOf(r.id);
  const sets = items.flatMap((i) => store.allSettlements().filter((x) => x.debitItemId === i.id || x.creditItemId === i.id));
  const lineTable = (j: PostedJournal) => `<table class="inner"><thead><tr><th>${entityCode(j.entityId)}-${String(j.sequenceNo).padStart(4, "0")} · ${j.effectiveDate}${j.type === "settlement" ? " · currency difference" : ""}</th><th class="n">Transaction</th><th class="n">${j.functionalCurrency}</th></tr></thead><tbody>
    ${j.lines.map((l) => `<tr><td>${esc(acct(l.accountId)?.code)} ${esc(acct(l.accountId)?.name)}${l.subledgerRecordId ? ` <span class="pill">names item ${short(l.subledgerRecordId)}</span>` : ""}</td><td class="n">${l.txCurrency} ${money(l.txAmount)}${l.functionalRate ? `<small> @ ${l.functionalRate.rate}</small>` : ""}</td><td class="n">${money(l.functionalAmount)}</td></tr>`).join("")}</tbody></table>`;
  const settleRows = sets.map((x) => {
    const diff = x.differenceJournalId ? store.journal(x.differenceJournalId) : undefined;
    const released = store.isReleased(x.id);
    return `<tr><td>${x.date}</td><td>${esc(x.releasesSettlementId ? "Release" : x.type.replace("_", "-"))}</td><td class="n">${v.header.currency} ${money(x.amount)}</td>
      <td>${diff ? `currency difference ${money(diff.lines[0]!.functionalAmount)}` : x.type === "discount" || x.type === "write_off" ? `with its ${x.type === "discount" ? "discount" : "write-off"} journal, below` : `<span class="muted">posts nothing</span>`}</td>
      <td>${!x.releasesSettlementId && !released ? `<button class="ghost" data-act="release" data-id="${x.id}">Undo</button>` : released ? `<span class="pill muted">released</span>` : ""}</td></tr>`;
  }).join("");
  const moneyJournals = [...new Set(sets.map((x) => x.postingId))].flatMap((pid) => store.allJournals().filter((j) => j.postingId === pid));
  return `<p class="sub">${r.journalIds.length ? "What approval posted:" : "Nothing posted yet. Drafts never touch the ledger."}</p>${journals.map(lineTable).join("")}
    ${sets.length ? `<p class="sub">Settlements. Each pairs this document's item with the money's item; it is never edited, and undoing one writes a second record.</p>
      <table class="inner"><thead><tr><th>Date</th><th>Type</th><th class="n">Amount</th><th>Posted</th><th></th></tr></thead><tbody>${settleRows}</tbody></table>
      <p class="sub">The money and anything posted with it:</p>${moneyJournals.map(lineTable).join("")}` : ""}`;
}

function proposalsCard(): string {
  const waiting = proposals.map((id) => store.proposal(id)).filter((p) => p && p.status === "waiting");
  if (!waiting.length) return "";
  return `<section class="card"><h2>Waiting for approval</h2><p class="sub">An AI agent can only propose. A person with the approval role, other than the agent's owner, approves the exact entry it will post.</p>
    <table><thead><tr><th>Proposed by</th><th>Date</th><th>What</th><th></th></tr></thead><tbody>
    ${waiting.map((p) => `<tr><td>${esc(userName(p!.proposedBy))}</td><td>${esc(p!.request.journals[0]?.effectiveDate ?? "")}</td><td>${esc(p!.request.journals[0]?.description ?? p!.request.source.type)}</td>
      <td><button class="primary" data-act="approve" data-id="${p!.id}">Approve as ${esc(userName(state.user).split(" ")[0])}</button></td></tr>`).join("")}</tbody></table></section>`;
}

function docNotice(r: DocumentResult | MoneyResult, ok: string, body?: string): void {
  if (r.status === "refused") state.notice = { kind: "err", title: "Refused. Nothing was posted.", errors: r.errors.map((e) => ({ code: e.code as never, message: e.message, line: e.line })) };
  else if (r.status === "proposed") { proposals.push(r.proposalId); state.notice = { kind: "warn", title: "Sent for approval", body: "AI agents can only propose. Switch to Dana and approve it below." }; }
  else state.notice = { kind: "ok", title: ok, body };
}

async function saveDoc(approve: boolean): Promise<void> {
  const d = state.doc;
  const amt = parseMoney(d.amount);
  if (amt === null || amt === 0n) { state.notice = { kind: "err", title: "Enter an amount, such as 1,250.00." }; return render(); }
  const party = PARTIES.find((p) => p.id === d.partyId)!;
  const saved = await documents.saveDraft({
    kind: "invoice", direction: d.kind, principalId: state.user,
    header: { entityId: d.entity, partyId: d.partyId, documentDate: d.date, currency: d.currency || undefined },
    lines: [{ accountId: d.accountId || party.account, description: d.description || (d.kind === "sales" ? "Services" : "Purchase"), quantity: "1", unitPrice: `${amt / 100n}.${String(amt % 100n).padStart(2, "0")}`, dimensions: { [DEPT]: d.kind === "sales" ? "v-sales" : "v-ops" } }],
  });
  if (saved.status !== "saved" || !approve) {
    docNotice(saved, "Draft saved", "Drafts post nothing and take no number until they're approved.");
  } else {
    const a = await documents.approve(saved.documentId, saved.version, state.user);
    docNotice(a, a.status === "saved" ? `Approved ${a.record.number}` : "Approved", "The journal, the number and the open item were created together.");
  }
  if (saved.status === "saved") { state.doc.amount = ""; state.doc.description = ""; }
  return render();
}

async function postPayment(documentId: string): Promise<void> {
  const p = state.pay!;
  const row = state.docCache.find((x) => x.r.id === documentId)!;
  const item = itemsOf(documentId).find((i) => store.itemBalance(i.id).tx !== 0n);
  if (!item) return;
  const amount = parseMoney(p.amount), discount = parseMoney(p.discount), viaAmount = parseMoney(p.viaAmount);
  if (!amount || discount === null || viaAmount === null) { state.notice = { kind: "err", title: "Amounts are numbers with at most two decimals." }; return render(); }
  const text = (v: bigint) => `${v / 100n}.${String(v % 100n).padStart(2, "0")}`;
  const foreign = row.v.header.currency !== store.entity(row.r.entityId)!.functionalCurrency;
  const r = await payments.record({
    key: key(), principalId: state.user, entityId: row.r.entityId, partyId: item.partyId, role: row.r.direction === "sales" ? "customer" : "supplier",
    direction: row.r.direction === "sales" ? "in" : "out", date: p.date, currency: item.currency, amount: text(amount),
    via: { accountId: p.via, amount: foreign ? text(viaAmount) : undefined },
    applications: [{ itemId: item.id, amount: text(amount), discount: discount ? text(discount) : undefined }], discountAccountId: "a-4900",
  });
  docNotice(r, row.r.direction === "sales" ? "Receipt posted and applied" : "Payment posted and applied", "The money, its settlement and anything they cause posted in one commit.");
  if (r.status !== "refused") state.pay = null;
  return render();
}

/** Worked examples from the design, posted through the same services. */
async function example(n: number): Promise<void> {
  const ok = (r: DocumentResult | MoneyResult) => { if (r.status === "refused") throw new Error(r.errors.map((e) => e.message).join("; ")); return r; };
  const approved = async (direction: "sales" | "purchase", entityId: string, partyId: string, date: string, currency: string | undefined, accountId: string, description: string, amount: string) => {
    const d = ok(await documents.saveDraft({ kind: "invoice", direction, principalId: "u-sam", header: { entityId, partyId, documentDate: date, currency }, lines: [{ accountId, description, quantity: "1", unitPrice: amount, dimensions: { [DEPT]: direction === "sales" ? "v-sales" : "v-ops" } }] }));
    if (d.status !== "saved") throw new Error("not saved");
    const a = ok(await documents.approve(d.documentId, 1, "u-sam"));
    return { id: d.documentId, number: a.status === "saved" ? a.record.number : "", item: itemsOf(d.documentId)[0]!.id };
  };
  try {
    if (n === 1) {
      const inv = await approved("sales", US, "p-acme", "2026-12-01", undefined, "a-4000", "Consulting, 2/10 net 30", "2000.00");
      ok(await payments.record({ key: key(), principalId: "u-sam", entityId: US, partyId: "p-acme", role: "customer", direction: "in", date: "2026-12-08", currency: "USD", amount: "980.00", via: { accountId: "a-1000" }, applications: [{ itemId: inv.item, amount: "980.00", discount: "20.00" }], discountAccountId: "a-4900" }));
      ok(await payments.record({ key: key(), principalId: "u-sam", entityId: US, partyId: "p-acme", role: "customer", direction: "in", date: "2026-12-28", currency: "USD", amount: "1000.00", via: { accountId: "a-1000" }, applications: [{ itemId: inv.item, amount: "1000.00" }] }));
      state.openDoc.add(inv.id);
      state.notice = { kind: "ok", title: `Example 1 posted: ${inv.number}`, body: "Acme paid 980.00 on Dec 8 (half, less 2%) and 1,000.00 on Dec 28. The 20.00 discount posted to Discounts allowed. The invoice read part paid, then paid, and nobody set either." };
    } else if (n === 2) {
      const inv = await approved("sales", US, "p-bright", "2026-12-04", undefined, "a-4000", "Workshop", "750.00");
      const wire = ok(await payments.record({ key: key(), principalId: "u-sam", entityId: US, partyId: "p-bright", role: "customer", direction: "in", date: "2026-12-07", currency: "USD", amount: "800.00", via: { accountId: "a-1000" }, applications: [{ itemId: inv.item, amount: "750.00" }] }));
      const credit = wire.status === "posted" ? wire.itemIds[0]! : "";
      const refund = ok(await payments.record({ key: key(), principalId: "u-dana", entityId: US, partyId: "p-bright", role: "customer", direction: "out", date: "2026-12-10", currency: "USD", amount: "50.00", via: { accountId: "a-1050" }, applications: [{ itemId: credit, amount: "50.00" }] }));
      const transit = refund.status === "posted" ? refund.itemIds[1]! : "";
      ok(await payments.clear({ key: key(), principalId: "u-dana", itemId: transit, bankAccountId: "a-1000", bankAmount: "50.00", date: "2026-12-11" }));
      state.openDoc.add(inv.id);
      state.notice = { kind: "ok", title: `Example 2 posted: ${inv.number}`, body: "Brightline wired 800.00 for a 750.00 invoice. The 50.00 stayed on them as a credit, was refunded through payments in transit, and cleared when the bank line arrived. It never touched income." };
    } else if (n === 4) {
      const inv = await approved("sales", US, "p-acme", "2026-12-01", undefined, "a-4000", "Invoice 1061, paid by card", "500.00");
      const o1 = await approved("sales", US, "p-bright", "2026-12-01", undefined, "a-4000", "Workshop, paid by card", "400.00");
      const o2 = await approved("sales", US, "p-bright", "2026-12-01", undefined, "a-4000", "Session, paid by card", "500.00");
      const cardIn = async (partyId: string, item: string, amount: string, date: string) => {
        const r = ok(await payments.record({ key: key(), principalId: "u-sam", entityId: US, partyId, role: "customer", direction: "in", date, currency: "USD", amount, via: { accountId: "a-1060" }, applications: [{ itemId: item, amount }] }));
        return r.status === "posted" ? { receipt: r.itemIds[0]!, transit: r.itemIds[1]! } : { receipt: "", transit: "" };
      };
      const c1 = await cardIn("p-acme", inv.item, "500.00", "2026-12-03");
      const c2 = await cardIn("p-bright", o1.item, "400.00", "2026-12-03");
      const c3 = await cardIn("p-bright", o2.item, "500.00", "2026-12-04");
      ok(await payments.payout({ key: key(), principalId: "u-dana", entityId: US, itemIds: [c1.transit, c2.transit, c3.transit], bankAccountId: "a-1000", bankAmount: "1358.10", fees: "41.90", feeAccountId: "a-6950", date: "2026-12-05" }));
      const cb = ok(await payments.chargeback({ key: key(), principalId: "u-dana", receiptItemId: c1.receipt, transitAccountId: "a-1060", date: "2026-12-20", fee: "15.00", feeAccountId: "a-6950" }));
      const n1 = await approved("sales", US, "p-bright", "2026-12-15", undefined, "a-4000", "Retainer, paid by card", "600.00");
      const n2 = await approved("sales", US, "p-bright", "2026-12-15", undefined, "a-4000", "Extra hours, paid by card", "300.00");
      const c4 = await cardIn("p-bright", n1.item, "600.00", "2026-12-21");
      const c5 = await cardIn("p-bright", n2.item, "300.00", "2026-12-21");
      ok(await payments.payout({ key: key(), principalId: "u-dana", entityId: US, itemIds: [c4.transit, c5.transit, ...(cb.status === "posted" ? cb.itemIds : [])], bankAccountId: "a-1000", bankAmount: "358.60", fees: "26.40", feeAccountId: "a-6950", date: "2026-12-21" }));
      state.openDoc.add(inv.id);
      state.notice = { kind: "ok", title: `Example 4 posted: ${inv.number}`, body: "Acme paid 500.00 by card on Dec 3. The processor paid out three receipts (1,400.00) less 41.90 of fees on Dec 5. On Dec 20 Acme's bank reversed the 500.00 and the processor charged 15.00: the invoice is open again with its original due date. The Dec 21 payout of 900.00 less 26.40 of fees and the 515.00 left 358.60 in the bank. Receipts in transit is zero after each payout." };
    } else if (n === 5) {
      const bill = await approved("purchase", US, "p-paper", "2026-12-03", undefined, "a-6200", "Copier repair", "1000.00");
      ok(await payments.record({ key: key(), principalId: "u-dana", entityId: US, partyId: "p-paper", role: "supplier", direction: "out", date: "2026-12-05", currency: "USD", amount: "1000.00", via: { accountId: "a-1000" }, applications: [{ itemId: bill.item, amount: "1000.00" }] }));
      const row = (await docs.loadDocument(bill.id))!;
      const req = { documentId: bill.id, expectedVersion: row.currentVersion, kind: "invoice" as const, direction: "purchase" as const, principalId: "u-sam",
        header: { entityId: US, partyId: "p-paper", documentDate: "2026-12-03" }, lines: [{ accountId: "a-6200", description: "Copier repair", quantity: "1", unitPrice: "900.00", dimensions: { [DEPT]: "v-ops" } }] };
      const p = await documents.previewCorrection(req);
      ok(await documents.correct(req));
      state.openDoc.add(bill.id);
      state.notice = { kind: "ok", title: `Example 5 posted: ${bill.number}`, body: `A 1,000.00 bill was paid in full, then corrected to 900.00. The preview read: "${p.status === "preview" ? p.sentences.join(" ") : ""}" The payment's cash entry didn't change; 100.00 now sits with PaperCo as a credit, under Money not yet matched.` };
    } else {
      const bill = await approved("purchase", UK, "p-euro", "2026-12-03", "EUR", "a-6300", "Print run", "1200.00");
      const pay = ok(await payments.record({ key: key(), principalId: "u-dana", entityId: UK, partyId: "p-euro", role: "supplier", direction: "out", date: "2026-12-10", currency: "EUR", amount: "1200.00", via: { accountId: "a-1050", amount: "1020.00" }, applications: [{ itemId: bill.item, amount: "1200.00" }] }));
      const transit = pay.status === "posted" ? pay.itemIds[1]! : "";
      ok(await payments.clear({ key: key(), principalId: "u-dana", itemId: transit, bankAccountId: "a-1000", bankAmount: "1021.50", date: "2026-12-12" }));
      state.openDoc.add(bill.id);
      state.notice = { kind: "ok", title: `Example 3 posted: ${bill.number}`, body: "UK Ltd owed EUR 1,200.00, booked at 0.8350 (GBP 1,002.00). It paid at 0.8500 (GBP 1,020.00), and the bank took GBP 1,021.50. Loss: 18.00 from the rate, posted on the bill's item, plus 1.50 from the bank's own rate. Payables ends at zero in euros and pounds." };
    }
  } catch (err) {
    state.notice = { kind: "err", title: "The example was refused", body: String(err) };
  }
  return render();
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function draftLines(): { lines: DraftLine[]; bad: boolean } {
  let bad = false;
  const currency = state.currency || undefined;
  const lines = state.lines.filter((l) => l.accountId || l.debit || l.credit).map((l) => {
    const d = parseMoney(l.debit), c = parseMoney(l.credit);
    if (d === null || c === null) bad = true;
    return { accountId: l.accountId || "(none)", amount: (d ?? 0n) - (c ?? 0n), currency, dimensions: l.deptId ? { [DEPT]: l.deptId } : undefined };
  });
  return { lines, bad };
}

async function submit(mode: "validate" | "post"): Promise<void> {
  const { lines, bad } = draftLines();
  if (bad) { state.notice = { kind: "err", title: "Amounts are numbers with at most two decimals, such as 1,250.00." }; return render(); }
  const r = await engine.submit({
    mode, key: key(), principalId: state.user, source: { type: "manual_journal" },
    journals: [{ entityId: state.entity, effectiveDate: state.date, description: state.description || undefined, lines }],
  });
  state.preview = mode === "validate" && r.status === "valid" ? r : null;
  if (r.status === "refused") state.notice = { kind: "err", title: mode === "post" ? "The engine refused this journal. Nothing was posted." : "This would be refused.", errors: r.errors };
  else if (r.status === "valid") state.notice = { kind: "ok", title: "This journal passes every check. Post it when ready." };
  else if (r.status === "proposed") { proposals.push(r.proposalId); state.notice = { kind: "warn", title: "Sent for approval", body: "AI agents can only propose. Switch to Dana and approve it below." }; resetForm(); }
  else if (r.status === "posted") {
    const j = store.journal(r.journalIds[0]!)!;
    state.notice = { kind: "ok", title: `Posted ${entityCode(j.entityId)}-${String(j.sequenceNo).padStart(4, "0")}`, body: `Hash ${j.hash.slice(0, 16)}…, chained to the journal before it.` };
    resetForm();
  }
  render();
}
function resetForm() { state.lines = [blankLine(), blankLine()]; state.description = ""; state.preview = null; }

async function onClick(e: Event): Promise<void> {
  const t = (e.target as HTMLElement).closest<HTMLElement>("[data-act],[data-nav]");
  if (!t) return;
  if (t.dataset.nav) { state.view = t.dataset.nav as View; state.notice = null; return render(); }
  const id = t.dataset.id ?? "";
  switch (t.dataset.act) {
    case "addline": state.lines.push(blankLine()); return render();
    case "rmline": state.lines.splice(Number(t.dataset.i), 1); return render();
    case "toggle": if (state.open.has(id)) state.open.delete(id); else state.open.add(id); return render();
    case "preview": return submit("validate");
    case "post": return submit("post");
    case "tryfix":
      state.entity = US; state.date = "2026-11-28"; state.currency = ""; state.description = "Late November rent";
      state.lines = [{ accountId: "a-6100", deptId: "", debit: "1,500.00", credit: "" }, { accountId: "a-1100", deptId: "", debit: "", credit: "1,400.00" }];
      state.notice = { kind: "warn", title: "Three mistakes loaded: a closed period, a missing department and a control account, and it doesn't balance.", body: "Press Post to see the engine refuse it, line by line." };
      return render();
    case "reverse": {
      e.stopPropagation();
      const r = await engine.reverse({ journalId: id, key: key(), principalId: state.user });
      state.notice = r.status === "posted" ? { kind: "ok", title: "Reversed", body: "A new journal with the opposite amounts, linked to the original. The original never changes." }
        : r.status === "refused" ? { kind: "err", title: "The reversal was refused.", errors: r.errors } : { kind: "warn", title: "Sent for approval" };
      if (r.status === "proposed") proposals.push(r.proposalId);
      return render();
    }
    case "approve": {
      const r = await engine.approve(id, state.user);
      state.notice = r.status === "posted" ? { kind: "ok", title: "Approved and posted", body: "The journal records who proposed it and who approved it." }
        : { kind: "err", title: "Approval refused", errors: r.status === "refused" ? r.errors : [] };
      return render();
    }
    case "status": {
      const r = await commands.execute({ key: key(), principalId: state.user, command: { type: "period.setStatus", entityId: state.perEntity, periodId: t.dataset.p!, module: "gl", status: t.dataset.to as never } });
      state.notice = r.status === "done" ? { kind: "ok", title: `${periodName(t.dataset.p!)} is now ${STATUS_LABEL[t.dataset.to!]}${t.dataset.to === "closed" ? `, with ${userName(state.user)} as lock holder` : ""}` }
        : { kind: "err", title: "Refused", errors: r.errors.map((x) => ({ code: x.code as never, message: x.message })) };
      return render();
    }
    case "ask": {
      const rid = crypto.randomUUID();
      const reason = ($("#reason") as HTMLInputElement)?.value || "No reason given";
      const r = await commands.execute({ key: key(), principalId: state.user, command: { type: "period.requestReopen", requestId: rid, entityId: state.perEntity, periodId: t.dataset.p!, module: "gl", status: "open", reason } });
      if (r.status === "done") reopenIds.push(rid);
      state.notice = r.status === "done" ? { kind: "ok", title: "Request sent to the lock holder", body: "Switch to the lock holder to approve or reject it." }
        : { kind: "err", title: "Refused", errors: r.errors.map((x) => ({ code: x.code as never, message: x.message })) };
      return render();
    }
    case "decide": {
      const r = await commands.execute({ key: key(), principalId: state.user, command: { type: "period.decideReopen", requestId: id, decision: t.dataset.d as never } });
      state.notice = r.status === "done" ? { kind: "ok", title: t.dataset.d === "approve" ? "Reopened. Anything posted now shows in the report until it closes again." : "Rejected; the period stays closed." }
        : { kind: "err", title: "Refused", errors: r.errors.map((x) => ({ code: x.code as never, message: x.message })) };
      return render();
    }
    case "verify": {
      const j = verifyChains(store.allJournals(), store.chainHeads()), a = verifyAuditChains(store.allAuditEntries(), store.auditChainHeads()), inv = checkInvariants(store);
      state.verify = {
        ok: j.ok && a.ok && inv.length === 0,
        lines: [
          j.ok ? `${j.journalsChecked} journal hashes recomputed: every one matches and links to the one before.` : `Journal chain broken: ${j.problems.map((p) => `${entityCode(p.entityId)} #${p.sequenceNo} ${p.problem}`).join("; ")}`,
          a.ok ? `${a.journalsChecked} audit entries verified across ${new Set(store.allAuditEntries().map((x) => x.scopeEntityId ?? "")).size} chains.` : `Audit chain broken: ${a.problems.map((p) => p.problem).join("; ")}`,
          inv.length === 0 ? "Every journal balances, and the balance cache equals the sum of the lines."
            : `The balance cache no longer equals the lines in ${inv.filter((x) => x.startsWith("cache row")).length} places: the cache was built from what was really posted.`,
        ],
      };
      return render();
    }
    case "tamper": {
      const target = store.allJournals().find((j) => j.lines.length === 2 && j.type === "standard" && j.entityId === US && j.effectiveDate.startsWith("2026-11"));
      if (target) store.tamperForTest(target.id, (j) => ({ ...j, lines: j.lines.map((l, i) => ({ ...l, functionalAmount: l.functionalAmount + (i === 0 ? 10000n : -10000n) })) }));
      state.verify = { ok: false, lines: [`Someone with database access just added 100.00 to both lines of ${target ? `US-${String(target.sequenceNo).padStart(4, "0")}` : "a journal"}. It still balances. Press Verify.`] };
      return render();
    }
    case "doc-toggle": if (state.openDoc.has(id)) state.openDoc.delete(id); else state.openDoc.add(id); return render();
    case "doc-draft": return saveDoc(false);
    case "doc-save-approve": return saveDoc(true);
    case "doc-approve": { e.stopPropagation(); const r = await documents.approve(id, Number(t.dataset.v), state.user); docNotice(r, r.status === "saved" ? `Approved ${r.record.number}` : "Approved", "The journal, the number and the open item were created together."); return render(); }
    case "doc-unapprove": { e.stopPropagation(); const r = await documents.unapprove(id, Number(t.dataset.v), state.user); docNotice(r, "Back to draft", "The journal was reversed and the number kept. Approving again reuses it."); return render(); }
    case "doc-void": { e.stopPropagation(); const r = await documents.void(id, Number(t.dataset.v), state.user); docNotice(r, "Voided", "The journal was reversed. The number stays used, so the sequence has no gaps."); return render(); }
    case "doc-pay": {
      e.stopPropagation();
      const row = state.docCache.find((x) => x.r.id === id)!;
      const open = dial(row.r).open;
      state.pay = { documentId: id, amount: `${open / 100n}.${String(open % 100n).padStart(2, "0")}`, discount: "", date: row.v.header.documentDate > "2026-12-08" ? row.v.header.documentDate : "2026-12-08", via: "a-1000", viaAmount: "" };
      return render();
    }
    case "pay-cancel": state.pay = null; return render();
    case "fix-open": {
      e.stopPropagation();
      const row = state.docCache.find((x) => x.r.id === id)!;
      state.pay = null;
      state.fix = { documentId: id, amount: money(row.v.subtotal).replace(/,/g, ""), date: row.v.header.documentDate, accountId: row.v.lines[0]?.accountId ?? "", partyId: row.v.header.partyId ?? "", memo: row.v.header.memo ?? "", preview: null };
      return render();
    }
    case "fix-cancel": state.fix = null; return render();
    case "fix-preview": {
      const p = await documents.previewCorrection(fixRequest(id));
      if (p.status === "preview") { state.fix!.preview = p.sentences; state.notice = null; }
      else state.notice = { kind: "err", title: "This change would be refused.", errors: p.errors.map((x) => ({ code: x.code as never, message: x.message })) };
      return render();
    }
    case "fix-save": {
      const r = await documents.correct(fixRequest(id));
      docNotice(r, "Changed", "A reversal and a replacement sharing one correction ID, the new version, and any payment moves, in one commit.");
      if (r.status !== "refused") state.fix = null;
      return render();
    }
    case "pay-post": return postPayment(id);
    case "release": {
      e.stopPropagation();
      const r = await payments.release({ key: key(), principalId: state.user, settlementId: id, date: "2026-12-29" });
      docNotice(r, "Undone", "A second settlement record with the amounts negated; anything the first posted is reversed. The money is back on account.");
      return render();
    }
    case "apply": {
      const target = ($(`#apply-${id}`) as HTMLSelectElement | null)?.value;
      const item = target ? itemsOf(target).find((i) => store.itemBalance(i.id).tx !== 0n) : undefined;
      if (!item) return;
      const a = store.itemBalance(id).tx, b = store.itemBalance(item.id).tx;
      const amt = (a < 0n ? -a : a) < (b < 0n ? -b : b) ? (a < 0n ? -a : a) : (b < 0n ? -b : b);
      const r = await payments.apply({ key: key(), principalId: state.user, targetItemId: item.id, sourceItemId: id, amount: `${amt / 100n}.${String(amt % 100n).padStart(2, "0")}`, date: "2026-12-29" });
      docNotice(r, "Applied", "A plain settlement: it posts nothing, because both items already sit on the same control account.");
      return render();
    }
    case "clear": {
      const v = ($(`#clear-${id}`) as HTMLInputElement | null)?.value ?? "";
      const r = await payments.clear({ key: key(), principalId: state.user, itemId: id, bankAccountId: "a-1000", bankAmount: v.replace(/,/g, ""), date: "2026-12-30" });
      docNotice(r, "Matched to the bank line", "Payments in transit cleared against the bank. Any gap posted as well.");
      return render();
    }
    case "ex1": return example(1);
    case "ex2": return example(2);
    case "ex3": return example(3);
    case "ex4": return example(4);
    case "ex5": return example(5);
    case "reset":
      $("#main").innerHTML = `<p class="sub">Rebuilding the demo company…</p>`;
      await seed(); state.verify = null; state.notice = { kind: "ok", title: "Demo reset to its starting data." };
      return render();
  }
}

function onInput(e: Event): void {
  const t = e.target as HTMLInputElement;
  if (t.dataset.line !== undefined) {
    (state.lines[Number(t.dataset.line)] as Record<string, string>)[t.dataset.f!] = t.value;
    state.preview = null;
    if (t.tagName === "SELECT") render(); else updateTotals();
    return;
  }
  if (t.dataset.f) { (state as unknown as Record<string, string>)[t.dataset.f] = t.value; state.preview = null; if (t.tagName === "SELECT") render(); return; }
  if (t.dataset.tb) { (state as unknown as Record<string, string>)[t.dataset.tb] = t.value; { void render(); return; } }
  if (t.dataset.per) { state.perEntity = t.value; { void render(); return; } }
  if (t.dataset.d) {
    (state.doc as Record<string, string>)[t.dataset.d] = t.value;
    if (t.dataset.d === "kind") { state.doc.partyId = PARTIES.find((p) => p.role === (t.value === "sales" ? "customer" : "supplier"))!.id; state.doc.accountId = ""; }
    if (t.dataset.d === "entity") state.doc.currency = "";
    if (t.tagName === "SELECT") void render();
    return;
  }
  if (t.dataset.p && state.pay) { (state.pay as Record<string, string>)[t.dataset.p] = t.value; return; }
  if (t.dataset.x && state.fix) { (state.fix as Record<string, unknown>)[t.dataset.x] = t.value; state.fix.preview = null; if (t.tagName === "SELECT") void render(); return; }
  if (t.id === "user") { state.user = t.value; state.notice = null; { void render(); return; } }
}

document.addEventListener("click", (e) => { void onClick(e); });
document.addEventListener("change", onInput);
document.addEventListener("input", (e) => { const t = e.target as HTMLElement; if (t.tagName === "INPUT" && (t as HTMLInputElement).type !== "date") onInput(e); });

seed().then(() => render()).catch((err) => { $("#main").innerHTML = `<div class="notice err"><b>The demo failed to start.</b><p>${esc(err)}</p></div>`; });
