// Issue #28 M1 and the review of #68: the rounding line holds rounding and
// nothing else (LED-9, invariant 1), and every journal that is out only by
// conversion rounding still posts. The rule is in balancesBeforeRounding and
// addRoundingLine (engine.ts).

import { describe, expect, it } from "vitest";
import { checkInvariants, convert, normalizeDecimal, roundDiv, type DraftLine, type PostingResult } from "../src";
import { A, MICHAEL, UK, US, journal, line, post, setup } from "./fixtures";

function codes(r: PostingResult): string[] {
  return r.status === "refused" ? r.errors.map((e) => e.code) : [r.status];
}
const UNBALANCED = ["UNBALANCED_FUNCTIONAL", "UNBALANCED_REPORTING"];
const eur = (amount: bigint, accountId: string = A.software) => line(accountId, amount, { currency: "EUR" });

/** Posts one journal on a fresh ledger; returns the codes and the engine's rounding line as [home, reporting]. */
async function run(lines: DraftLine[], extra: Parameters<typeof journal>[1] = {}, world = setup()) {
  const r = await world.engine.submit(post("k", [journal(lines, extra)]));
  const rounding = r.status === "posted" ? world.store.journal(r.journalIds[0]!)!.lines.find((l) => l.engineLine === "rounding") : undefined;
  if (r.status === "posted") expect(checkInvariants(world.store)).toEqual([]);
  return { codes: codes(r), rounding: rounding ? [rounding.functionalAmount, rounding.reportingAmount] : undefined };
}

/** GBP home, USD reporting, with rates that agree exactly: EUR→GBP 0.8333 × GBP→USD 1.27 = EUR→USD 1.058291. */
function triangulated() {
  const w = setup();
  w.store.addRate({ from: "EUR", to: "GBP", date: "2026-12-20", type: "daily", rate: "0.8333", source: "test" })
    .addRate({ from: "EUR", to: "USD", date: "2026-12-20", type: "daily", rate: "1.058291", source: "test" })
    .addRate({ from: "USD", to: "GBP", date: "2026-12-20", type: "daily", rate: "0.787401574803", source: "test" });
  return w;
}
const uk = { entityId: UK, effectiveDate: "2026-12-20" };

