// Hourly rates per client (change request B1). Each customer can have its own
// rate; one without uses the company default, $120 an hour until a partner or
// owner sets another in Settings. Both live in desk_client_rate, a dated,
// append-only history (migration 0069): a rate starts on the day it is set and
// never changes afterwards, as mileage rates don't (decision 32).
//
// Nothing stores a value. Time is valued when it is read, at the rate in force
// when the entry was logged: the customer's own rate if one had been set by
// then, else the default then, else $120. That is the rule the cost rate
// already follows (an entry keeps the cost rate of when it was logged), and
// what the Customer card promises: "Applies to time logged from today. Hours
// already logged keep the rate they had." So a new rate applies to time logged
// from the moment it is set, whatever day the time is for, and an entry logged
// earlier keeps its rate even when it is edited later. effective_from records
// the company day the rate was set, for "Set by Michael, Nov 12".
//
// Rates are the team's: a client session's transaction never has the staff
// scope, so the database shows it no rate at all.

import type { SqlClient } from "@flexy/db";
import { DeskAuthError } from "./auth";
import { localDay } from "./clock";
import { can, type Actor } from "./permissions";

/** The default before anyone sets one: $120 an hour. */
export const CLIENT_RATE_DEFAULT_CENTS = 12000;
/** $1,000 an hour: a guard against typing cents as dollars. */
export const MAX_CLIENT_RATE_CENTS = 100_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };

/**
 * The hourly rate in cents in force for a customer at a moment, as SQL. `party`
 * and `at` are SQL expressions (a column, or a parameter) for the customer and
 * a timestamptz. Null party (internal time) gives null: internal time has no
 * client value.
 */
export function rateSql(party: string, at: string): string {
  return `case when ${party} is null then null else coalesce(
    (select r.rate_minor_per_hour from desk_client_rate r where r.party_id = ${party} and r.created_at <= ${at} order by r.created_at desc, r.seq desc limit 1),
    (select r.rate_minor_per_hour from desk_client_rate r where r.party_id is null and r.created_at <= ${at} order by r.created_at desc, r.seq desc limit 1),
    ${CLIENT_RATE_DEFAULT_CENTS}) end`;
}

/** Whether the customer had a rate of its own at that moment, as SQL. */
export function ownRateSql(party: string, at: string): string {
  return `exists (select 1 from desk_client_rate r where r.party_id = ${party} and r.created_at <= ${at})`;
}

/** Minutes at a rate per hour, in cents, rounded to the nearest cent (the same rounding as cost). */
export function valueOf(minutes: number, perHour: number): number {
  return Math.floor((minutes * perHour + 30) / 60);
}

export interface RateInForce {
  cents: number;
  currency: string;
  /** True when the customer has no rate of its own and uses the company default. */
  isDefault: boolean;
  /** The company day the rate was set; null for the built-in $120 nobody set. */
  from: string | null;
  setByName: string | null;
  setAt: string | null;
}

export interface RateChange { cents: number; from: string; setByName: string | null; setAt: string }

/** Rates read and changed inside a staff-scoped transaction the caller opened. */
export const clientRates = {
  /** The rate in force at a moment: the customer's own, else the default (party null reads the default). */
  async inForce(c: SqlClient, partyId: string | null, at: Date): Promise<RateInForce> {
    const pick = async (party: string | null) => (await c.query(
      `select r.rate_minor_per_hour, r.currency, r.effective_from::text as "from", r.created_at, u.name as by_name
         from desk_client_rate r left join desk_user u on u.id = r.set_by and u.org_id = r.org_id
        where r.party_id is not distinct from $1::uuid and r.created_at <= $2
        order by r.created_at desc, r.seq desc limit 1`, [party, at])).rows[0];
    const own = partyId ? await pick(partyId) : undefined;
    const row = own ?? await pick(null);
    if (!row) return { cents: CLIENT_RATE_DEFAULT_CENTS, currency: "USD", isDefault: true, from: null, setByName: null, setAt: null };
    return {
      cents: Number(row.rate_minor_per_hour), currency: String(row.currency).trim(), isDefault: !own, from: String(row.from),
      setByName: (row.by_name as string | null) ?? null, setAt: new Date(row.created_at as string).toISOString(),
    };
  },

  /** Every rate a customer has had (or the default's, for null), newest first. */
  async history(c: SqlClient, partyId: string | null): Promise<RateChange[]> {
    const { rows } = await c.query(
      `select r.rate_minor_per_hour, r.effective_from::text as "from", r.created_at, u.name as by_name
         from desk_client_rate r left join desk_user u on u.id = r.set_by and u.org_id = r.org_id
        where r.party_id is not distinct from $1::uuid order by r.created_at desc, r.seq desc limit 50`, [partyId]);
    return rows.map((r) => ({ cents: Number(r.rate_minor_per_hour), from: String(r.from), setByName: (r.by_name as string | null) ?? null, setAt: new Date(r.created_at as string).toISOString() }));
  },

  /**
   * Sets a rate from now (dated today in the company's time zone), as the person. Partners
   * and owners only (decision 11). The request id is the row's id, so a retry
   * adds nothing. Party null sets the company default.
   */
  async set(c: SqlClient, orgId: string, by: Actor & { id: string }, input: { partyId: string | null; cents: unknown; requestId: unknown; currency: string; now: Date }): Promise<void> {
    // A customer's rate is a change to the customer; the default is a setting. Both are partners' and owners'.
    if (by.kind !== "staff" || !can(by, input.partyId ? "customers:edit" : "time:approve")) fail("ROLE_NOT_ALLOWED", "Only partners and owners change hourly rates.");
    if (typeof input.requestId !== "string" || !UUID.test(input.requestId)) fail("BAD_INPUT", "That request id isn't valid.");
    const cents = input.cents;
    if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 1 || cents > MAX_CLIENT_RATE_CENTS) fail("BAD_INPUT", "The rate must be whole cents above $0 and at most $1,000 an hour.");
    // Insert first and let the key decide (QA round 4, M-3): two saves with the same request id at once no
    // longer both pass a look-up and then collide on the key (a 500). The second waits for the first, adds
    // nothing, and is then answered from the row the first one saved.
    const added = await c.query(
      `insert into desk_client_rate (id, org_id, party_id, rate_minor_per_hour, currency, effective_from, set_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing returning id`,
      [input.requestId, orgId, input.partyId, cents, input.currency, localDay(input.now), by.id, input.now]);
    if (added.rows.length) return;
    const prior = (await c.query("select party_id, rate_minor_per_hour from desk_client_rate where id = $1", [input.requestId])).rows[0];
    // A retry of the same change is a no-op. The same id for another change, or one this organization can't
    // see (QA round 4, L-2: another organization's), is refused as taken, without saying which.
    if (!prior || (prior.party_id ?? null) !== input.partyId || Number(prior.rate_minor_per_hour) !== cents) fail("ID_TAKEN", "That request id was already used for another change. Start again.");
  },
};
