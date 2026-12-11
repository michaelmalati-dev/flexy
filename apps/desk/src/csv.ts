// CSV downloads made in the browser from what is on screen. A number is cents
// and is written as dollars; text is written as it is, quoted when it must be.

/** The CSV text for rows. Text a spreadsheet would read as a formula (such as "=HYPERLINK(...)") is written as plain text. */
export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    if (typeof v === "number") return (v / 100).toFixed(2);
    const t = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
    // A carriage return is quoted too (QA round 4, M-7): spreadsheets read a bare one as the end of a row.
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}

/** Downloads rows as a CSV file named `name`. */
export function download(name: string, rows: (string | number)[][]) {
  const blob = new Blob([toCsv(rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Reads CSV text into rows of cells: commas, quoted cells with "" for a quote, and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const t = text.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/** The lead fields an import reads, and the column names each is found under (case and spacing ignored). */
export const LEAD_COLUMNS: Record<string, string[]> = {
  company: ["company", "company name", "business", "account", "organization"],
  contactName: ["contact", "contact name", "name", "person"],
  contactEmail: ["email", "contact email", "e-mail"],
  source: ["source", "lead source"],
  industry: ["industry"],
  users: ["users", "seats"],
  plan: ["plan"],
  monthly: ["monthly", "monthly price", "price", "mrr", "monthly ($)"],
  score: ["score"],
  scoreNote: ["why", "score note", "why this score", "notes", "note"],
  lastContactOn: ["last contact", "last contact on", "last contacted"],
};

export interface LeadRow {
  company: string; contactName?: string; contactEmail?: string; source?: string; industry?: string; users?: number; plan?: string;
  monthlyCents?: number; score?: number; scoreNote?: string; lastContactOn?: string;
}

/**
 * Turns a CSV with a header row into leads. Returns the leads, the columns it
 * used, and a message per row it couldn't read (a number that isn't one); the
 * server checks everything again.
 */
export function leadsFromCsv(text: string): { leads: LeadRow[]; used: string[]; problems: string[] } {
  const [head, ...body] = parseCsv(text);
  if (!head) return { leads: [], used: [], problems: ["The file is empty."] };
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const at: Record<string, number> = {};
  for (const [field, names] of Object.entries(LEAD_COLUMNS)) {
    const i = head.findIndex((h) => names.includes(norm(h)));
    if (i >= 0) at[field] = i;
  }
  if (at.company === undefined) return { leads: [], used: [], problems: ['There is no "Company" column.'] };
  const problems: string[] = [];
  const num = (v: string | undefined, what: string, line: number): number | undefined => {
    const t = (v ?? "").replace(/[$,\s]/g, "");
    if (t === "") return undefined;
    const n = Number(t);
    if (!Number.isFinite(n)) { problems.push(`Row ${line}: the ${what} isn't a number.`); return undefined; }
    return n;
  };
  const leads = body.map((r, k): LeadRow => {
    const line = k + 1;
    const get = (f: string) => (at[f] === undefined ? undefined : (r[at[f]!] ?? "").trim() || undefined);
    const monthly = num(get("monthly"), "monthly price", line);
    const users = num(get("users"), "number of users", line);
    const score = num(get("score"), "score", line);
    const lead: LeadRow = { company: get("company") ?? "" };
    for (const f of ["contactName", "contactEmail", "source", "industry", "plan", "scoreNote", "lastContactOn"] as const) { const v = get(f); if (v) lead[f] = v; }
    if (users !== undefined) lead.users = users;
    if (score !== undefined) lead.score = score;
    if (monthly !== undefined) lead.monthlyCents = Math.round(monthly * 100);
    return lead;
  });
  return { leads, used: Object.keys(at), problems };
}
