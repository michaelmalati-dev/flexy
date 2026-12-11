// Overview: the team's home page, "here is where things stand" (decision 26 in
// the status doc). Everything comes from the other Desk services and is worked
// out on read; nothing is stored, and nothing here is a guess.
//
//   Tiles        cash in the books, open tickets with first replies on time
//                over 30 days, the active sprint's points against an even pace,
//                and the latest project forecast against its target.
//   Slipping     projects whose forecast finish is past their target.
//   Over         people over capacity in the next four weeks, with the work
//                behind it.
//   Today        what the person signed in can do now, in order: anything past
//                its target first, then what falls due soonest, then money
//                waiting on them, then decisions, then their own work.
//
// Each part is shown only to a login whose role may see it, so the page never
// offers something the next screen would refuse.

import { localDay } from "./clock";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import type { DeskBills } from "./bills";
import type { DeskCollections } from "./collections";
import type { DeskExpenses } from "./expenses";
import type { DeskIdeas } from "./ideas";
import { can } from "./permissions";
import type { DeskReports } from "./reports";
import type { DeskRoadmap } from "./roadmap";
import type { DeskStatements } from "./statements";
import type { DeskTickets, StaffTicket } from "./tickets";
import type { DeskWork } from "./work";
import type { DeskWorkload } from "./workload";

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };
const HOUR = 3_600_000;
const DAY = 86_400_000;

export type TodayKind = "ticket" | "bills" | "expenses" | "collections" | "idea" | "work";
export interface TodayItem {
  kind: TodayKind;
  title: string;
  detail: string;
  /** The Desk screen that does it. */
  page: string;
  /** Past its target. */
  late: boolean;
}
export interface Overview {
  today: string;
  name: string;
  /** Each card carries the series its sparkline draws (B4 slice 6), oldest first. */
  cash: { cents: number; changeCents: number; weekly: number[] } | null;
  /** `perDay`: tickets opened on each of the last 7 days, today last. */
  tickets: { open: number; firstRepliesOnTimePct: number | null; perDay: number[] } | null;
  /** `doneByDay`: points done by the end of each day of the sprint so far. */
  sprint: { name: string; donePoints: number; points: number; endsOn: string; aheadBy: number; doneByDay: number[] } | null;
  /** `weeklyHours`: hours logged on the project's work in each of the last six weeks. */
  forecast: { projectName: string; forecastOn: string; targetOn: string | null; daysLate: number | null; weeklyHours: number[] } | null;
  slipping: { name: string; forecastOn: string; targetOn: string; daysLate: number; because: string }[];
  overloaded: { name: string; weekStart: string; assignedHours: number; capacityHours: number; items: { number: number; title: string; hours: number }[] }[];
  todayList: TodayItem[];
}

export interface OverviewServices {
  work: DeskWork; tickets: DeskTickets; roadmap: DeskRoadmap; workload: DeskWorkload; ideas: DeskIdeas;
  reports: DeskReports; bills?: DeskBills; expenses?: DeskExpenses; collections?: DeskCollections; statements?: DeskStatements;
}

const dateText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function inWords(ms: number): string {
  const h = Math.round(Math.abs(ms) / HOUR);
  if (h < 1) return `${Math.max(1, Math.round(Math.abs(ms) / 60_000))} minutes`;
  if (h < 48) return `${h} ${h === 1 ? "hour" : "hours"}`;
  return `${Math.round(h / 24)} days`;
}

/** How many points ahead of an even pace a sprint is (negative when behind), counting today as done. */
export function sprintPace(points: number, donePoints: number, startsOn: string, endsOn: string, today: string): number {
  const span = Math.max(1, (Date.parse(endsOn) - Date.parse(startsOn)) / DAY + 1);
  const elapsed = Math.min(span, Math.max(0, (Date.parse(today) - Date.parse(startsOn)) / DAY + 1));
  return Math.round(donePoints - (points * elapsed) / span) || 0;
}

export class DeskOverview {
  constructor(private readonly s: OverviewServices, private readonly now: () => Date = () => new Date()) {}

