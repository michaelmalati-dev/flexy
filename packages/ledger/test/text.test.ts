// Free text (#99): which characters no store can keep, which new text may
// not hold, the caps by field name, and how the engine checks a key: what no
// store can keep before the replay lookup (Postgres can't look up a key with
// NUL in it), the rest of the rule and its length after (an earlier posting
// under such a key still answers). Every field the services and commands
// accept is run on both stores by documents/test/free-text.test.ts and
// db/test/free-text.test.ts; text already stored, by stored-text.test.ts.

import { describe, expect, it, vi } from "vitest";
import { CommandEngine, PostingEngine, disallowedCharacter, requestHashOf, storableTextErrors, textErrors, unstorableCharacter, type PostingRequest } from "../src";
import { A, MICHAEL, US, setup } from "./fixtures";

const codes = (r: { status: string; errors?: { code: string; field?: string | undefined }[] }) => (r.status === "refused" ? r.errors!.map((e) => `${e.code} ${e.field}`) : [r.status]);

describe("the characters free text can't hold (#99)", () => {
  it("new text: refuses control characters but tab and line breaks, unpaired surrogates and noncharacters, and takes the rest", () => {
    const refused = ["\u0000", "\u0008", "\u000b", "\u000c", "\u000e", "\u001f", "\u007f", "\u0080", "\u0085", "\u009f", "\ud800", "\udbff", "\udc00", "\udfff",
      "\ude00\ud83d", "\ufdd0", "\ufdef", "\ufffe", "\uffff", "\u{1fffe}", "\u{1ffff}", "\u{10fffe}", "\u{10ffff}"];
    expect(refused.map((c) => disallowedCharacter(`ok ${c} ok`))).toEqual(refused.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`));
    const taken = ["\t", "\n", "\r", " ", "\u00a0", "é", "e\u0301", "\u200b", "\u200d", "\ufeff", "\ufffd", "\ue000", "\ufdcf", "\ufdf0", "\u{1f600}", "\u{1fffd}", "\u{10fffd}"];
    expect(taken.map((c) => disallowedCharacter(`ok ${c} ok`))).toEqual(taken.map(() => undefined));
    // No store can keep only NUL and an unpaired surrogate. The rest of what new text may not hold, Postgres keeps.
    expect(refused.map((c) => unstorableCharacter(`ok ${c} ok`) !== undefined)).toEqual(refused.map((c) => c === "\u0000" || /^[\ud800-\udfff]/u.test(c)));
    // The message says which it is.
    expect(textErrors({ a: "x\u0000", b: "x\u0085" }).map((e) => e.message)).toEqual([
      "The text holds a character no store can keep (U+0000): a NUL or an unpaired surrogate",
      "The text holds a character that isn't allowed (U+0085): control characters other than tab and line breaks, and noncharacters, are refused",
    ]);
  });

  it("checks every string and object key, caps a field by its name, gives a list's items the list's cap, and leaves fields with rules of their own to them", () => {
    const problems = (x: unknown) => textErrors(x).map((e) => `${e.code} ${e.field}`);
    expect(problems({ name: "x".repeat(200), memo: "x".repeat(4000), key: "x".repeat(200), id: "x".repeat(10_000) })).toEqual([]);
    expect(problems({ name: "x".repeat(201), memo: "x".repeat(4001), key: "x".repeat(201), id: "x".repeat(10_001) }))
      .toEqual(["TEXT_TOO_LONG name", "TEXT_TOO_LONG memo", "TEXT_TOO_LONG key", "TEXT_TOO_LONG id"]);
    expect(problems({ roles: ["admin", "y".repeat(101)], dimensions: { "a\u0000": "b" }, lines: [{ description: "z\ud800" }] }))
      .toEqual(["TEXT_TOO_LONG roles.1", "TEXT_INVALID dimensions.a\u0000", "TEXT_INVALID lines.0.description"]);
    // Contacts, addresses, receipts and a mileage rate's reason have rules and codes of their own: their callers name them, and the walk leaves them alone.
    const party = { changes: { contacts: [{ name: "n".repeat(300), email: "e\u0000" }], addresses: [{ lines: ["l\ud800"] }] }, memo: "m\uffff" };
    expect(textErrors(party, "", new Set(["contacts", "addresses"])).map((e) => `${e.code} ${e.field}`)).toEqual(["TEXT_INVALID memo"]);
    expect(problems(party)).toEqual(["TEXT_TOO_LONG changes.contacts.0.name", "TEXT_INVALID changes.contacts.0.email", "TEXT_INVALID changes.addresses.0.lines.0", "TEXT_INVALID memo"]);
    // Text copied from stored records is only held to what a store can keep: no caps, and nothing a store keeps is refused.
    const copied = { description: "d".repeat(5000), reference: "r\u0085", authority: "s\ufffe", source: { id: "x\u0000" }, unit: "u\ud800" };
    expect(storableTextErrors(copied).map((e) => `${e.code} ${e.field}`)).toEqual(["TEXT_INVALID source.id", "TEXT_INVALID unit"]);
    expect(storableTextErrors(copied, (path) => path === "source.id").map((e) => e.field)).toEqual(["unit"]);
    // Nesting past the limit is refused, not left unchecked, by both walks.
    const deep = (n: number, leaf: unknown): unknown => (n === 0 ? leaf : { a: deep(n - 1, leaf) });
    for (const walk of [textErrors, storableTextErrors]) {
      expect(walk(deep(31, "x\u0000")).map((e) => e.message.startsWith("The text holds"))).toEqual([true]);
      expect(walk(deep(40, "fine")).map((e) => [e.code, e.message.startsWith("This part is nested more than 32 levels deep")])).toEqual([["TEXT_INVALID", true]]);
    }
    // Nothing is cleaned up: the text checked is left exactly as it was.
    const text = { memo: " Café \r\n" };
    textErrors(text);
    expect(text).toEqual({ memo: " Café \r\n" });
  });
});

describe("the engine and commands check text before they look anything up (#99)", () => {
  const journal = (description?: string): PostingRequest["journals"] => [{ entityId: US, effectiveDate: "2026-12-03", description, lines: [
    { accountId: A.cash, amount: 100n, currency: "USD" }, { accountId: A.sales, amount: -100n, currency: "USD" }] }];

  it("refuses a key no store can keep without asking the store for it, and finds no posting under it", async () => {
    const { store } = setup();
    const engine = new PostingEngine(store);
    const look = vi.spyOn(store, "loadPosting");
    const r = await engine.submit({ mode: "post", key: "k\u0000", principalId: MICHAEL, source: { type: "manual_journal" }, journals: journal() });
    expect(codes(r)).toEqual(["TEXT_INVALID key"]);
    expect(await engine.replayOf(MICHAEL, "k\ud800", "intent")).toBeUndefined();
    expect(await engine.replayOf("scope\u0000", "k", "intent")).toBeUndefined();
    const commands = new CommandEngine(store);
    const cmd = vi.spyOn(store, "loadCommand");
    expect(codes(await commands.execute({ key: "c\u0000", principalId: MICHAEL, command: { type: "principal.setRoles", principalId: MICHAEL, roles: ["admin"] } }))).toEqual(["TEXT_INVALID key"]);
    expect([look.mock.calls.length, cmd.mock.calls.length]).toEqual([0, 0]);
  });

  it("replays a posting made under a key with a C1 control, which a store keeps, and refuses a new one", async () => {
    const { store } = setup();
    const engine = new PostingEngine(store);
    const old: PostingRequest = { mode: "post", key: "k\u0085", principalId: MICHAEL, source: { type: "manual_journal" }, journals: journal("Before the rule") };
    const requestHash = requestHashOf(old, await store.setup());
    await store.commit({ entityIds: [], keys: [{ keyScope: MICHAEL, key: old.key }], journalIds: [] }, (tx) => tx.insertPosting({
      id: "posting-before-the-rule", keyScope: MICHAEL, key: old.key, requestHash, principalId: MICHAEL, journalIds: [], committedAt: "2026-12-01T00:00:00.000Z",
    }));
    const again = await engine.submit(old);
    expect([again.status, again.status === "posted" && again.postingId]).toEqual(["posted", "posting-before-the-rule"]);
    expect(await engine.replayOf(MICHAEL, old.key, "another intent")).toMatchObject({ status: "refused" });
    expect(codes(await engine.submit({ ...old, key: "j\u0085" }))).toEqual(["TEXT_INVALID key"]);
  });

  it("replays a posting made under a key longer than the cap, and refuses a new one", async () => {
    const { store } = setup();
    const engine = new PostingEngine(store);
    const old: PostingRequest = { mode: "post", key: "k".repeat(201), principalId: MICHAEL, source: { type: "manual_journal" }, journals: journal("Before the cap") };
    // A posting from before keys had a cap, written straight to the store.
    const requestHash = requestHashOf(old, await store.setup());
    await store.commit({ entityIds: [], keys: [{ keyScope: MICHAEL, key: old.key }], journalIds: [] }, (tx) => tx.insertPosting({
      id: "posting-before-the-cap", keyScope: MICHAEL, key: old.key, requestHash, principalId: MICHAEL, journalIds: [], committedAt: "2026-12-01T00:00:00.000Z",
    }));
    const again = await engine.submit(old);
    expect([again.status, again.status === "posted" && again.postingId]).toEqual(["posted", "posting-before-the-cap"]);
    expect(codes(await engine.submit({ ...old, journals: journal("Other content") }))).toEqual(["IDEMPOTENCY_CONFLICT undefined"]);
    expect(codes(await engine.submit({ ...old, key: "j".repeat(201) }))).toEqual(["TEXT_TOO_LONG key"]);
  });
});
