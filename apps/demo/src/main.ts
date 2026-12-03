// Flexy ledger demo: the real posting engine and command engine from
// packages/ledger, running in the browser against an in-memory store.
// Nothing here is a mock: every refusal, hash and balance comes from the engine.

import {
  CommandEngine, InMemoryLedgerStore, PostingEngine, buildMonthlyCalendar, checkInvariants,
  postingsWhileReopened, trialBalance, verifyAuditChains, verifyChains,
  type Account, type DraftLine, type LedgerError, type PostedJournal, type PostingResult, type SetupCommand,
} from "../../../packages/ledger/src";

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
  ["a-1100", "1100", "Accounts receivable", "asset", { controlSubledger: "receivables" }],
  ["a-2000", "2000", "Accounts payable", "liability", { controlSubledger: "payables" }],
  ["a-3000", "3000", "Owner's equity", "equity"],
  ["a-4000", "4000", "Consulting income", "revenue"],
  ["a-6000", "6000", "Operating expenses", "expense"],
  ["a-6100", "6100", "Rent", "expense", { parentId: "a-6000" }],
  ["a-6200", "6200", "Office supplies", "expense", { parentId: "a-6000" }],
  ["a-6300", "6300", "Software", "expense", { parentId: "a-6000" }],
  ["a-6400", "6400", "Travel", "expense", { parentId: "a-6000" }],
  ["a-7999", "7999", "Currency rounding", "expense"],
];

let store: InMemoryLedgerStore;
let engine: PostingEngine;
let commands: CommandEngine;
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
  proposals = [];
  reopenIds = [];

  await run({ type: "principal.create", principal: { id: "u-dana", kind: "person", name: "Dana Ortiz", roles: ["close_periods", "manage_chart"] } });
  await run({ type: "principal.create", principal: { id: "u-sam", kind: "person", name: "Sam Lee", roles: ["close_periods"] } });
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
  await run({ type: "entity.create", entity: { id: US, code: "US", name: "Flexy Demo Co (US)", kind: "legal", functionalCurrency: "USD", calendarId: CAL, roundingAccountId: "a-7999" } });
  await run({ type: "entity.create", entity: { id: UK, code: "UK", name: "Flexy Demo Ltd (UK)", kind: "legal", functionalCurrency: "GBP", calendarId: CAL, roundingAccountId: "a-7999" } });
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

type View = "journals" | "trial" | "periods" | "audit";
const state = {
  view: "journals" as View,
  user: "u-sam",
  entity: US,
  date: localToday(),
  currency: "",
  description: "",
  lines: [blankLine(), blankLine()],
  notice: null as null | { kind: "ok" | "warn" | "err"; title: string; errors?: LedgerError[]; body?: string },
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

function render(): void {
  document.querySelectorAll<HTMLElement>("[data-nav]").forEach((a) => a.setAttribute("aria-current", String(a.dataset.nav === state.view)));
  ($("#user") as HTMLSelectElement).value = state.user;
  $("#main").innerHTML = state.view === "journals" ? viewJournals()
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
  const props = waiting.length ? `<section class="card"><h2>Waiting for approval</h2><p class="sub">An AI agent can only propose. A person other than the agent's owner approves the exact journal it will post.</p>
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
      const j = verifyChains(store.allJournals()), a = verifyAuditChains(store.allAuditEntries()), inv = checkInvariants(store);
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
  if (t.dataset.tb) { (state as unknown as Record<string, string>)[t.dataset.tb] = t.value; return render(); }
  if (t.dataset.per) { state.perEntity = t.value; return render(); }
  if (t.id === "user") { state.user = t.value; state.notice = null; return render(); }
}

document.addEventListener("click", (e) => { void onClick(e); });
document.addEventListener("change", onInput);
document.addEventListener("input", (e) => { const t = e.target as HTMLElement; if (t.tagName === "INPUT" && (t as HTMLInputElement).type !== "date") onInput(e); });

seed().then(render).catch((err) => { $("#main").innerHTML = `<div class="notice err"><b>The demo failed to start.</b><p>${esc(err)}</p></div>`; });
