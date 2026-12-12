// The Taper Desk web API as one plain function: request in, response out. A
// Netlify Function, a Node server and the tests all call the same function, so
// moving hosts changes the wrapper and nothing else.
//
// The session token travels only in an HttpOnly cookie, so page scripts never
// see it. Posts must be JSON from the same site (a cross-site form can send
// neither), and answer a wrong password and an unknown email alike.

import { DeskAuth, DeskAuthError } from "./auth";
import { deskTimeZone } from "./clock";
import type { DeskCustomers } from "./customers";
import type { DeskTickets } from "./tickets";
import type { DeskTime } from "./time";
import type { DeskProjects } from "./projects";
import type { DeskSchedule } from "./schedule";
import type { DeskBoard } from "./board";
import type { DeskUpdates } from "./updates";
import type { DeskIdeas } from "./ideas";
import type { DeskRoadmap } from "./roadmap";
import type { DeskMilestones } from "./milestones";
import type { DeskCrm } from "./crm";
import type { DeskBooks } from "./books";
import type { DeskBills } from "./bills";
import type { DeskExpenses } from "./expenses";
import type { DeskCollections } from "./collections";
import type { DeskStatements } from "./statements";
import type { DeskReports } from "./reports";
import type { DeskOverview } from "./overview";
import type { DeskSettings } from "./settings";
import type { DeskOutbox } from "./mail";
import { syncPersonRoles, type LedgerLink } from "./ledger-link";
import type { DeskWorkload } from "./workload";
import type { DeskWork } from "./work";
import type { DeskCards } from "./cards";
import type { DeskSuggestions } from "./suggestions";
import { projectHoursCards } from "./time-cards";
import type { DeskMenu } from "./menu";
import { actionsOf, can, grantableRoles, roleMatrix, type DeskRole } from "./permissions";

export interface ApiRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
  /** The query string's parameters, if any. */
  query?: Record<string, string>;
}
export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const COOKIE = "desk_session";

