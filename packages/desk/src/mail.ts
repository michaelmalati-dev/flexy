// Email (decision 35 in the status doc). Desk never sends an email from inside
// a request: the event's own transaction writes the email to desk_outbox, and a
// sender sends what is queued through Resend. So an email goes out only for
// something that happened, and isn't lost if sending fails; it is tried again,
// up to MAX_ATTEMPTS times. Until the site has a Resend key, emails wait in the
// outbox and the Outbox screen shows them.
//
// Site settings:
//   DESK_RESEND_API_KEY  the Resend API key; without it nothing is sent.
//   DESK_MAIL_FROM       who emails come from, such as "Taper Desk <desk@taper.example>".
//   DESK_SITE_URL        the site's address, for the link in each email (optional).
//
// No email ever carries a password.

import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import { deskTimeZone } from "./clock";
import { can } from "./permissions";

export type MailKind = "ticket_reply" | "ticket_new" | "ticket_client_reply" | "update_published" | "collection_reminder" | "new_login" | "password_reset";
export interface Mail { kind: MailKind; to: { email: string; name?: string | null }; subject: string; body: string; refId?: string | null }
export const MAX_ATTEMPTS = 5;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const env = (k: string) => (typeof process !== "undefined" ? process.env[k]?.trim() || undefined : undefined);
/** The site's address for links, without a trailing slash, or null. */
export function siteUrl(): string | null { return env("DESK_SITE_URL")?.replace(/\/+$/, "") ?? null; }
const footer = () => `\n\n—\nTaper Desk${siteUrl() ? `\n${siteUrl()}` : ""}`;

/** Writes emails to the outbox in the caller's transaction. Addresses that aren't addresses are left out. */
export async function queueMail(c: SqlClient, orgId: string, mails: readonly Mail[]): Promise<number> {
  let n = 0;
  const seen = new Set<string>();
  for (const m of mails) {
    const to = m.to.email.trim().toLowerCase();
    if (!EMAIL.test(to) || to.length > 320) continue;
    const key = `${m.kind}|${to}|${m.refId ?? ""}`;
    if (seen.has(key)) continue; // one email per person per event
    seen.add(key);
    await c.query(
      "insert into desk_outbox (org_id, kind, to_email, to_name, subject, body, ref_id) values ($1, $2, $3, $4, $5, $6, $7)",
      [orgId, m.kind, to, m.to.name ?? null, m.subject.replace(/[\r\n\t\u2028\u2029]+/g, " ").slice(0, 300), (m.body + footer()).slice(0, 20000), m.refId ?? null]);
    n++;
  }
  return n;
}

export interface TeamMember { id: string; name: string; email: string; role: string }
/** Every active team login, read in a team transaction of its own (a client's session can't read them). */
export async function activeTeam(pool: SqlPool, orgId: string): Promise<TeamMember[]> {
  return appTransaction(pool, orgId, async (c) => {
    await c.query("select set_config('app.desk_scope', 'staff', true)");
    const { rows } = await c.query("select id, name, email, role from desk_user where kind = 'staff' and status = 'active' order by name");
    return rows.map((r) => ({ id: String(r.id), name: String(r.name), email: String(r.email), role: String(r.role) }));
  }, { readOnly: true });
}
/** Who on the team hears about client tickets: members and above (viewers only read). */
export const ticketTeam = (team: readonly TeamMember[]) => team.filter((t) => t.role !== "viewer");

// ---- what each email says ----------------------------------------------------

/** Whole dollars and cents for an email, such as "$1,250.00". */
export const dollars = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const quote = (s: string) => s.split("\n").map((l) => `> ${l}`).join("\n");
const link = (path: string) => (siteUrl() ? `\n\nOpen it: ${siteUrl()}${path}` : "");

