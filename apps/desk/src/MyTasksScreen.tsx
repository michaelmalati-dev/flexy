import { useCallback, useEffect, useState } from "react";
import { ApiError, work, type Me, type WorkItem } from "./api";
import { Suggestions } from "./Suggestions";

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
const PRIORITY: Record<string, number> = { highest: 0, high: 1, medium: 2, low: 3 };
const WHAT: Record<string, string> = { in_progress: "In progress", review: "In review", todo: "To do" };

export function MyTasksScreen({ me }: { me: Me }) {
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [error, setError] = useState("");
  const canEdit = me.can.includes("work:edit");

  const load = useCallback(async () => {
    try { setItems((await work.list("all")).filter((i) => i.assigneeId === me.user.id && i.status !== "done")); } catch (e) { setError(message(e)); setItems([]); }
  }, [me.user.id]);
  useEffect(() => { void load(); }, [load]);

  async function set(id: string, status: "in_progress" | "done" | "todo") {
    setError("");
    try { await work.update(id, { status }); await load(); } catch (e) { setError(message(e)); }
  }
  if (items === null) return <p className="muted">Loading…</p>;
  const sorted = [...items].sort((a, b) => (PRIORITY[a.priority] ?? 9) - (PRIORITY[b.priority] ?? 9) || a.number - b.number);
  const groups = ["in_progress", "review", "todo"].map((s) => ({ s, rows: sorted.filter((i) => i.status === s) })).filter((g) => g.rows.length > 0);

  return (
    <>
      <h1>My tasks</h1>
      <p className="muted">{items.length === 0 ? "Nothing is assigned to you." : `${items.length} open${items.some((i) => i.priority === "highest" || i.priority === "high") ? `, ${items.filter((i) => i.priority === "highest" || i.priority === "high").length} high priority` : ""}`}</p>
      {error && <p role="alert" className="error">{error}</p>}
      <Suggestions screen="my-tasks" />
      {groups.map((g) => (
        <div key={g.s} className="panel">
          <h2 className="h2" style={{ marginTop: 0 }}>{WHAT[g.s]}</h2>
          {g.rows.map((i) => (
            <div key={i.id} className="my-task">
              <div>
                <strong>TD-{i.number}</strong> {i.title}
                <div className="muted small">{[i.priority, i.points ? `${i.points} points` : null, i.sprintName, i.ticketNumber ? `ticket #${i.ticketNumber}` : null].filter(Boolean).join(" · ")}</div>
              </div>
              {canEdit && (
                <div className="row">
                  {i.status === "todo" && <button className="secondary" onClick={() => set(i.id, "in_progress")}>Start</button>}
                  <button className="primary" onClick={() => set(i.id, "done")}>Done</button>
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </>
  );
}