function cookieOf(headers: ApiRequest["headers"], name: string): string | undefined {
  for (const part of (headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      // A cookie that isn't valid percent-encoding is no session at all, not a server error (QA M13).
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse =>
  ({ status, body, headers: { "cache-control": "no-store", ...headers } });

export interface ApiOptions {
  secureCookies: boolean;
  /**
   * Origins, besides the API's own host, that may post to it, such as the
   * Vite dev server's http://localhost:5173. Leave empty in production.
   */
  allowedOrigins?: string[];
}

/** The screens' services besides sign-in. Each is optional so a test can wire only what it needs. */
export interface ApiServices {
  customers?: DeskCustomers;
  tickets?: DeskTickets;
  work?: DeskWork;
  /** The Board, Backlog and My tasks views: work with its schedule, capacity and readiness (B4 slice 8). */
  board?: DeskBoard;
  time?: DeskTime;
  projects?: DeskProjects;
  schedule?: DeskSchedule;
  workload?: DeskWorkload;
  updates?: DeskUpdates;
  ideas?: DeskIdeas;
  roadmap?: DeskRoadmap;
  milestones?: DeskMilestones;
  crm?: DeskCrm;
  books?: DeskBooks;
  bills?: DeskBills;
  expenses?: DeskExpenses;
  collections?: DeskCollections;
  statements?: DeskStatements;
  reports?: DeskReports;
  overview?: DeskOverview;
  settings?: DeskSettings;
  outbox?: DeskOutbox;
  /** Dismissing suggestion cards (B3, B4 slice 0). */
  cards?: DeskCards;
  /** Suggestion cards for each screen (B3, B4 slice 2). */
  suggestions?: DeskSuggestions;
  /** The menu's workspace line and counts (B4 slice 0). */
  menu?: DeskMenu;
  /** The ledger, to keep each login's ledger roles in line with its desk role. */
  ledger?: LedgerLink;
}

export function createApi(auth: DeskAuth, options: ApiOptions, services: ApiServices = {}) {
  const { customers, tickets, work, board, time, projects, schedule, workload, updates, ideas, roadmap, milestones, crm, books, bills, expenses, collections, statements, reports, overview, settings, outbox, ledger, cards, suggestions, menu } = services;
  const setCookie = (token: string, maxAgeSeconds: number) =>
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${options.secureCookies ? "; Secure" : ""}`;

  return async function handle(req: ApiRequest): Promise<ApiResponse> {
    const method = req.method.toUpperCase();
    if (method !== "GET") {
      const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== "application/json") return json(415, { error: "BAD_REQUEST", message: "Send JSON." });
      const origin = req.headers.origin;
      if (origin) {
        let host = "";
        try { host = new URL(origin).host; } catch { /* refused below */ }
        const allowed = host !== "" && (host === req.headers.host || (options.allowedOrigins ?? []).includes(origin));
        if (!allowed) return json(403, { error: "FORBIDDEN", message: "Cross-site request refused." });
      }
    }
    try {
      if (method === "POST" && req.path === "/api/sign-in") {
        const b = (req.body ?? {}) as { email?: unknown; password?: unknown };
        if (typeof b.email !== "string" || typeof b.password !== "string") return json(400, { error: "BAD_REQUEST", message: "Email and password are required." });
        const s = await auth.signIn(b.email, b.password);
        const seconds = Math.max(1, Math.floor((s.expiresAt.getTime() - Date.now()) / 1000));
        return json(200, { user: s.user, can: actionsOf(s.user), timeZone: deskTimeZone(), company: await auth.companyNameOf(s.user) }, { "set-cookie": setCookie(s.token, seconds) });
      }
      if (method === "POST" && req.path === "/api/sign-out") {
        const token = cookieOf(req.headers, COOKIE);
        if (token) await auth.signOut(token);
        return json(200, { ok: true }, { "set-cookie": setCookie("", 0) });
      }
      if (method === "GET" && req.path === "/api/me") {
        const token = cookieOf(req.headers, COOKIE);
        const user = token ? await auth.authenticate(token) : null;
        if (!user) return json(401, { error: "SIGNED_OUT", message: "Sign in to continue." });
        return json(200, { user, can: actionsOf(user), timeZone: deskTimeZone(), company: await auth.companyNameOf(user) });
      }
      // Everything below needs a signed-in login.
      const token = cookieOf(req.headers, COOKIE);
      const user = token ? await auth.authenticate(token) : null;
      if (!user) return json(401, { error: "SIGNED_OUT", message: "Sign in to continue." });
      const body = (req.body ?? {}) as Record<string, unknown>;
      const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : undefined);

      if (method === "POST" && req.path === "/api/me/password") {
        const o = str("oldPassword"), n = str("newPassword");
        if (!o || !n) return json(400, { error: "BAD_REQUEST", message: "Both passwords are required." });
        await auth.changePassword(user.id, o, n, token);
        return json(200, { ok: true });
      }
      if (menu && method === "GET" && req.path === "/api/menu") return json(200, await menu.facts(user));
      if (cards && method === "POST" && req.path === "/api/cards/dismiss") {
        await cards.dismiss(user, { key: body.key, fingerprint: body.fingerprint });
        return json(200, { ok: true });
      }
      if (suggestions && method === "GET" && req.path === "/api/cards") {
        const q = req.query ?? {};
        const pick = (k: string) => (typeof q[k] === "string" && q[k] !== "" ? { [k]: q[k] } : {});
        return json(200, { cards: await suggestions.forScreen(user, q.screen ?? "", { ...pick("project"), ...pick("week"), ...pick("from"), ...pick("to"), ...pick("days") }) });
      }
      if (tickets && req.path.startsWith("/api/tickets")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/tickets") {
          const view = q.view === "done" || q.view === "all" ? q.view : "open";
          return json(200, { tickets: await tickets.list(user, { view, ...(q.company ? { partyId: q.company } : {}), mine: q.mine === "1", clientOrder: q.order === "client" }) });
        }
        if (method === "POST" && req.path === "/api/tickets") {
          return json(201, { ticket: await tickets.create(user, { id: body.id, partyId: body.partyId, subject: body.subject, priority: body.priority, body: body.body }) });
        }
        if (method === "GET" && req.path === "/api/tickets/targets") return json(200, { targets: await tickets.targets(user) });
        if (method === "GET" && req.path === "/api/tickets/targets/summary") return json(200, { summary: await tickets.targetsSummary(user) });
        const tm = /^\/api\/tickets\/([^/]+)(\/messages)?$/.exec(req.path);
        if (tm && method === "GET" && !tm[2]) return json(200, await tickets.get(tm[1]!, user));
        if (tm && method === "POST" && tm[2]) {
          return json(201, { message: await tickets.addMessage(user, tm[1]!, { id: body.id, body: body.body, visibility: body.visibility }) });
        }
        if (tm && method === "POST" && !tm[2]) {
          const patch: { status?: unknown; priority?: unknown; assigneeId?: unknown } = {};
          if ("status" in body) patch.status = body.status;
          if ("priority" in body) patch.priority = body.priority;
          if ("assigneeId" in body) patch.assigneeId = body.assigneeId;
          return json(200, { ticket: await tickets.update(user, tm[1]!, patch) });
        }
      }
      if (work && req.path.startsWith("/api/work/")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/work/board") return json(200, board ? await board.board(user) : await work.board(user, { mine: q.mine === "1" }));
        if (board && method === "GET" && req.path === "/api/work/backlog") return json(200, await board.backlog(user));
        if (board && method === "GET" && req.path === "/api/work/mine") return json(200, { items: await board.mine(user) });
        if (method === "GET" && req.path === "/api/work/items") {
          return json(200, { items: await work.list(user, { ...(q.sprint ? { sprint: q.sprint } : {}), mine: q.mine === "1" }) });
        }
        if (method === "POST" && req.path === "/api/work/items") {
          return json(201, { item: await work.create(user, { id: body.id, title: body.title, kind: body.kind, description: body.description, priority: body.priority, points: body.points, assigneeId: body.assigneeId, sprintId: body.sprintId, ticketNumber: body.ticketNumber }) });
        }
        const wu = /^\/api\/work\/items\/([^/]+)\/unlink-ticket$/.exec(req.path);
        if (wu && method === "POST") return json(200, { item: await work.unlinkTicket(user, wu[1]!, body.ticketId) });
        const wi = /^\/api\/work\/items\/([^/]+)$/.exec(req.path);
        if (wi && method === "GET") return json(200, await work.get(wi[1]!, user));
        if (wi && method === "POST") {
          const patch: Record<string, unknown> = {};
          for (const k of ["title", "kind", "description", "status", "priority", "points", "assigneeId", "sprintId"]) if (k in body) patch[k] = body[k];
          return json(200, { item: await work.update(user, wi[1]!, patch) });
        }
        if (method === "GET" && req.path === "/api/work/sprints") return json(200, { sprints: await work.sprints(user) });
        if (method === "POST" && req.path === "/api/work/sprints") {
          return json(201, { sprint: await work.createSprint(user, { id: body.id, name: body.name, goal: body.goal, startsOn: body.startsOn, endsOn: body.endsOn }) });
        }
        const sp = /^\/api\/work\/sprints\/([^/]+)\/(start|complete)$/.exec(req.path);
        if (sp && method === "POST") {
          return sp[2] === "start"
            ? json(200, { sprint: await work.startSprint(user, sp[1]!) })
            : json(200, await work.completeSprint(user, sp[1]!, { moveTo: body.moveTo }));
        }
      }
      const mv = /^\/api\/work\/items\/([^/]+)\/project$/.exec(req.path);
      if (projects && mv && method === "POST") return json(200, await projects.moveItem(user, mv[1]!, body.projectId ?? null));
      if (milestones) {
        const pmm = /^\/api\/projects\/([^/]+)\/milestones$/.exec(req.path);
        if (pmm && method === "GET") return json(200, { milestones: await milestones.list(user, pmm[1]!) });
        if (pmm && method === "POST") return json(201, { milestone: await milestones.create(user, pmm[1]!, { id: body.id, name: body.name, dueOn: body.dueOn, itemIds: body.itemIds }) });
        const mm = /^\/api\/milestones\/([^/]+)(\/delete)?$/.exec(req.path);
        if (mm && method === "POST" && mm[2]) { await milestones.remove(user, mm[1]!); return json(200, { ok: true }); }
        if (mm && method === "POST") {
          const patch: Record<string, unknown> = {};
          for (const k of ["name", "dueOn", "itemIds", "reached", "expectedVersion"]) if (k in body) patch[k] = body[k];
          return json(200, { milestone: await milestones.update(user, mm[1]!, patch) });
        }
      }
      if (projects && req.path.startsWith("/api/projects")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/projects") return json(200, { projects: await projects.list(user, q.status ? { status: q.status } : {}) });
        if (method === "POST" && req.path === "/api/projects") {
          return json(201, { project: await projects.create(user, { id: body.id, name: body.name, code: body.code, description: body.description, ownerId: body.ownerId, partyId: body.partyId, startsOn: body.startsOn, targetOn: body.targetOn, budgetHours: body.budgetHours, status: body.status }) });
        }
        const pm = /^\/api\/projects\/([^/]+)(?:\/(items|remove-item))?$/.exec(req.path);
        if (pm && method === "GET" && !pm[2]) return json(200, await projects.get(pm[1]!, user));
        if (pm && method === "POST" && !pm[2]) {
          const patch: Record<string, unknown> = {};
          for (const k of ["name", "code", "description", "status", "ownerId", "partyId", "startsOn", "targetOn", "budgetHours", "expectedVersion"]) if (k in body) patch[k] = body[k];
          return json(200, { project: await projects.update(user, pm[1]!, patch) });
        }
        if (pm && method === "POST" && pm[2] === "items") return json(200, { project: await projects.addItem(user, pm[1]!, body.workItemId) });
        if (pm && method === "POST" && pm[2] === "remove-item") return json(200, { project: await projects.removeItem(user, pm[1]!, body.workItemId) });
      }
      if (schedule && req.path.startsWith("/api/schedule/")) {
        const q = req.query ?? {};
        const sp = /^\/api\/schedule\/projects\/([^/]+)$/.exec(req.path);
        if (sp && method === "GET") return json(200, await schedule.get(sp[1]!, user, q.slip ? { itemId: q.slip, days: q.days } : undefined));
        const se = /^\/api\/schedule\/items\/([^/]+)\/estimate$/.exec(req.path);
        if (se && method === "POST") { await schedule.setEstimate(user, se[1]!, body.hours); return json(200, { ok: true }); }
        if (method === "POST" && req.path === "/api/schedule/links") { await schedule.addLink(user, body.itemId, body.dependsOnId); return json(200, { ok: true }); }
        if (method === "POST" && req.path === "/api/schedule/links/remove") { await schedule.removeLink(user, body.itemId, body.dependsOnId); return json(200, { ok: true }); }
      }
      if (workload && req.path.startsWith("/api/workload")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/workload") return json(200, await workload.get(user, q.from ? { from: q.from } : {}));
        if (method === "POST" && req.path === "/api/workload/points") { await workload.setPointsCapacity(user, body.userId, body.points); return json(200, { ok: true }); }
        if (method === "POST" && req.path === "/api/workload/skills") return json(200, { skills: await workload.setSkills(user, body.userId, body.skills) });
        if (method === "POST" && req.path === "/api/workload/hours") { await workload.setWeeklyHours(user, body.userId, body.weeklyHours); return json(200, { ok: true }); }
        if (method === "POST" && req.path === "/api/workload/time-off") {
          await workload.addTimeOff(user, { id: body.id, userId: body.userId, startsOn: body.startsOn, endsOn: body.endsOn, note: body.note });
          return json(201, { ok: true });
        }
        const to = /^\/api\/workload\/time-off\/([^/]+)\/remove$/.exec(req.path);
        if (to && method === "POST") { await workload.removeTimeOff(user, to[1]!); return json(200, { ok: true }); }
      }
      if (crm && req.path.startsWith("/api/deals")) {
        if (method === "GET" && req.path === "/api/deals") return json(200, await crm.pipeline(user));
        if (method === "POST" && req.path === "/api/deals") return json(200, { deal: await crm.create(user, { ...body, id: body.id }) });
        if (method === "POST" && req.path === "/api/deals/import") return json(200, await crm.importLeads(user, { id: body.id, rows: body.rows }));
        const dm = /^\/api\/deals\/([^/]+)(?:\/(move|contact))?$/.exec(req.path);
        if (dm && method === "GET" && !dm[2]) return json(200, await crm.get(user, dm[1]!));
        if (dm && method === "POST" && !dm[2]) return json(200, { deal: await crm.update(user, dm[1]!, body) });
        if (dm && method === "POST" && dm[2] === "move") return json(200, { deal: await crm.move(user, dm[1]!, { stage: body.stage, note: body.note, customerId: body.customerId, newCustomer: body.newCustomer }) });
        if (dm && method === "POST" && dm[2] === "contact") return json(200, { deal: await crm.contact(user, dm[1]!, { on: body.on, note: body.note }) });
      }
      if (roadmap && method === "GET" && req.path === "/api/roadmap") return json(200, await roadmap.get(user));
      if (ideas && req.path.startsWith("/api/ideas")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/ideas") return json(200, { ideas: await ideas.list(user, q.status ? { status: q.status } : {}) });
        if (method === "POST" && req.path === "/api/ideas") return json(200, { idea: await ideas.create(user, { ...body, id: body.id }) });
        const im = /^\/api\/ideas\/([^/]+)(?:\/(decide|tickets))?$/.exec(req.path);
        if (im && method === "GET" && !im[2]) return json(200, { idea: await ideas.get(user, im[1]!) });
        if (im && method === "POST" && !im[2]) return json(200, { idea: await ideas.update(user, im[1]!, body) });
        if (im && method === "POST" && im[2] === "decide") return json(200, { idea: await ideas.decide(user, im[1]!, { decision: body.decision, note: body.note }) });
        if (im && method === "POST" && im[2] === "tickets") return json(200, { idea: await ideas.setTickets(user, im[1]!, { add: body.add, remove: body.remove }) });
      }
      if (updates && req.path.startsWith("/api/updates")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/updates") return json(200, { updates: await updates.list(user), recipients: await updates.recipients(user) });
        if (method === "GET" && req.path === "/api/updates/stats") return json(200, await updates.stats(user, q.week ? { weekStart: q.week } : {}));
        if (method === "GET" && req.path === "/api/updates/draft") return json(200, await updates.draft(user, q.week ? { weekStart: q.week } : {}));
        if (method === "POST" && req.path === "/api/updates") {
          return json(200, { update: await updates.save(user, { id: body.id, weekStart: body.weekStart, expectedVersion: body.expectedVersion, health: body.health, summary: body.summary, done: body.done, next: body.next, risks: body.risks, decisions: body.decisions }) });
        }
        const um = /^\/api\/updates\/([^/]+)(\/publish)?$/.exec(req.path);
        if (um && method === "GET" && !um[2]) return json(200, { update: await updates.get(um[1]!, user) });
        if (um && method === "POST" && um[2]) return json(200, { update: await updates.publish(user, um[1]!) });
      }
      if (time && req.path.startsWith("/api/time/")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/time/choices") return json(200, await time.choices(user));
        if (method === "GET" && req.path === "/api/time/week") return json(200, { week: await time.week(user, q.week, q.user) });
        if (method === "POST" && req.path === "/api/time/entries") {
          return json(201, { entry: await time.addEntry(user, { id: body.id, workDate: body.workDate, minutes: body.minutes, partyId: body.partyId, workItemId: body.workItemId, ticketId: body.ticketId, description: body.description, internalKind: body.internalKind }) });
        }
        const te = /^\/api\/time\/entries\/([^/]+)(\/delete)?$/.exec(req.path);
        if (te && method === "POST" && te[2]) { await time.deleteEntry(user, te[1]!); return json(200, { ok: true }); }
        if (te && method === "POST") {
          const patch: Record<string, unknown> = {};
          for (const k of ["workDate", "minutes", "partyId", "workItemId", "ticketId", "description", "internalKind"]) if (k in body) patch[k] = body[k];
          return json(200, { entry: await time.updateEntry(user, te[1]!, patch) });
        }
        if (method === "POST" && req.path === "/api/time/submit") return json(200, { week: await time.submitWeek(user, body.week) });
        if (method === "GET" && req.path === "/api/time/pending") return json(200, { sheets: await time.pending(user) });
        if (method === "GET" && req.path === "/api/time/approvals") return json(200, await time.approvals(user, q.week));
        if (method === "POST" && req.path === "/api/time/decide") return json(200, { week: await time.decide(user, body.userId, body.week, body.decision, body.note) });
        if (method === "GET" && req.path === "/api/time/timer") return json(200, { timer: await time.timer(user) });
        if (method === "POST" && req.path === "/api/time/timer/start") return json(201, { timer: await time.startTimer(user, { partyId: body.partyId, workItemId: body.workItemId, ticketId: body.ticketId, description: body.description, internalKind: body.internalKind }) });
        if (method === "POST" && req.path === "/api/time/timer/stop") return json(201, { entry: await time.stopTimer(user, { id: body.id, workDate: body.workDate }) });
        if (method === "POST" && req.path === "/api/time/timer/discard") { await time.discardTimer(user); return json(200, { ok: true }); }
        if (method === "GET" && req.path === "/api/time/report") {
          const report = await time.report(user, { from: q.from, to: q.to, groupBy: q.groupBy });
          // B3 card 6, for those who can act on it (change a project's budget, B3 rule 5).
          const suggestions = projects && cards && user.kind === "staff" && can(user, "plan:edit")
            ? await cards.visible(user, projectHoursCards(await projects.list(user, { status: "active" })))
            : [];
          return json(200, { report, cards: suggestions });
        }
      }
      if (books && (req.path === "/api/books/accounts" || req.path.startsWith("/api/invoices"))) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/books/accounts") return json(200, await books.accounts(user));
        if (method === "GET" && req.path === "/api/invoices") return json(200, await books.listInvoices(user, { status: q.status }));
        const fields = { customerId: body.customerId, issuedOn: body.issuedOn, dueOn: body.dueOn, reference: body.reference, memo: body.memo, lines: body.lines };
        if (method === "POST" && req.path === "/api/invoices") return json(201, { invoice: await books.createDraft(user, { id: body.id, ...fields }) });
        const im = /^\/api\/invoices\/([0-9a-f-]{36})(?:\/(create|payment|void|delete))?$/.exec(req.path);
        if (im && method === "GET" && !im[2]) return json(200, { invoice: await books.getInvoice(user, im[1]!) });
        if (im && method === "POST") {
          const id = im[1]!;
          if (!im[2]) return json(200, { invoice: await books.updateDraft(user, id, { expectedVersion: body.expectedVersion, ...fields }) });
          if (im[2] === "create") return json(200, { invoice: await books.create(user, id, { expectedVersion: body.expectedVersion }) });
          if (im[2] === "void") return json(200, { invoice: await books.void(user, id, { expectedVersion: body.expectedVersion }) });
          if (im[2] === "delete") { await books.deleteDraft(user, id, { expectedVersion: body.expectedVersion }); return json(200, { ok: true }); }
          return json(200, { invoice: await books.receivePayment(user, id, { id: body.id, date: body.date, amountCents: body.amountCents, reference: body.reference }) });
        }
      }
      if (bills && (req.path.startsWith("/api/bills") || req.path.startsWith("/api/suppliers"))) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/suppliers") return json(200, { suppliers: await bills.suppliers(user) });
        const su = /^\/api\/suppliers\/([0-9a-f-]{36})(\/archive)?$/.exec(req.path);
        if (su && method === "POST" && su[2]) { await bills.archiveSupplier(user, su[1]!, { requestId: body.requestId, expectedVersion: body.expectedVersion }); return json(200, { ok: true }); }
        if (su && method === "POST") {
          const patch: Record<string, unknown> = { requestId: body.requestId, expectedVersion: body.expectedVersion };
          for (const k of ["name", "email", "termsDays", "defaultAccountId", "type"]) if (k in body) patch[k] = body[k];
          return json(200, { supplier: await bills.updateSupplier(user, su[1]!, patch) });
        }
        if (method === "POST" && req.path === "/api/suppliers") {
          return json(201, { supplier: await bills.addSupplier(user, { id: body.id, name: body.name, email: body.email, termsDays: body.termsDays, defaultAccountId: body.defaultAccountId, type: body.type }) });
        }
        if (method === "GET" && req.path === "/api/bills") return json(200, await bills.list(user, { view: q.view }));
        const fields = { supplierId: body.supplierId, reference: body.reference, billDate: body.billDate, dueOn: body.dueOn, memo: body.memo, lines: body.lines };
        if (method === "POST" && req.path === "/api/bills") return json(201, { bill: await bills.enter(user, { id: body.id, ...fields }) });
        if (method === "POST" && req.path === "/api/bills/pay") return json(200, await bills.pay(user, { id: body.id, date: body.date, billIds: body.billIds }));
        const bm = /^\/api\/bills\/([0-9a-f-]{36})(?:\/(approve|send-back|undo|resubmit))?$/.exec(req.path);
        if (bm && method === "GET" && !bm[2]) return json(200, { bill: await bills.get(user, bm[1]!) });
        if (bm && method === "POST") {
          const id = bm[1]!, v = { expectedVersion: body.expectedVersion };
          if (!bm[2]) return json(200, { bill: await bills.update(user, id, { ...v, ...fields }) });
          if (bm[2] === "approve") return json(200, { bill: await bills.approve(user, id, { ...v, approveDuplicate: body.approveDuplicate }) });
          if (bm[2] === "send-back") return json(200, { bill: await bills.sendBack(user, id, { ...v, note: body.note }) });
          if (bm[2] === "undo") return json(200, { bill: await bills.undoApproval(user, id, v) });
          return json(200, { bill: await bills.resubmit(user, id, v) });
        }
      }
      if (expenses && req.path.startsWith("/api/expenses")) {
        const q = req.query ?? {};
        if (method === "GET" && req.path === "/api/expenses") return json(200, await expenses.list(user, { view: q.view }));
        const fields = { spenderId: body.spenderId, date: body.date, accountId: body.accountId, description: body.description, amountCents: body.amountCents, receipt: body.receipt, miles: body.miles };
        if (method === "POST" && req.path === "/api/expenses") return json(201, { expense: await expenses.add(user, { id: body.id, paidWith: body.paidWith, ...fields }) });
        if (method === "POST" && req.path === "/api/expenses/pay-back") return json(200, await expenses.payBack(user, { id: body.id, date: body.date, expenseIds: body.expenseIds }));
        if (method === "POST" && req.path === "/api/expenses/pay-card") return json(200, await expenses.payCard(user, { id: body.id, date: body.date, expenseIds: body.expenseIds }));
        const em = /^\/api\/expenses\/([0-9a-f-]{36})(?:\/(approve|send-back|resubmit|receipt))?$/.exec(req.path);
        if (em && method === "GET" && !em[2]) return json(200, { expense: await expenses.get(user, em[1]!) });
        if (em && method === "POST") {
          const id = em[1]!, v = { expectedVersion: body.expectedVersion };
          if (!em[2]) return json(200, { expense: await expenses.update(user, id, { ...v, ...fields }) });
          if (em[2] === "approve") return json(200, { expense: await expenses.approve(user, id, v) });
          if (em[2] === "send-back") return json(200, { expense: await expenses.sendBack(user, id, { ...v, note: body.note }) });
          if (em[2] === "receipt") return json(200, { expense: await expenses.setReceipt(user, id, { receipt: body.receipt }) });
          return json(200, { expense: await expenses.resubmit(user, id, v) });
        }
      }
      if (outbox && req.path.startsWith("/api/outbox")) {
        if (method === "GET" && req.path === "/api/outbox") return json(200, await outbox.list(user, { status: req.query?.status }));
        if (method === "POST" && req.path === "/api/outbox/send") return json(200, await outbox.sendNow(user));
        if (method === "POST" && req.path === "/api/outbox/retry") { await outbox.retry(user, body.id); return json(200, await outbox.list(user)); }
      }
      if (settings && req.path.startsWith("/api/settings")) {
        if (method === "GET" && req.path === "/api/settings") return json(200, await settings.get(user));
        if (method === "POST" && req.path === "/api/settings/cost-rate") return json(200, await settings.setCostRate(user, body.cents));
        if (method === "POST" && req.path === "/api/settings/client-rate") return json(200, await settings.setDefaultClientRate(user, { cents: body.cents, requestId: body.requestId }));
        if (method === "POST" && req.path === "/api/settings/holidays") return json(200, await settings.addHoliday(user, { day: body.day, name: body.name }));
        if (method === "POST" && req.path === "/api/settings/holidays/remove") return json(200, await settings.removeHoliday(user, body.day));
        if (method === "POST" && req.path === "/api/settings/close") return json(200, await settings.closeBooks(user, { through: body.through }));
        if (method === "POST" && req.path === "/api/settings/reopen") return json(200, await settings.reopenBooks(user, { through: body.through ?? null }));
        if (method === "POST" && req.path === "/api/settings/mileage-rates") return json(200, await settings.addMileageRate(user, { id: body.id, perMile: body.perMile, from: body.from }));
      }
      if (overview && method === "GET" && req.path === "/api/overview") return json(200, await overview.get(user));
      if (reports && method === "GET" && req.path === "/api/reports") return json(200, await reports.get(user, { days: (req.query ?? {}).days }));
      if (statements && method === "GET") {
        const q = req.query ?? {};
        if (req.path === "/api/books/overview") return json(200, await statements.overview(user));
        if (req.path === "/api/statements") return json(200, await statements.get(user, { from: q.from, to: q.to }));
        const al = /^\/api\/books\/accounts\/([0-9a-f-]{36})\/lines$/.exec(req.path);
        if (al) return json(200, await statements.accountLines(user, al[1]!, { from: q.from, to: q.to }));
      }
      if (collections && req.path.startsWith("/api/collections")) {
        if (method === "GET" && req.path === "/api/collections") return json(200, await collections.get(user));
        const cm2 = /^\/api\/collections\/([0-9a-f-]{36})\/(step|note|hold|release)$/.exec(req.path);
        if (cm2 && method === "POST") {
          const id = cm2[1]!;
          if (cm2[2] === "step") return json(200, await collections.logStep(user, id, { id: body.id, step: body.step, note: body.note, send: body.send }));
          if (cm2[2] === "note") return json(200, await collections.note(user, id, { id: body.id, note: body.note }));
          if (cm2[2] === "hold") return json(200, await collections.hold(user, id, { id: body.id, reason: body.reason, ticketNumber: body.ticketNumber }));
          return json(200, await collections.release(user, id, { id: body.id }));
        }
      }
      if (customers && method === "POST" && req.path === "/api/customers") {
        return json(201, { customer: await customers.create(user, { id: body.id, name: body.name, email: body.email, taxId: body.taxId, termsDays: body.termsDays, contacts: body.contacts, billingAddress: body.billingAddress, shippingAddress: body.shippingAddress }) });
      }
      const cpl = /^\/api\/customers\/([0-9a-f-]{36})\/plan$/.exec(req.path);
      if (customers && method === "POST" && cpl) return json(200, { customer: await customers.setPlan(user, cpl[1]!, { name: body.name, monthlyCents: body.monthlyCents, requestId: body.requestId }) });
      const cr = /^\/api\/customers\/([0-9a-f-]{36})\/rate$/.exec(req.path);
      if (customers && method === "POST" && cr) return json(200, { customer: await customers.setRate(user, cr[1]!, { cents: body.cents, requestId: body.requestId }) });
      const cw = /^\/api\/customers\/([0-9a-f-]{36})(\/archive)?$/.exec(req.path);
      if (customers && method === "POST" && cw) {
        if (cw[2]) { await customers.archive(user, cw[1]!, { requestId: body.requestId, expectedVersion: body.expectedVersion }); return json(200, { ok: true }); }
        const patch: Record<string, unknown> = { requestId: body.requestId, expectedVersion: body.expectedVersion };
        for (const k of ["name", "email", "taxId", "termsDays", "contacts", "billingAddress", "shippingAddress"]) if (k in body) patch[k] = body[k];
        return json(200, { customer: await customers.update(user, cw[1]!, patch as Parameters<typeof customers.update>[2]) });
      }
      if (customers && method === "GET" && req.path === "/api/customers") return json(200, { customers: await customers.list(user) });
      if (customers && method === "GET" && req.path === "/api/customers/board") return json(200, { board: await customers.board(user) });
      const cm = /^\/api\/customers\/([0-9a-f-]{36})$/.exec(req.path);
      if (customers && method === "GET" && cm) return json(200, { customer: await customers.get(cm[1]!, user) });
      if (method === "GET" && req.path === "/api/access/users") return json(200, { users: await auth.listUsers(user) });
      if (method === "GET" && req.path === "/api/access/overview") return json(200, { overview: await auth.accessOverview(user) });
      if (method === "GET" && req.path === "/api/access/changes") return json(200, { changes: await auth.accessChanges(user) });
      if (method === "GET" && req.path === "/api/access/checks") return json(200, { checks: await auth.teamChecks(user) });
      if (method === "GET" && req.path === "/api/access/companies") return json(200, { companies: await auth.listCompanies(user) });
      if (method === "GET" && req.path === "/api/access/roles") {
        if (!can(user, "access:manage") && !can(user, "portal:manage_users")) return json(403, { error: "ROLE_NOT_ALLOWED", message: "You can't see roles." });
        const allowed = grantableRoles(user);
        return json(200, { roles: roleMatrix().filter((r) => allowed.includes(r.role)), policy: can(user, "access:manage") ? await auth.policy() : null });
      }
      if (method === "POST" && req.path === "/api/access/users") {
        const email = str("email"), name = str("name"), role = str("role"), password = str("password");
        if (!email || !name || !role || !password) return json(400, { error: "BAD_REQUEST", message: "Name, email, role and password are required." });
        const partyId = str("partyId");
        // A client admin adds people to their own company without naming it.
        const created = await auth.createUser(
          { email, name, role: role as DeskRole, password, notify: { byName: user.name }, ...(user.kind === "client" ? { partyId: user.partyId! } : partyId ? { partyId } : {}) }, user);
        return json(200, { user: created });
      }
      if (method === "POST" && req.path === "/api/access/policy") {
        if (!can(user, "access:manage")) return json(403, { error: "ROLE_NOT_ALLOWED", message: "You can't change the security rules." });
        return json(200, { policy: await auth.updatePolicy(body as never, user) });
      }
      const m = /^\/api\/access\/users\/([0-9a-f-]{36})\/(role|status|password)$/.exec(req.path);
      if (method === "POST" && m) {
        const [, id, action] = m as unknown as [string, string, string];
        if (action === "role") {
          const role = str("role");
          if (!role) return json(400, { error: "BAD_REQUEST", message: "A role is required." });
          await auth.setRole(id, role as DeskRole, user, user.id);
        } else if (action === "status") {
          const status = str("status");
          if (status !== "active" && status !== "disabled") return json(400, { error: "BAD_REQUEST", message: "Status must be active or disabled." });
          await auth.setStatus(id, status, user, user.id);
        } else {
          const password = str("password");
          if (!password) return json(400, { error: "BAD_REQUEST", message: "A password is required." });
          await auth.resetPassword(id, password, user, user.id);
        }
        if (ledger && action !== "password") {
          // A demoted or disabled login loses what it could change in the ledger; a promoted one gains it.
          const changed = (await auth.listUsers(user)).find((u) => u.id === id);
          if (changed) await syncPersonRoles(ledger, changed);
        }
        return json(200, { ok: true });
      }
      return json(404, { error: "NOT_FOUND", message: "No such page." });
    } catch (e) {
      if (e instanceof DeskAuthError) {
        if (e.code === "INVALID_CREDENTIALS") return json(401, { error: e.code, message: e.message });
        if (e.code === "ACCOUNT_LOCKED" || e.code === "TOO_MANY") {
          return json(429, { error: e.code, message: e.message }, e.retryAfterSeconds ? { "retry-after": String(e.retryAfterSeconds) } : {});
        }
        const status = { ROLE_NOT_ALLOWED: 403, NOT_FOUND: 404, EMAIL_TAKEN: 409, SELF_CHANGE: 409, LAST_OWNER: 409, ID_TAKEN: 409, TICKET_CLOSED: 409, TICKET_ESCALATED: 409, SPRINT_ACTIVE: 409, SPRINT_COMPLETED: 409, TIMESHEET_LOCKED: 409, TIMER_RUNNING: 409, NO_TIMER: 409, VERSION_STALE: 409, UPDATE_PUBLISHED: 409, IDEA_DECIDED: 409, DEAL_CLOSED: 409, DOCUMENT_STATE: 409, DUPLICATE_SUSPECTED: 409, NOT_CONFIGURED: 503 }[e.code as string] ?? 400;
        return json(status, { error: e.code, message: e.message });
      }
      // The database refused a value (a NUL character, text too long, a day it can't hold, a failed check): the request was bad, not the server (QA M12).
      const sqlState = (e as { code?: unknown } | null)?.code;
      // The database's lock on a submitted week (QA round 6, R6-02): a conflict, as the code reports it.
      if (sqlState === "P0001" && String((e as Error).message).startsWith("TIMESHEET_LOCKED")) {
        return json(409, { error: "TIMESHEET_LOCKED", message: "That week is submitted or approved. It takes no changes." });
      }
      if (typeof sqlState === "string" && (sqlState.startsWith("22") || sqlState === "23514")) {
        return json(400, { error: "BAD_INPUT", message: "Some of that can't be saved. Check for unusual characters, impossible dates or very long text." });
      }
      console.error("desk api:", e instanceof Error ? e.stack ?? e.message : e);
      return json(500, { error: "SERVER_ERROR", message: "Something went wrong. Try again." });
    }
  };
}
