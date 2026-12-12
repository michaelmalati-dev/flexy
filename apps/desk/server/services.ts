// The Desk services the API serves, built the same way for the dev server and
// the Netlify Function. Customers write through the ledger's own command engine.

import { CommandEngine } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "@flexy/db";
import { DeskAuth, DeskBoard, DeskCards, DeskMenu, DeskCustomers, DeskProjects, DeskSchedule, DeskWorkload, DeskTickets, DeskIdeas, DeskMilestones, DeskRoadmap, DeskCrm, DeskBills, DeskBooks, DeskCollections, DeskExpenses, DeskOutbox, DeskOverview, DeskSettings, DeskStatements, DeskReports, DeskUpdates, DeskTime, DeskWork, DeskSuggestions, deskTimeZone, type ApiServices } from "@flexy/desk";

export function createServices(pool: SqlPool, orgId: string): { auth: DeskAuth; services: ApiServices } {
  deskTimeZone(); // a wrong DESK_TIME_ZONE stops the server here, not on the first request
  const store = new PgLedgerStore(pool, orgId);
  const link = { store, commands: new CommandEngine(store) };
  const books = new DeskBooks(pool, orgId, link);
  const customers = new DeskCustomers(pool, orgId, link, undefined, books);
  const tickets = new DeskTickets(pool, orgId);
  const work = new DeskWork(pool, orgId);
  const workload = new DeskWorkload(pool, orgId);
  const ideas = new DeskIdeas(pool, orgId);
  const roadmap = new DeskRoadmap(pool, orgId);
  const bills = new DeskBills(pool, orgId, link);
  const expenses = new DeskExpenses(pool, orgId, link);
  const collections = new DeskCollections(pool, orgId, link);
  const reports = new DeskReports(pool, orgId);
  const crm = new DeskCrm(pool, orgId, undefined, customers);
  const statements = new DeskStatements(pool, orgId, link, undefined, { bills, expenses, collections });
  const auth = new DeskAuth(pool, orgId);
  const cards = new DeskCards(pool, orgId);
  const time = new DeskTime(pool, orgId);
  const schedule = new DeskSchedule(pool, orgId);
  const board = new DeskBoard({ work, schedule, workload });
  return {
    auth,
    services: {
      customers,
      tickets, work, board, workload, ideas, roadmap,
      milestones: new DeskMilestones(pool, orgId),
      time,
      projects: new DeskProjects(pool, orgId),
      schedule,
      updates: new DeskUpdates(pool, orgId),
      crm,
      cards,
      suggestions: new DeskSuggestions({ cards, auth, bills, expenses, collections, statements, books, crm, workload, roadmap, schedule, tickets, work, time, reports, ideas }),
      menu: new DeskMenu(pool, orgId, { tickets, crm, ideas, bills, expenses }),
      books,
      bills, expenses, collections, reports, statements,
      settings: new DeskSettings(pool, orgId, undefined, link),
      outbox: DeskOutbox.fromEnv(pool, orgId),
      ledger: link,
      overview: new DeskOverview({ work, tickets, roadmap, workload, ideas, reports, bills, expenses, collections, statements }),
    },
  };
}
