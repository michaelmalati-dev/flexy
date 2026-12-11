// The Time screen's week grid and its totals (B4 slice 1), kept apart from
// the drawing so they can be tested without a browser.
//
// Rows are what the time went on, as the canvas draws them: one per work item
// (TD-n), per ticket (HELP-n), per customer for other client work, then
// meetings, admin and other internal time. Each row has a tag: Product for a
// work item or a ticket, Client work for other time for a customer, Internal
// for the rest (Michael, Dec 11, decision 4).
//
// "Where the hours went" splits the same time without overlap: product work
// (work items), support (tickets), client work, meetings, admin and other.

import type { TimeEntry } from "./api";

export type RowTag = "Product" | "Client work" | "Internal";
export type Bucket = "product" | "support" | "client" | "meetings" | "admin" | "other";

export interface GridRow {
  key: string;
  label: string;
  /** The line under the label: "TD-28 · Documents and payments". */
  keyLine: string;
  /** "TD-28", "HELP-2", the customer, "Meetings": what the timer button names. */
  short: string;
  tag: RowTag;
  bucket: Bucket;
  /** Minutes per day, Monday first. */
  days: number[];
  minutes: number;
  /** The entries in each day's cell. */
  cells: TimeEntry[][];
  /** What a new entry on this row is tied to. */
  target: { partyId: string | null; workItemId: string | null; ticketId: string | null; internalKind: TimeEntry["internalKind"]; description: string | null };
}

export function bucketOf(e: Pick<TimeEntry, "workItemId" | "ticketId" | "partyId" | "internalKind">): Bucket {
  if (e.workItemId) return "product";
  if (e.ticketId) return "support";
  if (e.partyId) return "client";
  return e.internalKind ?? "other";
}

const BUCKET_ORDER: Bucket[] = ["product", "support", "client", "meetings", "admin", "other"];

/** The row an entry belongs to, and how that row is named. */
function rowOf(e: TimeEntry): Omit<GridRow, "days" | "minutes" | "cells"> {
  const bucket = bucketOf(e);
  if (e.workItemId) {
    const key = `TD-${e.workItemNumber}`;
    return {
      key: `w:${e.workItemId}`, label: e.workItemTitle ?? key, keyLine: [key, e.projectName ?? e.companyName].filter(Boolean).join(" · "), short: key,
      tag: "Product", bucket, target: { partyId: e.partyId, workItemId: e.workItemId, ticketId: null, internalKind: null, description: null },
    };
  }
  if (e.ticketId) {
    const key = `HELP-${e.ticketNumber}`;
    return {
      key: `t:${e.ticketId}`, label: e.ticketSubject ?? key, keyLine: [key, e.companyName ?? "Support"].join(" · "), short: key,
      tag: "Product", bucket, target: { partyId: e.partyId, workItemId: null, ticketId: e.ticketId, internalKind: null, description: null },
    };
  }
  if (e.partyId) {
    const name = e.companyName ?? "Client";
    return { key: `c:${e.partyId}`, label: name, keyLine: "Client work", short: name, tag: "Client work", bucket, target: { partyId: e.partyId, workItemId: null, ticketId: null, internalKind: null, description: null } };
  }
  if (e.internalKind === "meetings") return { key: "k:meetings", label: "Meetings", keyLine: "MTG · Meetings", short: "Meetings", tag: "Internal", bucket, target: { partyId: null, workItemId: null, ticketId: null, internalKind: "meetings", description: null } };
  if (e.internalKind === "admin") return { key: "k:admin", label: "Admin", keyLine: "ADM · Admin", short: "Admin", tag: "Internal", bucket, target: { partyId: null, workItemId: null, ticketId: null, internalKind: "admin", description: null } };
  // Other internal time: one row for each thing written down, so "Partner pilot setup" is its own row.
  const what = e.description?.trim() || "";
  return {
    key: `o:${what.toLowerCase()}`, label: what || "Other internal time", keyLine: "Internal", short: what || "internal time",
    tag: "Internal", bucket, target: { partyId: null, workItemId: null, ticketId: null, internalKind: null, description: what || null },
  };
}

/** The week's rows, in the canvas's order: product, support, client work, meetings, admin, other; then by most time. */
export function gridRows(entries: readonly TimeEntry[], weekStart: string): GridRow[] {
  const byKey = new Map<string, GridRow>();
  const dayIndex = (d: string) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${weekStart}T00:00:00Z`)) / 86_400_000);
  for (const e of entries) {
    const i = dayIndex(e.workDate);
    if (i < 0 || i > 6) continue;
    const base = rowOf(e);
    const row = byKey.get(base.key) ?? { ...base, days: [0, 0, 0, 0, 0, 0, 0], minutes: 0, cells: [[], [], [], [], [], [], []] };
    row.days[i] = (row.days[i] ?? 0) + e.minutes;
    row.minutes += e.minutes;
    row.cells[i]!.push(e);
    byKey.set(base.key, row);
  }
  return [...byKey.values()].sort((a, b) => BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket) || b.minutes - a.minutes || a.label.localeCompare(b.label));
}

export interface WhereWent { product: number; support: number; client: number; meetings: number; admin: number; other: number; total: number }

/** Minutes in each part of the week, without overlap. */
export function whereWent(entries: readonly Pick<TimeEntry, "workItemId" | "ticketId" | "partyId" | "internalKind" | "minutes">[]): WhereWent {
  const w: WhereWent = { product: 0, support: 0, client: 0, meetings: 0, admin: 0, other: 0, total: 0 };
  for (const e of entries) { w[bucketOf(e)] += e.minutes; w.total += e.minutes; }
  return w;
}

/** Hours the canvas way: "2.5", "7.5", "33.5", "0.25"; whole hours without a point. */
export function hoursFigure(minutes: number): string {
  const h = Math.round((minutes / 60) * 100) / 100;
  return String(h);
}

/** A share as a whole percent; nothing over nothing is 0. */
export function pctOf(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}