export const mailText = {
  teamReply: (t: { clientNumber: number; subject: string; company: string }, from: string, body: string) => ({
    subject: `Re: [Taper #${t.clientNumber}] ${t.subject}`,
    body: `${from} from Taper replied to your ticket #${t.clientNumber}, "${t.subject}":\n\n${quote(body)}\n\nReply in Taper Desk; replies to this email aren't read.${link("/")}`,
  }),
  newTicket: (t: { number: number; subject: string; company: string; priority: string }, from: string, body: string) => ({
    subject: `New ticket #${t.number} from ${t.company}: ${t.subject}`,
    body: `${from} at ${t.company} opened ticket #${t.number} (${t.priority} priority):\n\n${quote(body)}${link("/")}`,
  }),
  clientReply: (t: { number: number; subject: string; company: string }, from: string, body: string) => ({
    subject: `Re: #${t.number} ${t.subject} (${t.company})`,
    body: `${from} at ${t.company} replied on ticket #${t.number}, "${t.subject}":\n\n${quote(body)}${link("/")}`,
  }),
  updatePublished: (u: { weekStart: string; summary: string | null; by: string }) => ({
    subject: `Taper weekly update, week of ${u.weekStart}`,
    body: `${u.by} published the weekly update for the week of ${u.weekStart}.${u.summary ? `\n\n${u.summary}` : ""}\n\nRead it under Updates in Taper Desk.${link("/")}`,
  }),
  reminder: (r: { company: string; invoice: string; owed: string; dueOn: string; late: boolean; step: string }) => ({
    subject: r.late ? `Reminder: invoice ${r.invoice} from Taper is past due` : `Invoice ${r.invoice} from Taper is due ${r.dueOn}`,
    body: `Hello ${r.company},\n\n${r.late ? `Invoice ${r.invoice} for ${r.owed} was due on ${r.dueOn} and is still open.` : `A friendly note that invoice ${r.invoice} for ${r.owed} is due on ${r.dueOn}.`} ${r.step}\n\nIf you've already paid, thank you, and please ignore this. If anything about the invoice is wrong, reply through your Taper support portal.\n\nThank you,\nTaper`,
  }),
  passwordReset: (u: { name: string; by: string }) => ({
    subject: "Your Taper Desk password was reset",
    body: `Hello ${u.name},\n\n${u.by} set a new password for your Taper Desk login, and you were signed out everywhere. ${u.by} will give you the new password separately; change it from the Password link once you're signed in.\n\nIf you didn't expect this, tell your Taper contact straight away.${link("/")}`,
  }),
  newLogin: (u: { name: string; email: string; company: string | null; by: string }) => ({
    subject: "Your Taper Desk login",
    body: `Hello ${u.name},\n\n${u.by} gave you a Taper Desk login${u.company ? ` for ${u.company}` : ""}. Sign in with this email address (${u.email}). ${u.by} will give you your starting password separately. Once you're signed in, change it from the Password link at the top of the page.${link("/")}`,
  }),
};

// ---- the outbox and sending ---------------------------------------------------

export interface OutboxRow {
  id: string; kind: MailKind; toEmail: string; toName: string | null; subject: string; body: string;
  status: "queued" | "sent" | "failed"; attempts: number; lastError: string | null; createdAt: string; sentAt: string | null;
}
export interface Outbox { configured: boolean; from: string | null; queued: number; failed: number; rows: OutboxRow[] }
export interface SendResult { sent: number; failed: number; retrying: number; configured: boolean }

/** Sends one email through Resend. Returns the provider's id, or throws with its message. */
export type Sender = (m: { from: string; to: string; subject: string; text: string }) => Promise<string>;
export function resendSender(apiKey: string, fetchFn: typeof fetch = fetch): Sender {
  return async (m) => {
    const res = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: m.from, to: [m.to], subject: m.subject, text: m.text }),
    });
    const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
    if (!res.ok || !data.id) throw new Error(`Resend answered ${res.status}: ${data.message ?? data.name ?? "no reason given"}`);
    return data.id;
  };
}

const fail = (code: ConstructorParameters<typeof DeskAuthError>[0], message: string): never => { throw new DeskAuthError(code, message); };

export class DeskOutbox {
  constructor(private readonly pool: SqlPool, private readonly orgId: string,
    private readonly mail: { sender?: Sender | undefined; from?: string | undefined } = {}, private readonly now: () => Date = () => new Date()) {}

  /** The site's sender, from DESK_RESEND_API_KEY and DESK_MAIL_FROM, or none. */
  static fromEnv(pool: SqlPool, orgId: string): DeskOutbox {
    const key = env("DESK_RESEND_API_KEY"), from = env("DESK_MAIL_FROM");
    return new DeskOutbox(pool, orgId, key && from ? { sender: resendSender(key), from } : {});
  }

