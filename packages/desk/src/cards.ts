// Suggestion cards (change request B3, B4 slice 0): what every card shares.
//
// A card is worked out on read from data Desk and the ledger already hold;
// nothing about it is stored except that a person dismissed it. Each card has:
//
//   key          what the card is and what it is about, such as
//                "duplicate-bill:<bill id>". Lower case, digits and : . _ -
//   fingerprint  a hash of the data behind the card (fingerprintOf). When
//                that data changes, so does the fingerprint.
//
// Dismissing hides the card for that person only, while its fingerprint is
// the one they dismissed (B3 rule 4). A card never changes anything itself; a
// person presses its button (B3 "What a card is"). Cards are the team's: a
// client login can neither see nor dismiss one, in the code or the database
// (migration 0072).

import { createHash } from "node:crypto";
import { appTransaction, type SqlPool } from "@flexy/db";
import { DeskAuthError, type DeskUser } from "./auth";

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };

export const CARD_KEY = /^[a-z0-9][a-z0-9:._-]{0,119}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;

/** What every card carries, whatever screen it is on. */
export interface CardBase {
  key: string;
  fingerprint: string;
}

/** The same JSON for the same data, whatever order its keys were written in. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

/** The fingerprint of the data behind a card: sha256 of its canonical JSON, in hex. */
export function fingerprintOf(data: unknown): string {
  return createHash("sha256").update(canonical(data)).digest("hex");
}

export class DeskCards {
  constructor(private readonly pool: SqlPool, private readonly orgId: string) {}

  private staff(by: DeskUser): void {
    if (by.kind !== "staff") fail("ROLE_NOT_ALLOWED", "Suggestions are for the team.");
  }

  /** The cards this person has not dismissed, or whose data changed since they did. */
  async visible<C extends CardBase>(by: DeskUser, cards: readonly C[]): Promise<C[]> {
    this.staff(by);
    if (cards.length === 0) return [];
    const dismissed = await appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      const r = await c.query(
        "select card_key, fingerprint from desk_card_dismissal where org_id = $1 and user_id = $2 and card_key = any($3::text[])",
        [this.orgId, by.id, cards.map((x) => x.key)]);
      return new Map(r.rows.map((row) => [row.card_key as string, row.fingerprint as string]));
    }, { readOnly: true });
    return cards.filter((x) => dismissed.get(x.key) !== x.fingerprint);
  }

  /** Hides a card for this person until the data behind it changes. Dismissing again replaces the earlier dismissal. */
  async dismiss(by: DeskUser, input: { key?: unknown; fingerprint?: unknown }): Promise<void> {
    this.staff(by);
    const key = typeof input.key === "string" ? input.key : "";
    const fingerprint = typeof input.fingerprint === "string" ? input.fingerprint : "";
    if (!CARD_KEY.test(key)) fail("BAD_INPUT", "That isn't a suggestion this page shows.");
    if (!FINGERPRINT.test(fingerprint)) fail("BAD_INPUT", "That suggestion has changed. Reload the page.");
    await appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query(
        `insert into desk_card_dismissal (org_id, user_id, card_key, fingerprint) values ($1, $2, $3, $4)
         on conflict (org_id, user_id, card_key) do update set fingerprint = excluded.fingerprint, dismissed_at = now()`,
        [this.orgId, by.id, key, fingerprint]);
    });
  }
}
