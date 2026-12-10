// Settings: what the company sets once for everyone (decision 29 in the status
// doc). Partners and owners change them; the whole team reads them.
//
//   Cost rate   the loaded cost of an hour of time, in cents. It is captured on
//               each time entry when logged, so a change applies to time logged
//               from then on and never rewrites earlier entries.
//   Holidays    days nobody works. Schedule skips them like a weekend and
//               Workload takes them out of everyone's hours.
//   Time zone   shown only: it is the site's DESK_TIME_ZONE setting.

import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import { deskTimeZone, localDay } from "./clock";
import { can } from "./permissions";

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** $1,000 an hour: far above any loaded cost, and a guard against typing cents as dollars. */
export const MAX_RATE_CENTS = 100_000;
export const DEFAULT_RATE_CENTS = 9000;

export interface Holiday { day: string; name: string; byName: string | null }
export interface Settings { timeZone: string; today: string; costRateCents: number; currency: string; holidays: Holiday[]; canChange: boolean }

function dayIn(v: unknown): string {
  if (typeof v !== "string" || !DAY.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) fail("BAD_INPUT", "The day must be a date like 2026-12-25.");
  return v as string;
}

export class DeskSettings {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see the settings."); }
  private change(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "time:approve")) fail("ROLE_NOT_ALLOWED", "Only partners and owners change the settings."); }

  private async read(c: SqlClient, by: DeskUser): Promise<Settings> {
    const rate = (await c.query("select loaded_cost_minor_per_hour, currency from desk_time_setting")).rows[0];
    const holidays = (await c.query(
      `select h.day::text as day, h.name, u.name as by_name from desk_holiday h
         left join desk_user u on u.id = h.created_by and u.org_id = h.org_id order by h.day`)).rows;
    return {
      timeZone: deskTimeZone(), today: localDay(this.now()),
      costRateCents: rate ? Number(rate.loaded_cost_minor_per_hour) : DEFAULT_RATE_CENTS, currency: rate ? String(rate.currency).trim() : "USD",
      holidays: holidays.map((h) => ({ day: String(h.day), name: String(h.name), byName: (h.by_name as string | null) ?? null })),
      canChange: by.kind === "staff" && can(by, "time:approve"),
    };
  }

  async get(by: DeskUser): Promise<Settings> {
    this.view(by);
    return this.tx((c) => this.read(c, by), true);
  }

  /** Sets the loaded cost of an hour, in cents. Time already logged keeps the cost it was logged at. */
  async setCostRate(by: DeskUser, cents: unknown): Promise<Settings> {
    this.change(by);
    if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 0 || cents > MAX_RATE_CENTS) fail("BAD_INPUT", "The rate must be whole cents from $0 to $1,000 an hour.");
    return this.tx(async (c) => {
      await c.query(
        `insert into desk_time_setting (org_id, loaded_cost_minor_per_hour, currency, updated_at) values ($1, $2, 'USD', $3)
         on conflict (org_id) do update set loaded_cost_minor_per_hour = excluded.loaded_cost_minor_per_hour, updated_at = excluded.updated_at`,
        [this.orgId, cents, this.now()]);
      return this.read(c, by);
    });
  }

  /** Adds a holiday. Adding the same day again with the same name changes nothing; another name is refused. */
  async addHoliday(by: DeskUser, input: { day?: unknown; name?: unknown }): Promise<Settings> {
    this.change(by);
    const day = dayIn(input.day);
    if (typeof input.name !== "string" || !input.name.trim()) fail("BAD_INPUT", "Name the holiday.");
    const name = (input.name as string).trim();
    if (name.length > 100) fail("BAD_INPUT", "A holiday's name can be at most 100 characters.");
    return this.tx(async (c) => {
      const r = await c.query("insert into desk_holiday (org_id, day, name, created_by, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing returning day",
        [this.orgId, day, name, by.id, this.now()]);
      if (!r.rows.length) {
        const have = (await c.query("select name from desk_holiday where day = $1", [day])).rows[0];
        if (have && String(have.name) !== name) fail("BAD_INPUT", `${day} is already a holiday (${String(have.name)}).`);
      }
      return this.read(c, by);
    });
  }

  /** Removes a holiday. Removing one that isn't there changes nothing. */
  async removeHoliday(by: DeskUser, day: unknown): Promise<Settings> {
    this.change(by);
    const d = dayIn(day);
    return this.tx(async (c) => {
      await c.query("delete from desk_holiday where day = $1", [d]);
      return this.read(c, by);
    });
  }
}