  private tx<T>(work: (c: SqlClient) => Promise<T>, readOnly = false): Promise<T> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      await c.query("select set_config('TimeZone', $1, true)", [deskTimeZone()]);
      return work(c);
    }, { readOnly });
  }
  /** Emails hold client and team details: partners and owners see the outbox. */
  private manage(by: DeskUser): void { if (by.kind !== "staff" || !can(by, "customers:edit")) fail("ROLE_NOT_ALLOWED", "Only partners and owners see the outbox."); }

  async list(by: DeskUser, opts: { status?: unknown } = {}): Promise<Outbox> {
    this.manage(by);
    const status = opts.status === "queued" || opts.status === "sent" || opts.status === "failed" ? opts.status : null;
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `select * from desk_outbox where ($1::text is null or status = $1) order by created_at desc limit 200`, [status]);
      const counts = (await c.query("select status, count(*)::int as n from desk_outbox where status <> 'sent' group by status")).rows;
      const n = (s: string) => Number(counts.find((r) => r.status === s)?.n ?? 0);
      return {
        configured: !!this.mail.sender && !!this.mail.from, from: this.mail.from ?? null, queued: n("queued"), failed: n("failed"),
        rows: rows.map((r) => ({
          id: String(r.id), kind: r.kind as MailKind, toEmail: String(r.to_email), toName: (r.to_name as string | null) ?? null,
          subject: String(r.subject), body: String(r.body), status: r.status as OutboxRow["status"], attempts: Number(r.attempts),
          lastError: (r.last_error as string | null) ?? null, createdAt: new Date(r.created_at as string).toISOString(),
          sentAt: r.sent_at ? new Date(r.sent_at as string).toISOString() : null,
        })),
      };
    }, true);
  }

  /** "Send now" on the Outbox screen. */
  async sendNow(by: DeskUser): Promise<SendResult> {
    this.manage(by);
    return this.send();
  }

  /** Puts a failed email back in the queue for another round of tries. */
  async retry(by: DeskUser, id: unknown): Promise<void> {
    this.manage(by);
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) fail("BAD_INPUT", "That email id isn't valid.");
    await this.tx((c) => c.query("update desk_outbox set status = 'queued', attempts = 0, last_error = null where id = $1 and status = 'failed'", [id]));
  }

  /**
   * Sends what is queued, oldest first, up to `limit`. Each email is taken
   * with its row locked (skip locked), so two senders never send one twice; a
   * failure is recorded and tried again later, and after MAX_ATTEMPTS it is
   * marked failed. Without a sender, nothing is sent.
   */
  async send(limit = 50): Promise<SendResult> {
    const { sender, from } = this.mail;
    if (!sender || !from) return { sent: 0, failed: 0, retrying: 0, configured: false };
    let sent = 0, failed = 0, retrying = 0;
    // A failed email waits for the next round, but never holds up the ones behind it.
    const tried: string[] = [];
    for (let i = 0; i < limit; i++) {
      const done = await this.tx(async (c) => {
        const r = (await c.query(
          "select id, to_email, subject, body, attempts from desk_outbox where status = 'queued' and id <> all($1::uuid[]) order by created_at for update skip locked limit 1", [tried])).rows[0];
        if (!r) return null;
        tried.push(String(r.id));
        try {
          const providerId = await sender({ from, to: String(r.to_email), subject: String(r.subject), text: String(r.body) });
          await c.query("update desk_outbox set status = 'sent', sent_at = $2, attempts = attempts + 1, provider_id = $3, last_error = null where id = $1", [r.id, this.now(), providerId.slice(0, 200)]);
          return "sent" as const;
        } catch (e) {
          const attempts = Number(r.attempts) + 1;
          const message = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
          await c.query("update desk_outbox set status = $2, attempts = $3, last_error = $4 where id = $1", [r.id, attempts >= MAX_ATTEMPTS ? "failed" : "queued", attempts, message]);
          return attempts >= MAX_ATTEMPTS ? "failed" as const : "retrying" as const;
        }
      });
      if (done === null) break;
      if (done === "sent") sent++; else if (done === "failed") failed++; else retrying++; // a failure: try it again next round
    }
    return { sent, failed, retrying, configured: true };
  }
}
