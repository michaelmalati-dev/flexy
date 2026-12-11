// The suggestion cards one screen shows (B3, B4 slice 2). The server words
// each card and decides who sees it (B3 rule 5) and which are dismissed (rule
// 4); this draws them where the screen puts them. A card's button opens the
// screen where the person acts, or sends one request as that person.

import { useEffect, useState } from "react";
import { ApiError, cardsApi, type CardAction, type ScreenCard } from "./api";
import { useGo } from "./go";
import { SuggestionCard } from "./kit";

function ActionButton({ a, primary, onDone, here, onOpen }: { a: CardAction; primary: boolean; onDone: (message: string) => void; here: string; onOpen?: (id: string) => void }) {
  const go = useGo();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cls = primary ? "primary small-btn" : "secondary small-btn";
  // A button for something on this same screen opens it here, without leaving the page.
  if ("go" in a) return <button type="button" className={cls} onClick={() => (a.go === here && a.id && onOpen ? onOpen(a.id) : go?.(a.go, a.id))}>{a.label}</button>;
  async function run(x: Extract<CardAction, { post: string }>) {
    setBusy(true); setError("");
    try { await cardsApi.act(x.post, x.body); onDone(x.done); }
    catch (e) { setError(e instanceof ApiError ? e.message : "Can't reach the server. Try again."); }
    finally { setBusy(false); }
  }
  return <>
    <button type="button" className={cls} disabled={busy} onClick={() => void run(a)}>{busy ? "Working…" : a.label}</button>
    {error && <span role="alert" className="error">{error}</span>}
  </>;
}

/**
 * Fetches and draws a screen's cards. `q` is what the screen shows (the
 * project on Schedule, the week on Timesheets); `onChanged` lets the screen
 * read its data again after a card's button changed something; `onOpen` opens
 * one thing on this screen for a button that points here.
 */
export function Suggestions({ screen, q, onChanged, onOpen, layout = "stack" }: {
  screen: string; q?: Record<string, string | undefined>; onChanged?: () => void;
  /** One under the other (most screens), or side by side where the canvas draws a row (Books). */
  layout?: "stack" | "row";
  /** Opens one thing on this screen (a bill on Bills), for a card's button that points here. */
  onOpen?: (id: string) => void;
}) {
  const [cards, setCards] = useState<ScreenCard[]>([]);
  const [done, setDone] = useState<Record<string, string>>({});
  const query = JSON.stringify(q ?? {});
  useEffect(() => {
    let live = true;
    cardsApi.forScreen(screen, JSON.parse(query) as Record<string, string | undefined>)
      .then((r) => { if (live) setCards(r.cards); }, () => { if (live) setCards([]); });
    return () => { live = false; };
  }, [screen, query]);
  if (!cards.length) return null;
  return (
    <div className={layout === "row" ? "suggestions row" : "suggestions"} data-testid={`suggestions-${screen}`}>
      {cards.map((c) => (
        <div key={c.key} className={c.phoneOnly ? "phone-only" : undefined}>
          <SuggestionCard card={c} title={c.title} body={done[c.key] ?? c.body} because={c.because}
            onDismissed={() => setCards((l) => l.filter((x) => x.key !== c.key))}
            actions={done[c.key] ? null : c.actions.map((a, i) => (
              <ActionButton key={a.label} a={a} primary={i === 0} here={screen} {...(onOpen ? { onOpen } : {})} onDone={(m) => { setDone((d) => ({ ...d, [c.key]: m })); onChanged?.(); }} />
            ))} />
        </div>
      ))}
    </div>
  );
}
