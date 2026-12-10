// The Desk services the API serves, built the same way for the dev server and
// the Netlify Function. Customers write through the ledger's own command engine.

import { CommandEngine } from "@flexy/ledger";
import { PgLedgerStore, type SqlPool } from "@flexy/db";
import { DeskAuth, DeskCustomers, DeskProjects, DeskSchedule, DeskWorkload, DeskTickets, DeskIdeas, DeskRoadmap, DeskCrm, DeskBills, DeskBooks, DeskCollections, DeskExpenses, DeskStatements, DeskReports, DeskUpdates, DeskTime, DeskWork, type ApiServices } from "@flexy/desk";

export function createServices(pool: SqlPool, orgId: string): { auth: DeskAuth; services: ApiServices } {
  const store = new PgLedgerStore(pool, orgId);
  const link = { store, commands: new CommandEngine(store) };
  const bills = new DeskBills(pool, orgId, link);
  const expenses = new DeskExpenses(pool, orgId, link);
  const collections = new DeskCollections(pool, orgId, link);
  return {
    auth: new DeskAuth(pool, orgId),
    services: {
      customers: new DeskCustomers(pool, orgId, link),
      tickets: new DeskTickets(pool, orgId),
      work: new DeskWork(pool, orgId),
      time: new DeskTime(pool, orgId),
      projects: new DeskProjects(pool, orgId),
      schedule: new DeskSchedule(pool, orgId),
      workload: new DeskWorkload(pool, orgId),
      updates: new DeskUpdates(pool, orgId),
      ideas: new DeskIdeas(pool, orgId),
      roadmap: new DeskRoadmap(pool, orgId),
      crm: new DeskCrm(pool, orgId),
      books: new DeskBooks(pool, orgId, link),
      bills, expenses, collections,
      reports: new DeskReports(pool, orgId),
      statements: new DeskStatements(pool, orgId, link, undefined, { bills, expenses, collections }),
    },
  };
}
