// Product ideas. Team only. Anyone who may edit the plan (`plan:edit`) submits
// and edits an idea and links the client tickets that ask for it; partners and
// owners (`ideas:decide`) approve, park or decline, never their own idea.
// Approving adds a story to the backlog in the same transaction, estimated at
// 40 hours a week of work. Approved and declined are final; a parked idea can be
// decided again. Score = reach x impact x how sure, divided by weeks of work.

import { deskTimeZone } from "./clock";
import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";
import { can } from "./permissions";
import { changers, recordChange } from "./changes";

export type IdeaStatus = "needs_decision" | "approved" | "parked" | "declined";
export const IDEA_STATUSES: readonly IdeaStatus[] = ["needs_decision", "approved", "parked", "declined"];

export interface IdeaInput { title: string; problem: string; build?: string | null; doneWhen?: string | null; reach: number; impact: number; sure: number; weeks: number }
export interface IdeaDemand { tickets: number; clients: number }
export interface IdeaTicket { number: number; subject: string; company: string }
export interface Idea extends IdeaInput {
  id: string; status: IdeaStatus; score: number; submittedBy: string; submittedByName: string; createdAt: string;
  decidedByName: string | null; decidedAt: string | null; decisionNote: string | null;
  workItemNumber: number | null; demand: IdeaDemand; version: number; tickets: IdeaTicket[];
}

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !UUID.test(v)) fail("BAD_INPUT", `That ${what} id isn't valid.`);
  return v as string;
};

export const ideaScore = (reach: number, impact: number, sure: number, weeks: number): number => Math.round(((reach * impact * sure) / weeks) * 10) / 10;

function text(v: unknown, what: string, max: number, required: boolean): string | null {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) { if (required) fail("BAD_INPUT", `Write the ${what}.`); return null; }
  if (typeof v !== "string") return fail("BAD_INPUT", `The ${what} must be text.`);
  const t = v.trim();
  if (t.length > max) fail("BAD_INPUT", `The ${what} can be at most ${max} characters.`);
  return t;
}
function rating(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 5) fail("BAD_INPUT", `${what} must be a whole number from 1 to 5.`);
  return v as number;
}
function weeksOf(v: unknown): number {
  if (typeof v !== "number" || !(v > 0) || v > 25 || Math.round(v * 10) !== v * 10) fail("BAD_INPUT", "Weeks must be more than 0 and at most 25, in steps of 0.1.");
  return v as number;
}
function parse(i: Partial<Record<keyof IdeaInput, unknown>>): IdeaInput {
  return {
    title: text(i.title, "title", 200, true)!, problem: text(i.problem, "problem", 4000, true)!,
    build: text(i.build, "build", 4000, false), doneWhen: text(i.doneWhen, "done-when", 2000, false),
    reach: rating(i.reach, "Reach"), impact: rating(i.impact, "Impact"), sure: rating(i.sure, "Sure"), weeks: weeksOf(i.weeks),
  };
}

const SQL = `
  select d.*, s.name as submitted_by_name, b.name as decided_by_name, w.number as work_number,
         (select count(*) from desk_idea_ticket x where x.idea_id = d.id) as tickets,
         (select count(distinct t.party_id) from desk_idea_ticket x join desk_ticket t on t.id = x.ticket_id and t.org_id = x.org_id where x.idea_id = d.id) as clients
    from desk_idea d join desk_user s on s.id = d.submitted_by and s.org_id = d.org_id
    left join desk_user b on b.id = d.decided_by and b.org_id = d.org_id
    left join desk_work_item w on w.id = d.work_item_id and w.org_id = d.org_id`;
const idea = (r: Row, tickets: IdeaTicket[] = []): Idea => {
  const reach = r.reach as number, impact = r.impact as number, sure = r.sure as number, weeks = Number(r.weeks);
  return {
    id: r.id as string, title: r.title as string, problem: r.problem as string, build: (r.build as string | null) ?? null, doneWhen: (r.done_when as string | null) ?? null,
    reach, impact, sure, weeks, score: ideaScore(reach, impact, sure, weeks), status: r.status as IdeaStatus,
    submittedBy: String(r.submitted_by), submittedByName: r.submitted_by_name as string, createdAt: iso(r.created_at),
    decidedByName: (r.decided_by_name as string | null) ?? null, decidedAt: r.decided_at ? iso(r.decided_at) : null, decisionNote: (r.decision_note as string | null) ?? null,
    workItemNumber: (r.work_number as number | null) ?? null, demand: { tickets: Number(r.tickets), clients: Number(r.clients) }, version: r.version as number, tickets,
  };
};

