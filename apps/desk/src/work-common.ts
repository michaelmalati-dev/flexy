// Small things the work screens share (B4 slice 8).
import { ApiError, type Priority, type WorkKind, type WorkStatus } from "./api";
import { companyDay } from "./today";

export const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
/** The four fixed columns (decision 8). */
export const COLUMNS: { status: WorkStatus; label: string }[] = [
  { status: "todo", label: "To do" }, { status: "in_progress", label: "In progress" },
  { status: "review", label: "Review" }, { status: "done", label: "Done" },
];
export const PRIORITIES: Priority[] = ["highest", "high", "medium", "low"];
export const KINDS: WorkKind[] = ["task", "bug", "story"];
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const statusLabel = (s: string) => COLUMNS.find((c) => c.status === s)?.label ?? s;
export const day = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
export const today = () => companyDay();
export const inDays = (n: number) => companyDay(new Date(Date.now() + n * 86_400_000));
export const pts = (n: number | null) => (n === null ? "–" : `${n} ${n === 1 ? "pt" : "pts"}`);
/** Items of the given kind with no project read "Bug" as their epic. */
export const epicOf = (i: { projectName: string | null; kind: string }) => i.projectName ?? (i.kind === "bug" ? "Bug" : null);
