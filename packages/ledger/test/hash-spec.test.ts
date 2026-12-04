// docs/hash-spec.md is the published form of the journal hash (LED-2): a
// verifier written from it alone must get the hash journalHash() gets
// (#28 L2). These tests read the spec itself, so the two can't drift apart.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalJson, dimensionSetId, journalHash, journalHashContent, sha256Hex, type PostedJournal, type PostedLine, type PostingRequest, type Rate } from "../src";
import { A, US, journal, line, post, setup } from "./fixtures";

const spec = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "hash-spec.md"), "utf8");

/** The text of a section, from its heading to the next heading of the same or a higher level. */
function section(heading: string): string {
  const start = spec.indexOf(`\n${heading}\n`);
  if (start < 0) throw new Error(`docs/hash-spec.md has no section "${heading}"`);
  const level = heading.match(/^#+/)![0].length;
  const rest = spec.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`\\n#{1,${level}} `));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The backticked names in the first column of each table in a section, one list per table. */
function tableFields(text: string): string[][] {
  const tables: string[][] = [];
  let current: string[] | undefined;
  for (const row of text.split("\n")) {
    if (!row.startsWith("|")) { current = undefined; continue; }
    const first = row.split("|")[1]!.trim();
    if (/^-+$/.test(first.replaceAll(" ", "")) || !first.startsWith("`")) continue; // header or rule
    if (!current) tables.push(current = []);
    current.push(...[...first.matchAll(/`([^`]+)`/g)].map((m) => m[1]!));
  }
  return tables;
}

const rate = (r: string, to = "GBP"): Rate => ({ from: "EUR", to, date: "2026-12-01", type: "daily", rate: r, source: "test" });

/** A line with every optional field set. */
function fullLine(n: number): PostedLine {
  return {
    id: `line-${n}`, lineNo: n, accountId: "acct-receivables", dimensionSetId: "set-1", dimensions: { "dim-dept": "dept-sales" },
    partyId: "party-1", txCurrency: "EUR", txScale: 2, txAmount: 12000n,
    functionalRate: rate("0.8350"), functionalScale: 2, functionalAmount: 10020n,
    reportingRate: rate("1.0599", "USD"), reportingScale: 2, reportingAmount: 12719n,
    taxCode: "OUT_OF_SCOPE", quantity: 15n, quantityScale: 1, unit: "bbl", descriptionDigest: "d".repeat(64),
    engineLine: "rounding", subledgerKind: "receivables", subledgerRecordId: "item-1",
  };
}

/** A journal with every optional field set. */
function fullJournal(): PostedJournal {
  return {
    id: "journal-1", postingId: "posting-1", entityId: "entity-uk", layerId: "layer-base", sequenceNo: 7,
    effectiveDate: "2026-12-03", periodId: "period-dec", recordedAt: "2026-12-03T19:00:00.000Z",
    type: "standard", module: "receivables", source: { type: "invoice", id: "doc-1", version: 2 },
    postingGroupId: "posting-1", reversesJournalId: "journal-0", correctionId: "correction-1",
    postedBy: "p-michael", approvedBy: ["p-controller"], functionalCurrency: "GBP", reportingCurrency: "USD",
    descriptionDigest: "e".repeat(64), hashVersion: 1, prevHash: "f".repeat(64), hash: "",
    lines: [fullLine(1), { ...fullLine(2), txAmount: -12000n, functionalAmount: -10020n, reportingAmount: -12719n }],
  };
}

/** The same value, changed. */
function changed(key: string, v: unknown): unknown {
  if (key === "source") return { ...(v as object), type: "other" };
  if (typeof v === "bigint") return v + 1n;
  if (typeof v === "number") return v + 1;
  if (typeof v === "string") return `${v}-changed`;
  if (Array.isArray(v)) return [...v, "p-other"];
  if (v && typeof v === "object" && "rate" in v) return { ...v, rate: "2" };
  if (v && typeof v === "object") return { ...v, "dim-other": "value-other" };
  throw new Error(`No change for ${key}`);
}

const hashOf = ({ hash: _h, ...rest }: PostedJournal) => journalHash(rest);

/**
 * The spec's worked example: a UK entity's euro invoice for 120.00, as the
 * engine holds it. The control line names its open item; the sales line has
 * no optional fields. The lines come in reverse order: they hash by number.
 */
function exampleJournal(): PostedJournal {
  const base = {
    dimensionSetId: dimensionSetId({}), dimensions: {}, txCurrency: "EUR", txScale: 2, functionalScale: 2, reportingScale: 2,
    functionalRate: rate("0.8350"), reportingRate: rate("1.0599", "USD"), taxCode: "OUT_OF_SCOPE",
  };
  return {
    id: "0193a1b2-0000-7000-8000-000000000002", postingId: "0193a1b2-0000-7000-8000-000000000001",
    entityId: "0193a1b2-0000-7000-8000-0000000000e1", layerId: "0193a1b2-0000-7000-8000-0000000000b1", sequenceNo: 2,
    effectiveDate: "2026-12-03", periodId: "0193a1b2-0000-7000-8000-0000000000d1", recordedAt: "2026-12-03T19:00:00.000Z",
    type: "standard", module: "receivables", source: { type: "invoice", id: "0193a1b2-0000-7000-8000-0000000000c1", version: 1 },
    postedBy: "0193a1b2-0000-7000-8000-0000000000a1", approvedBy: [], functionalCurrency: "GBP", reportingCurrency: "USD",
    hashVersion: 1, prevHash: "9f".repeat(32), hash: "",
    lines: [
      { ...base, id: "0193a1b2-0000-7000-8000-000000000012", lineNo: 2, accountId: "0193a1b2-0000-7000-8000-0000000000f2",
        txAmount: -12000n, functionalAmount: -10020n, reportingAmount: -12719n },
      { ...base, id: "0193a1b2-0000-7000-8000-000000000011", lineNo: 1, accountId: "0193a1b2-0000-7000-8000-0000000000f1",
        partyId: "0193a1b2-0000-7000-8000-0000000000a9", txAmount: 12000n, functionalAmount: 10020n, reportingAmount: 12719n,
        subledgerKind: "receivables", subledgerRecordId: "0193a1b2-0000-7000-8000-0000000000c2" },
    ],
  };
}

describe("docs/hash-spec.md and journalHash() agree (#28 L2, LED-2)", () => {
  const content = section("## Content (version 1)");
  const [journalFields, lineTable] = tableFields(content);
  // Line members have their own table; an older form of the spec listed them in the `lines` row.
  const lineFields = lineTable ?? [...(content.match(/\| `lines` \|[^\n]*each with:([^\n]*)/)?.[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

  it("the spec's journal members are exactly the journal fields the hash covers", () => {
    const base = fullJournal();
    const covered = Object.keys(base).filter((k) => k !== "hash" && k !== "lines"
      && hashOf({ ...base, [k]: changed(k, base[k as keyof PostedJournal]) } as PostedJournal) !== hashOf(base));
    // hashVersion is written as `v`.
    expect([...covered.map((k) => (k === "hashVersion" ? "v" : k)), "lines"].sort()).toEqual([...journalFields!].sort());
  });

  it("the spec's line members are exactly the line fields the hash covers", () => {
    const base = fullJournal();
    const covered = Object.keys(base.lines[0]!).filter((k) => {
      const l = base.lines[0]!;
      return hashOf({ ...base, lines: [{ ...l, [k]: changed(k, l[k as keyof PostedLine]) }, base.lines[1]!] }) !== hashOf(base);
    });
    expect(covered.sort()).toEqual([...lineFields!].sort());
  });

  it("the hashed JSON uses exactly the names in the tables", () => {
    const content = journalHashContent(fullJournal()) as Record<string, unknown> & { lines: Record<string, unknown>[] };
    expect(Object.keys(content).sort()).toEqual([...journalFields!].sort());
    expect(Object.keys(content.lines[0]!).sort()).toEqual([...lineFields!].sort());
  });

  it("hashes a rate as its decimal alone: its type, source and date aren't hashed", () => {
    const j = fullJournal();
    const other = { ...j, lines: j.lines.map((l) => ({ ...l, functionalRate: { ...l.functionalRate!, type: "contract" as const, source: "transaction", date: "2026-11-30" } })) };
    expect(hashOf(other)).toBe(hashOf(j));
  });

  it("derives a dimension set's ID as the spec says", () => {
    const text = section("## Content (version 1)");
    expect(text).toContain("`dimensionId=valueId` pairs sorted by dimension ID and joined with `;`");
    expect(dimensionSetId({})).toBe(sha256Hex(""));
    expect(dimensionSetId({ "dim-b": "value-2", "dim-a": "value-1" })).toBe(sha256Hex("dim-a=value-1;dim-b=value-2"));
  });

  it("hashes lines in line-number order, whatever order a reader returns them in", () => {
    const j = fullJournal();
    expect(hashOf({ ...j, lines: [...j.lines].reverse() })).toBe(hashOf(j));
  });

  it("hashes the source as its type, ID and version only", () => {
    const j = fullJournal();
    expect(hashOf({ ...j, source: { ...j.source, note: "from the import" } as PostedJournal["source"] })).toBe(hashOf(j));
    expect(hashOf({ ...j, source: { type: "invoice", id: "doc-1" } })).not.toBe(hashOf(j));
  });

  it("matches the spec's worked example byte for byte", () => {
    const example = section("## Example (version 1)");
    const blocks = [...example.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
    expect(blocks).toHaveLength(1);
    const published = JSON.parse(blocks[0]!) as unknown;
    const stated = example.match(/hash = ([0-9a-f]{64})/)?.[1];
    // The block is canonical apart from whitespace: its keys are sorted and nothing is undefined.
    expect(canonicalJson(published)).toBe(JSON.stringify(published));
    expect(sha256Hex(canonicalJson(published))).toBe(stated);
    // The code builds the same bytes from the journal the example describes.
    expect(canonicalJson(journalHashContent(exampleJournal()))).toBe(canonicalJson(published));
    expect(hashOf(exampleJournal())).toBe(stated);
  });

  it("the engine stores a source as the spec hashes it, so both stores keep the same journal", async () => {
    const { store, engine } = setup();
    const r = await engine.submit(post("k1", [journal([line(A.supplies, 500n), line(A.cash, -500n)], { entityId: US })], {
      source: { type: "manual_journal", id: "batch-7", note: "from the import" } as PostingRequest["source"],
    }));
    if (r.status !== "posted") throw new Error(r.status);
    expect(store.journal(r.journalIds[0]!)!.source).toEqual({ type: "manual_journal", id: "batch-7" });
  });
});