  async get(by: DeskUser): Promise<Overview> {
    if (by.kind !== "staff" || !can(by, "work:view")) fail("ROLE_NOT_ALLOWED", "You can't see the overview.");
    const nowMs = this.now().getTime();
    const today = localDay(nowMs);
    const { s } = this;
    const books = can(by, "books:view") && s.statements && s.bills && s.expenses && s.collections;
    const [sprints, tickets, allTickets, roadmap, workload, report, books_] = await Promise.all([
      s.work.sprints(by),
      can(by, "tickets:view_all") ? s.tickets.list(by, { view: "open" }) as Promise<StaffTicket[]> : Promise.resolve(null),
      can(by, "tickets:view_all") ? s.tickets.list(by, { view: "all" }) as Promise<StaffTicket[]> : Promise.resolve(null),
      can(by, "plan:view") ? s.roadmap.get(by) : Promise.resolve(null),
      can(by, "plan:view") ? s.workload.get(by) : Promise.resolve(null),
      can(by, "tickets:view_all") ? s.reports.get(by, { days: 30 }) : Promise.resolve(null),
      books ? s.statements!.overview(by) : Promise.resolve(null),
    ]);

    // Tiles.
    const active = sprints.find((x) => x.status === "active") ?? null;
    const sprint = active ? {
      name: active.name, donePoints: active.donePoints, points: active.points, endsOn: active.endsOn,
      aheadBy: sprintPace(active.points, active.donePoints, active.startsOn, active.endsOn, today),
      doneByDay: (report?.delivery.burndown?.days ?? []).map((d) => report!.delivery.burndown!.totalPoints - d.left),
    } : null;
    const perDay = Array.from({ length: 7 }, (_, i) => {
      const d = localDay(Date.parse(`${today}T12:00:00Z`) - (6 - i) * DAY);
      return (allTickets ?? []).filter((t) => localDay(Date.parse(t.createdAt)) === d).length;
    });
    const targets = report?.support.targets ?? [];
    const counted = targets.reduce((t, x) => t + x.replyCounted, 0), met = targets.reduce((t, x) => t + x.replyMet, 0);
    const latest = roadmap?.projects.filter((p) => p.forecastOn).sort((a, b) => (b.forecastOn! > a.forecastOn! ? 1 : -1))[0] ?? null;

    const slipping = (roadmap?.projects ?? []).filter((p) => p.daysLate !== null && p.daysLate > 0 && p.forecastOn && p.targetOn)
      .sort((a, b) => b.daysLate! - a.daysLate!)
      .map((p) => ({ name: p.name, forecastOn: p.forecastOn!, targetOn: p.targetOn!, daysLate: p.daysLate!, because: p.because }));
    const overloaded = (workload?.people ?? []).flatMap((p) => {
      const cell = p.cells.find((c) => c.band === "over");
      return cell ? [{ name: p.name, weekStart: cell.weekStart, assignedHours: cell.assignedHours, capacityHours: cell.capacityHours, items: cell.items.slice(0, 3).map(({ number, title, hours }) => ({ number, title, hours })) }] : [];
    });

    // Today, for this person.
    const list: (TodayItem & { order: number; at: number })[] = [];
    for (const t of tickets ?? []) {
      if (t.assigneeId !== null && t.assigneeId !== by.id) continue;
      const whose = t.assigneeId === by.id ? "" : " (nobody has it yet)";
      if (t.firstResponseAt === null && can(by, "tickets:reply")) {
        const due = Date.parse(t.replyDueAt), left = due - nowMs;
        if (left < DAY) list.push({
          kind: "ticket", title: `Reply to HELP-${t.number}, ${t.subject}`, page: "tickets", late: left < 0, order: left < 0 ? 0 : 1, at: due,
          detail: `${t.companyName}, ${t.priority} priority${whose}. ${left < 0 ? `Its reply target passed ${inWords(left)} ago.` : `Its reply target passes in ${inWords(left)}.`}`,
        });
      } else if (t.assigneeId === by.id) {
        const due = Date.parse(t.fixDueAt), left = due - nowMs;
        if (left < DAY) list.push({
          kind: "ticket", title: `Fix HELP-${t.number}, ${t.subject}`, page: "tickets", late: left < 0, order: left < 0 ? 0 : 1, at: due,
          detail: `${t.companyName}. ${left < 0 ? `Its fix target passed ${inWords(left)} ago.` : `Its fix target passes in ${inWords(left)}.`}`,
        });
      }
    }
    if (books && can(by, "books:draft")) {
      const [b, e, c] = await Promise.all([s.bills!.list(by), s.expenses!.list(by), s.collections!.get(by)]);
      const mine = b.bills.filter((x) => x.status === "needs_approval" && x.cannotApprove === null);
      if (mine.length) {
        const total = mine.reduce((t, x) => t + x.totalCents, 0);
        const due = mine.map((x) => x.dueOn ?? x.billDate).sort()[0]!;
        const dupes = mine.filter((x) => x.duplicates.length).length;
        list.push({
          kind: "bills", title: `Approve ${mine.length === 1 ? "a bill" : `${mine.length} bills`}`, page: "approve-bills", late: due < today, order: 2, at: Date.parse(due),
          detail: `${money(total)}, the first due ${dateText(due)}.${dupes ? ` ${dupes === 1 ? "One may be a duplicate" : `${dupes} may be duplicates`}; check before approving.` : ""}`,
        });
      }
      const exp = e.expenses.filter((x) => x.status === "needs_approval" && x.cannotApprove === null);
      if (exp.length) list.push({
        kind: "expenses", title: `Approve ${exp.length === 1 ? "an expense" : `${exp.length} expenses`}`, page: "expenses", late: false, order: 2, at: nowMs + DAY,
        detail: `${money(exp.reduce((t, x) => t + x.amountCents, 0))} spent by ${[...new Set(exp.map((x) => x.spenderName ?? "someone"))].join(", ")}.`,
      });
      if (c.dueNow) list.push({
        kind: "collections", title: `Take ${c.dueNow === 1 ? "a collection step" : `${c.dueNow} collection steps`}`, page: "collections", late: true, order: 2, at: nowMs,
        detail: `${money(c.lateCents)} is late. Send the reminder or make the call, then log it.`,
      });
    }
    if (can(by, "ideas:decide")) {
      const waiting = (await s.ideas.list(by, { status: "needs_decision" })).filter((i) => i.submittedBy !== by.id).sort((a, b) => b.score - a.score);
      for (const i of waiting.slice(0, 3)) list.push({
        kind: "idea", title: `Decide on "${i.title}"`, page: "ideas", late: false, order: 3, at: Date.parse(i.createdAt),
        detail: `${i.demand.tickets ? `${i.demand.tickets} ${i.demand.tickets === 1 ? "ticket" : "tickets"} from ${i.demand.clients} ${i.demand.clients === 1 ? "client" : "clients"} ${i.demand.tickets === 1 ? "asks" : "ask"} for it. ` : ""}Score ${i.score}, about ${i.weeks} ${i.weeks === 1 ? "week" : "weeks"} of work.`,
      });
    }
    if (can(by, "work:edit")) {
      const mine = (await s.work.list(by, { mine: true })).filter((w) => w.status !== "done");
      const doing = mine.filter((w) => w.status === "in_progress" || w.status === "review");
      const next = mine.filter((w) => w.status === "todo" && w.sprintId !== null && w.sprintId === active?.id);
      if (doing.length || next.length) list.push({
        kind: "work", title: doing.length ? `Carry on with ${doing.length === 1 ? `TD-${doing[0]!.number}, ${doing[0]!.title}` : `your ${doing.length} items in progress`}` : `Start TD-${next[0]!.number}, ${next[0]!.title}`,
        page: "my-tasks", late: active !== null && active.endsOn < today, order: 4, at: 0,
        detail: `${doing.length} in progress or review, ${next.length} more to do in ${active?.name ?? "the sprint"}.`,
      });
    }
    list.sort((a, b) => a.order - b.order || a.at - b.at);

    return {
      today, name: by.name,
      cash: books_ ? { cents: books_.cashCents, changeCents: books_.cashChangeCents, weekly: books_.history.map((h) => h.cashCents) } : null,
      tickets: tickets ? { open: tickets.length, firstRepliesOnTimePct: counted ? Math.round((met / counted) * 100) : null, perDay } : null,
      sprint,
      forecast: latest ? { projectName: latest.name, forecastOn: latest.forecastOn!, targetOn: latest.targetOn, daysLate: latest.daysLate, weeklyHours: latest.weeklyHours } : null,
      slipping, overloaded,
      todayList: list.map(({ order: _o, at: _a, ...rest }) => rest),
    };
  }
}