describe("a real imbalance never reaches the rounding line (LED-9)", () => {
  it("refuses one cent beside a zero foreign line, or two, or fifty cents beside 99", async () => {
    expect((await run([line(A.supplies, 1n), eur(0n)])).codes).toEqual(UNBALANCED);
    // Two zero lines would allow a cent if zero lines counted.
    expect((await run([line(A.supplies, 1n), eur(0n), eur(0n)])).codes).toEqual(UNBALANCED);
    expect((await run([line(A.supplies, 50n), ...Array.from({ length: 99 }, () => eur(0n))])).codes).toEqual(UNBALANCED);
  });

  it("refuses a home amount one cent either side of what the foreign lines are worth", async () => {
    // EUR 100.00 at 1.0599 is USD 105.99.
    expect((await run([eur(10000n), line(A.cash, -10598n)])).codes).toEqual(UNBALANCED);
    expect((await run([eur(10000n), line(A.cash, -10600n)])).codes).toEqual(UNBALANCED);
    expect(await run([eur(10000n), line(A.cash, -10599n)])).toEqual({ codes: ["posted"], rounding: undefined });
  });

  it("tells the whole amount from a cent more, where the per-line allowance can't", async () => {
    // EUR 50.00 + 50.00: 53.00 + 53.00 line by line (52.995 rounds up), 105.99 as a whole.
    const two = [eur(5000n), eur(5000n)];
    // Line by line: balanced as it stands.
    expect(await run([...two, line(A.cash, -10600n)])).toEqual({ codes: ["posted"], rounding: undefined });
    // The whole amount: one cent of rounding.
    expect(await run([...two, line(A.cash, -10599n)])).toEqual({ codes: ["posted"], rounding: [-1n, -1n] });
    // One cent past the line-by-line total: within half a cent per converted line, but not rounding.
    expect((await run([...two, line(A.cash, -10601n)])).codes).toEqual(UNBALANCED);
    // Two cents short of the whole amount, three lines: the same.
    expect((await run([eur(3333n), eur(3333n), eur(3334n), line(A.cash, -10598n)])).codes).toEqual(UNBALANCED);
  });

  it("gives stated amounts no allowance", async () => {
    const { engine } = setup();
    const opening = (key: string, equity: bigint) => engine.submit(post(key, [journal([
      line(A.eurBank, 10000n, { currency: "EUR", functionalAmount: 10500n, reportingAmount: 10500n }), line(A.equity, equity),
    ], { type: "opening" })], { source: { type: "opening_balances" } }));
    expect(codes(await opening("a", -10499n))).toEqual(UNBALANCED);
    expect(codes(await opening("b", -10500n))).toEqual(["posted"]);
  });

  it("refuses a reporting difference too large to be rounding, though home currency balances", async () => {
    // The fixtures' rates don't agree: EUR→GBP 0.8350 × GBP→USD 1.27 is 1.06045, not 1.0599.
    // On EUR 1,000.00 that is 55 cents of reporting difference: a rate problem, not rounding.
    expect((await run([eur(100000n), line(A.cash, -83500n)], { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
    // On EUR 1.00 it is within half a cent per line.
    expect(await run([eur(100n), line(A.cash, -84n)], { entityId: UK })).toEqual({ codes: ["posted"], rounding: [0n, 1n] });
  });

  it("with two foreign currencies and no home line, posts only the amount nearest in value", async () => {
    // EUR 5.88 is USD 6.2322. GBP 4.91 is 6.2357: within half a penny. 4.90 is 6.2230: not.
    const posted: bigint[] = [];
    for (const gbp of [489n, 490n, 491n, 492n]) {
      const r = await run([eur(588n, A.eurBank), line(A.cash, -gbp, { currency: "GBP" })]);
      if (r.codes[0] === "posted") { posted.push(gbp); expect(r.rounding).toEqual([1n, 1n]); } else expect(r.codes).toEqual(UNBALANCED);
    }
    expect(posted).toEqual([491n]);
  });

  it("a currency whose lines net to zero gives no allowance to another", async () => {
    // EUR nets to zero at a stated rate that makes one euro cent worth 25 dollars.
    // The yen are out by one (0.66 of a cent, rounded to a cent): a real imbalance.
    const big = { currency: "EUR", rate: "2500" };
    const r = await run([
      line(A.software, 100n, big), line(A.cash, -100n, big),
      line(A.software, 60509n, { currency: "JPY" }), line(A.cash, -60508n, { currency: "JPY" }),
    ]);
    expect(r.codes).toEqual(UNBALANCED);
  });

  // Round 2 of the review: where home currency balances as converted, the rounding of other lines can
  // hide a real difference, which then reached the rounding line as reporting "rounding". Two shapes.
  it("refuses pounds a penny out beside euros that net to zero, where the euros' rounding hides the penny", async () => {
    // UK entity: GBP home, USD reporting. EUR 0.03 + 0.03 - 0.06 is worth nothing,
    // but converts line by line to 3 + 3 - 5 = +1p.
    const euros = [eur(3n), eur(3n), eur(-6n, A.eurBank)];
    expect((await run([...euros, line(A.supplies, 1000n), line(A.cash, -1001n)], { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
    // With the pounds even, the euros' penny is rounding.
    expect(await run([...euros, line(A.supplies, 1000n), line(A.cash, -1000n)], { entityId: UK })).toEqual({ codes: ["posted"], rounding: [-1n, 0n] });
  });

  it("refuses euros out of balance with no home amount, where their lines convert to zero", async () => {
    // EUR 0.04 + 0.04 - 0.03 - 0.03 is out by EUR 0.02 (1.67p), but converts line by line to 3 + 3 - 3 - 3 = 0p.
    const euros = [eur(4n), eur(4n), eur(-3n, A.eurBank), eur(-3n, A.eurBank)];
    // A zero pound line switches off the transaction check; the rounding line mustn't stand in for it.
    expect((await run([...euros, line(A.cash, 0n)], { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
    expect((await run(euros, { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING", "UNBALANCED_TRANSACTION"]);
    // Euros that balance, beside the same zero line, round as usual.
    const even = [eur(3333n), eur(3333n), eur(3334n), eur(-10000n, A.eurBank), line(A.cash, 0n)];
    expect(await run(even, { entityId: UK })).toEqual({ codes: ["posted"], rounding: [0n, -1n] });
  });

  it("never rounds away a difference in either shape (sweeps)", async () => {
    const r = rng(2968);
    let refused = 0;
    for (let n = 0; n < 400; n++) {
      // Euros that net to zero beside pounds a few pence out, or euros a few cents out
      // beside pounds that net to zero (or a zero pound line).
      const worthless = n % 2 === 0;
      const amounts = Array.from({ length: r.int(1, 4) }, () => BigInt(r.int(1, 9999)) * (r.chance(0.5) ? 1n : -1n));
      const cents = worthless ? 0n : BigInt(r.pick([1, -1, 2, -2, 3, -3]));
      const euros = [...amounts.map((a) => eur(a)), eur(cents - amounts.reduce((t, a) => t + a, 0n), A.eurBank)];
      const pence = worthless ? BigInt(r.pick([1, -1, 2, -2, 3, -3])) : 0n;
      const g = BigInt(r.int(1, 99999));
      const pounds = worthless || r.chance(0.5) ? [line(A.supplies, g), line(A.cash, pence - g)] : [line(A.cash, 0n)];
      const res = await run([...euros, ...pounds], { entityId: UK });
      // Refused, or posted with nothing to round: the lines happened to convert to zero in both currencies.
      expect(res.rounding, `EUR ${euros.map((l) => l.amount).join(" ")}; GBP ${pounds.map((l) => l.amount).join(" ")}`).toBeUndefined();
      if (res.codes[0] !== "posted") refused++;
    }
    expect(refused).toBeGreaterThan(390);
  });

  it("gives zero lines no reporting allowance either", async () => {
    // UK entity: EUR 40.00 is exactly GBP 33.40, but USD 42.40 against the pounds' 42.42:
    // two cents, more than half a cent for each of the two converted lines.
    const lines = [eur(4000n), line(A.cash, -3340n)];
    expect((await run(lines, { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
    expect((await run([...lines, eur(0n), eur(0n)], { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
    expect((await run([...lines, line(A.supplies, 0n), line(A.supplies, 0n)], { entityId: UK })).codes).toEqual(["UNBALANCED_REPORTING"]);
  });
});

describe("a journal out only by conversion rounding posts (LED-9)", () => {
  it("rounds several foreign lines against their whole value, in a USD entity", async () => {
    expect(await run([eur(3333n), eur(3333n), eur(3334n), line(A.cash, -10599n)])).toEqual({ codes: ["posted"], rounding: [-1n, -1n] });
  });

  it("rounds a single-currency foreign journal that balances in its own currency", async () => {
    const r = await run([eur(3333n), eur(3333n), eur(3334n), eur(-10000n, A.eurBank)], { entityId: UK, effectiveDate: "2026-12-15" });
    expect(r).toEqual({ codes: ["posted"], rounding: [1n, -1n] });
  });

  it("GBP home, USD reporting: EUR 1.00 paid with its own conversion, GBP 0.83, needs only a reporting cent", async () => {
    expect(await run([eur(100n), line(A.cash, -83n)], uk, triangulated())).toEqual({ codes: ["posted"], rounding: [0n, -1n] });
  });

  it("GBP home: several euro lines against the whole amount converted", async () => {
    // Reporting amounts happen to sum to zero line by line; home currency needs a penny.
    const r = await run([eur(176925n), eur(97149n), eur(212768n), line(A.cash, -405685n)], uk, triangulated());
    expect(r).toEqual({ codes: ["posted"], rounding: [-1n, 0n] });
  });

  it("GBP home: several euro lines against the sum of their own conversions", async () => {
    // Home currency balances line by line, so only reporting is rounded.
    const lines = [101n, 202n, 304n].map((a) => eur(a));
    const gbp = [101n, 202n, 304n].reduce((t, a) => t + convert(a, 2, "0.8333", 2), 0n);
    const r = await run([...lines, line(A.cash, -gbp)], uk, triangulated());
    expect(r.codes).toEqual(["posted"]);
    expect(r.rounding?.[0]).toBe(0n);
  });

  it("GBP home: a payment in the reporting currency at the system rate", async () => {
    // USD 2.00 paid from the GBP account, which moved GBP 1.57 (2.00 × 0.787401574803, to the penny).
    const r = await run([line(A.software, 200n, { currency: "USD" }), line(A.cash, -157n)], uk, triangulated());
    expect(r).toEqual({ codes: ["posted"], rounding: [0n, -1n] });
  });

  it("every two-line journal whose home side is the engine's own conversion posts, GBP home and USD home", async () => {
    for (const [entityId, rate, world] of [[UK, "0.8333", triangulated], [US, "1.0599", setup]] as const) {
      let posted = 0;
      for (let a = 1n; a <= 30000n; a += 131n) {
        const r = await run([eur(a), line(A.cash, -convert(a, 2, rate, 2))], { entityId, effectiveDate: "2026-12-20" }, world());
        if (r.codes[0] === "posted") posted++;
        // Home currency is exact, so the rounding line never carries a home amount here.
        if (r.rounding) expect(r.rounding[0]).toBe(0n);
      }
      expect(posted).toBe(230);
    }
  });

  it("every multi-line journal whose home side is the whole amount converted, or the sum of the line conversions, posts", async () => {
    const r = rng(68);
    for (let n = 0; n < 300; n++) {
      const [entityId, rate, world] = r.pick([[UK, "0.8333", triangulated], [US, "1.0599", setup]] as const);
      const amounts = Array.from({ length: r.int(2, 5) }, () => BigInt(r.int(1, 500000)));
      const whole = convert(amounts.reduce((a, b) => a + b, 0n), 2, rate, 2);
      const byLine = amounts.reduce((t, a) => t + convert(a, 2, rate, 2), 0n);
      for (const counter of [whole, byLine]) {
        const res = await run([...amounts.map((a) => eur(a)), line(A.cash, -counter)], { entityId, effectiveDate: "2026-12-20" }, world());
        expect(res.codes, `${entityId} EUR ${amounts.join(" + ")} against ${counter}`).toEqual(["posted"]);
        // One unit off either amount, away from the other, is never rounding in a USD entity.
        if (entityId === US) {
          const off = counter === whole ? (whole <= byLine ? whole - 1n : whole + 1n) : (byLine >= whole ? byLine + 1n : byLine - 1n);
          const bad = await run([...amounts.map((a) => eur(a)), line(A.cash, -off)], { entityId }, world());
          expect(bad.codes, `EUR ${amounts.join(" + ")} against ${off}`).toEqual(UNBALANCED);
        }
      }
    }
  });
});

function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]!, chance: (p: number) => next() < p };
}

describe("injected imbalances (the #68 review's probe)", () => {
  // Five currencies, each an entity's home currency, with 12-decimal cross rates as a feed would give.
  const CUR: Record<string, { scale: number; usd: bigint }> = {
    USD: { scale: 2, usd: 1_000000n }, GBP: { scale: 2, usd: 1_270000n }, EUR: { scale: 2, usd: 1_058300n }, JPY: { scale: 0, usd: 6600n }, BHD: { scale: 3, usd: 2_652500n },
  };
  const CODES = Object.keys(CUR);
  const rate = (from: string, to: string) => {
    const str = roundDiv(CUR[from]!.usd * 10n ** 12n, CUR[to]!.usd).toString().padStart(13, "0");
    return normalizeDecimal(`${str.slice(0, -12)}.${str.slice(-12)}`);
  };
  function world(reportingCurrency: string) {
    const w = setup();
    const store = new (w.store.constructor as new (o: object) => typeof w.store)({ id: "org", name: "Org", reportingCurrency });
    store.addCurrency({ code: "BHD", minorScale: 3 });
    for (const c of ["USD", "GBP", "EUR", "JPY"]) store.addCurrency({ code: c, minorScale: CUR[c]!.scale });
    store.addLayer({ id: "base", code: "BASE", kind: "base" }).addBook({ id: "b", code: "GAAP", layerIds: ["base"] })
      .addPrincipal({ id: MICHAEL, kind: "person", name: "M", roles: ["admin"] })
      .addPeriods(w.store.periods("cal")).addTaxCode("OUT_OF_SCOPE");
    for (const c of CODES) {
      store.addEntity({ id: `e-${c}`, code: c, name: c, kind: "legal", functionalCurrency: c, calendarId: "cal", roundingAccountId: A.rounding });
      store.setPeriodStatus(`e-${c}`, "cal:2026:12", "open");
      for (const d of CODES) if (c !== d) store.addRate({ from: c, to: d, date: "2026-11-01", type: "daily", rate: rate(c, d), source: "t" });
    }
    for (const id of [A.cash, A.supplies, A.software, A.rounding]) store.addAccount(w.store.account(id)!);
    return { store, engine: new (w.engine.constructor as new (s: object) => typeof w.engine)(store) };
  }

  it("an imbalance worth at least one home minor unit never reaches the rounding line", async () => {
    const r = rng(6817);
    const stats = { injected: 0, posted: 0 };
    for (let n = 0; n < 700; n++) {
      const rep = r.pick(["USD", "USD", "JPY", "BHD"]);
      const home = r.pick(CODES);
      const curs = [...CODES].sort(() => (r.chance(0.5) ? 1 : -1)).slice(0, r.int(1, 4));
      const lines: DraftLine[] = [];
      for (const c of curs) {
        // Sometimes a stated rate, the same on every line of the currency.
        const stated = c !== home && r.chance(0.3) ? `${r.int(0, 400)}.${String(r.int(1, 999999)).padStart(6, "0")}` : undefined;
        let total = 0n;
        for (let i = r.int(1, 4); i > 0; i--) { const v = BigInt(r.int(-99999, 99999)); total += v; lines.push(line(r.pick([A.supplies, A.software]), v, { currency: c, rate: stated })); }
        lines.push(line(A.cash, -total, { currency: c, rate: stated }));
      }
      // Every currency balances. Now one line moves by d of its own minor units.
      const at = r.int(0, lines.length - 1);
      const d = BigInt(r.pick([1, -1, 2, -2, 3, -3, 7, -7, 50, -50]));
      const victim = lines[at]!;
      const c = victim.currency!;
      const toHome = c === home ? "1" : (victim.rate ?? rate(c, home));
      if (convert(d < 0n ? -d : d, CUR[c]!.scale, toHome, CUR[home]!.scale + 6) < 1_000000n) continue; // worth less than one home minor unit
      lines[at] = { ...victim, amount: victim.amount + d };
      for (let i = r.int(0, 12); i > 0; i--) lines.push(line(A.software, 0n, { currency: r.pick(CODES) }));
      stats.injected++;
      const w = world(rep);
      const res = await w.engine.submit(post("k", [journal(lines, { entityId: `e-${home}` })]));
      if (res.status !== "posted") continue;
      stats.posted++;
      // It posted, so the lines' own conversions happened to cancel the imbalance in both currencies
      // (invariant 1, as before this change). Nothing was left for the rounding line.
      const posted = w.store.journal(res.journalIds[0]!)!;
      expect(posted.lines.filter((l) => l.engineLine !== undefined)).toEqual([]);
    }
    expect(stats.injected).toBeGreaterThan(500);
    // Nearly all are refused outright.
    expect(stats.posted * 20).toBeLessThan(stats.injected);
  });
});