export class DeskIdeas {
  constructor(private readonly pool: SqlPool, private readonly orgId: string, private readonly now: () => Date = () => new Date()) {}

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  private view(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:view")) fail("ROLE_NOT_ALLOWED", "You can't see ideas."); }
  private edit(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "plan:edit")) fail("ROLE_NOT_ALLOWED", "You can't change ideas."); }

  async list(by: DeskUser, opts: { status?: unknown } = {}): Promise<Idea[]> {
    this.view(by);
    if (opts.status !== undefined && !IDEA_STATUSES.includes(opts.status as IdeaStatus)) fail("BAD_INPUT", "That isn't an idea status.");
    return this.tx(async (c) => (await c.query(`${SQL} ${opts.status ? "where d.status = $1" : "where $1::text is null"} order by d.created_at desc`, [opts.status ?? null])).rows.map((r) => idea(r)), true).then((l) => l.sort((a, b) => b.score - a.score));
  }

  async get(by: DeskUser, ideaId: string): Promise<Idea> {
    this.view(by);
    const iid = id(ideaId, "idea");
    return this.tx((c) => this.load(c, iid), true);
  }

  private async load(c: SqlClient, iid: string): Promise<Idea> {
    const r = (await c.query(`${SQL} where d.id = $1`, [iid])).rows[0];
    if (!r) fail("NOT_FOUND", "No such idea.");
    const t = await c.query(
      `select tk.number, tk.subject, p.name as company from desk_idea_ticket x
         join desk_ticket tk on tk.id = x.ticket_id and tk.org_id = x.org_id join party p on p.id = tk.party_id and p.org_id = tk.org_id
        where x.idea_id = $1 order by tk.number`, [iid]);
    return idea(r!, t.rows.map((x) => ({ number: x.number as number, subject: x.subject as string, company: x.company as string })));
  }

  /** Submit an idea. A retry with the same id returns the same idea. */
  async create(by: DeskUser, input: Partial<Record<keyof IdeaInput, unknown>> & { id: unknown; ticketNumbers?: unknown }): Promise<Idea> {
    this.edit(by);
    const iid = id(input.id, "idea");
    const v = parse(input);
    const nums = this.numbers(input.ticketNumbers);
    return this.tx(async (c) => {
      const again = (await c.query("select submitted_by from desk_idea where id = $1", [iid])).rows[0];
      if (again) {
        if (again.submitted_by !== by.id) fail("ID_TAKEN", "That idea id is already used.");
        return this.load(c, iid);
      }
      const now = this.now();
      await c.query(
        `insert into desk_idea (id, org_id, title, problem, build, done_when, reach, impact, sure, weeks, submitted_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [iid, this.orgId, v.title, v.problem, v.build ?? null, v.doneWhen ?? null, v.reach, v.impact, v.sure, v.weeks, by.id, now]);
      await this.link(c, iid, by, nums);
      return this.load(c, iid);
    });
  }

  /** Change the words and scores of an idea nobody has approved or declined. */
  async update(by: DeskUser, ideaId: string, input: Partial<Record<keyof IdeaInput, unknown>> & { expectedVersion?: unknown }): Promise<Idea> {
    this.edit(by);
    const iid = id(ideaId, "idea");
    const v = parse(input);
    if (input.expectedVersion !== undefined && (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion))) fail("BAD_INPUT", "The version must be a whole number.");
    return this.tx(async (c) => {
      const cur = (await c.query("select status, version from desk_idea where id = $1 for update", [iid])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such idea.");
      if (cur!.status === "approved" || cur!.status === "declined") fail("IDEA_DECIDED", "That idea has been decided and can't change.");
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur!.version) fail("VERSION_STALE", "Someone else changed this idea. Reload and try again.");
      await recordChange(c, this.orgId, "idea", iid, by.id, "edited");
      await c.query(
        `update desk_idea set title = $2, problem = $3, build = $4, done_when = $5, reach = $6, impact = $7, sure = $8, weeks = $9, updated_at = $10, version = version + 1 where id = $1`,
        [iid, v.title, v.problem, v.build ?? null, v.doneWhen ?? null, v.reach, v.impact, v.sure, v.weeks, this.now()]);
      return this.load(c, iid);
    });
  }

  private numbers(v: unknown): number[] {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > 50 || v.some((n) => typeof n !== "number" || !Number.isInteger(n) || n < 1)) fail("BAD_INPUT", "Ticket numbers must be whole numbers.");
    return [...new Set(v as number[])];
  }
  private async link(c: SqlClient, iid: string, by: DeskUser, nums: number[]): Promise<void> {
    for (const n of nums) {
      const t = (await c.query("select id from desk_ticket where number = $1", [n])).rows[0];
      if (!t) fail("NOT_FOUND", `No ticket HELP-${n}.`);
      await c.query("insert into desk_idea_ticket (idea_id, ticket_id, org_id, added_by, added_at) values ($1, $2, $3, $4, $5) on conflict do nothing", [iid, t!.id, this.orgId, by.id, this.now()]);
    }
  }

  /** Add or remove the client tickets that ask for the idea. */
  async setTickets(by: DeskUser, ideaId: string, input: { add?: unknown; remove?: unknown }): Promise<Idea> {
    this.edit(by);
    const iid = id(ideaId, "idea");
    const add = this.numbers(input.add), remove = this.numbers(input.remove);
    return this.tx(async (c) => {
      const cur = (await c.query("select status from desk_idea where id = $1 for update", [iid])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such idea.");
      if (cur!.status === "approved" || cur!.status === "declined") fail("IDEA_DECIDED", "That idea has been decided and can't change.");
      await this.link(c, iid, by, add);
      for (const n of remove) {
        await c.query("delete from desk_idea_ticket x using desk_ticket t where x.idea_id = $1 and t.id = x.ticket_id and t.org_id = x.org_id and t.number = $2", [iid, n]);
      }
      return this.load(c, iid);
    });
  }

  /**
   * Approve, park or decline. Partners and owners only, and not their own idea.
   * Approving adds a backlog story estimated at 40 hours a week. A retried
   * decision with the same outcome changes nothing.
   */
  async decide(by: DeskUser, ideaId: string, input: { decision: unknown; note?: unknown }): Promise<Idea> {
    if (by.kind !== "staff" || !can(by, "ideas:decide")) fail("ROLE_NOT_ALLOWED", "Only partners and owners decide on ideas.");
    const iid = id(ideaId, "idea");
    const outcome = ({ approve: "approved", park: "parked", decline: "declined" } as Record<string, IdeaStatus>)[String(input.decision)];
    if (!outcome) fail("BAD_INPUT", "Choose approve, park or decline.");
    const note = text(input.note, "note", 2000, outcome === "declined");
    return this.tx(async (c) => {
      const cur = (await c.query("select * from desk_idea where id = $1 for update", [iid])).rows[0];
      if (!cur) fail("NOT_FOUND", "No such idea.");
      if (cur!.status === outcome) return this.load(c, iid);
      if (cur!.status === "approved" || cur!.status === "declined") fail("IDEA_DECIDED", "That idea has been decided and can't change.");
      if (cur!.submitted_by === by.id) fail("SELF_CHANGE", "You can't decide on your own idea. Ask a partner or owner.");
      // Nor on one you changed (QA round 2): rewriting someone's idea and its scores, then approving it, is deciding your own.
      if ((await changers(c, "idea", [iid])).get(iid)?.has(by.id)) fail("SELF_CHANGE", "You changed this idea, so another partner or owner decides it.");
      const now = this.now();
      let workId: string | null = null;
      if (outcome === "approved") {
        const n = await c.query(
          `insert into desk_work_counter (org_id, last_number) values ($1, 1)
             on conflict (org_id) do update set last_number = desk_work_counter.last_number + 1 returning last_number`, [this.orgId]);
        workId = crypto.randomUUID();
        await c.query(
          `insert into desk_work_item (id, org_id, number, kind, title, description, priority, estimate_hours, created_by, created_at, updated_at)
           values ($1, $2, $3, 'story', $4, $5, 'medium', $6, $7, $8, $8)`,
          [workId, this.orgId, n.rows[0]!.last_number, cur!.title, cur!.build ?? cur!.problem, Math.max(1, Math.round(Number(cur!.weeks) * 40)), by.id, now]);
      }
      await c.query(
        "update desk_idea set status = $2, decided_by = $3, decided_at = $4, decision_note = $5, work_item_id = $6, updated_at = $4, version = version + 1 where id = $1",
        [iid, outcome, by.id, now, note, workId]);
      return this.load(c, iid);
    });
  }
}
