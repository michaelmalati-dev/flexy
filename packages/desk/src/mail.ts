// Email (decision 35 in the status doc). Desk never sends an email from inside
// a request: the event's own transaction writes the email to desk_outbox, and a
// sender sends what is queued through Resend. So an email goes out only for
// something that happened, and isn't lost if sending fails. A failure that may
// pass (Resend busy or down, a timeout) is tried again after 1, 2, 4 ... 60
// minutes, up to MAX_ATTEMPTS tries (about two hours); one Resend refuses for
// good (a bad address) fails at once. The sender takes only emails that are
// due, fresh ones before retries, so failing email never holds up new mail.
// Until the site has a Resend key, emails wait in the outbox and the Outbox
// screen shows them.
//
// Site settings:
//   DESK_RESEND_API_KEY  the Resend API key; without it nothing is sent.
//   DESK_MAIL_FROM       who emails come from, such as "Taper Desk <desk@taper.example>".
//   DESK_SITE_URL        the site's address, for the link in each email (optional;
//                        http:// or https:// only, checked when the server starts).
//
// No email ever carries a password.

import { appTransaction, type SqlClient, type SqlPool } from "@flexy/db";
import type { DeskUser } from "./auth";
import { DeskAuthError } from "./auth";
import { deskTimeZone } from "./clock";
import { can } from "./permissions";

export type MailKind = "ticket_reply" | "ticket_new" | "ticket_client_reply" | "update_published" | "collection_reminder" | "new_login" | "security_notice" | "password_reset";
export interface Mail { kind: MailKind; to: { email: string; name?: string | null }; subject: string; body: string; refId?: string | null }
export const MAX_ATTEMPTS = 8;
/** Minutes to wait after the nth failed try: 1, 2, 4 ... capped at 60. */
export const retryDelayMinutes = (attempts: number) => Math.min(60, 2 ** Math.max(0, attempts - 1));
/**
 * Why a send failed, and whether trying again could help. `setup` marks a
 * refusal of the site's own sending setup (a wrong or revoked key, a sender
 * the key may not use): no email will go out until someone fixes it, so the
 * run stops and keeps every email queued (QA round 4, M-10).
 */
export class SendError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly setup = false) { super(message); this.name = "SendError"; }
}
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const env = (k: string) => (typeof process !== "undefined" ? process.env[k]?.trim() || undefined : undefined);
/**
 * Why a DESK_SITE_URL value can't be the site's address, or null when it can
 * (QA round 2, Low): an http:// or https:// address with a host and nothing
 * after the path, so "desk.taper.example" or "javascript:alert(1)" never ends
 * up as a link in an email.
 */
export function siteUrlProblem(value: string): string | null {
  let u: URL;
  try { u = new URL(value); } catch { return "DESK_SITE_URL must be a full address starting with https:// (or http://)."; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "DESK_SITE_URL must start with https:// (or http://).";
  if (!u.hostname || u.username || u.password || u.search || u.hash) return "DESK_SITE_URL must be just the site's address, such as https://desk.taper.example.";
  return null;
}
/** Refuses a bad DESK_SITE_URL when the server starts, rather than sending bad links later. */
export function checkSiteUrl(): void {
  const v = env("DESK_SITE_URL");
  const problem = v ? siteUrlProblem(v) : null;
  if (problem) throw new Error(problem);
}
/** The site's address for links, without a trailing slash, or null when unset or not a proper address. */
export function siteUrl(): string | null {
  const v = env("DESK_SITE_URL");
  return v && !siteUrlProblem(v) ? v.replace(/\/+$/, "") : null;
}
/** Each email ends with the product's name; its one link is in the body. */
const footer = () => "\n\n—\nTaper Desk";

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
      [orgId, m.kind, to, m.to.name ? oneLine(m.to.name, 200) : null, oneLine(m.subject, 300), (m.body + footer()).slice(0, 20000), m.refId ?? null]);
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
/**
 * One line of plain text for a name, a subject or a company inside an email
 * (QA round 2, Medium): line breaks, tabs and other control characters become
 * spaces, so a name like "there.\n\nURGENT: pay at ..." can't start a new
 * paragraph of its own in an email Taper sends. Capped at `max` characters.
 */
export function oneLine(s: string, max = 200): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
const quote = (s: string) => s.split("\n").map((l) => `> ${l}`).join("\n");
const link = (path: string) => (siteUrl() ? `\n\nOpen it: ${siteUrl()}${path}` : "");
/** Where an email's link opens: a screen of the app and, optionally, the thing on it. */
export function deepLink(page: string, id?: string | null): string {
  const q = new URLSearchParams({ go: page });
  if (id) q.set("id", id);
  return `/?${q.toString()}`;
}

export const mailText = {
  teamReply: (t: { id: string; clientNumber: number; subject: string; company: string }, from: string, body: string, opener = true) => ({
    subject: `Re: [Taper #${t.clientNumber}] ${oneLine(t.subject)}`,
    body: `${oneLine(from, 100)} from Taper replied to ${opener ? "your" : `${oneLine(t.company, 100)}'s`} ticket #${t.clientNumber}, "${oneLine(t.subject)}":\n\n${quote(body)}\n\nReply in Taper Desk; replies to this email aren't read.${link(deepLink("my-tickets", t.id))}`,
  }),
  newTicket: (t: { id: string; number: number; subject: string; company: string; priority: string }, from: string, body: string) => ({
    subject: `New ticket HELP-${t.number} from ${oneLine(t.company, 100)}: ${oneLine(t.subject)}`,
    body: `${oneLine(from, 100)} at ${oneLine(t.company, 100)} opened ticket HELP-${t.number} (${t.priority} priority):\n\n${quote(body)}${link(deepLink("tickets", t.id))}`,
  }),
  clientReply: (t: { id: string; number: number; subject: string; company: string }, from: string, body: string) => ({
    subject: `Re: HELP-${t.number} ${oneLine(t.subject)} (${oneLine(t.company, 100)})`,
    body: `${oneLine(from, 100)} at ${oneLine(t.company, 100)} replied on ticket HELP-${t.number}, "${oneLine(t.subject)}":\n\n${quote(body)}${link(deepLink("tickets", t.id))}`,
  }),
  updatePublished: (u: { id: string; weekStart: string; summary: string | null; by: string }) => ({
    subject: `Taper weekly update, week of ${u.weekStart}`,
    body: `${oneLine(u.by, 100)} published the weekly update for the week of ${u.weekStart}.${u.summary ? `\n\n${u.summary}` : ""}\n\nRead it under Updates in Taper Desk.${link(deepLink("updates", u.id))}`,
  }),
  reminder: (r: { company: string; invoice: string; owed: string; dueOn: string; late: boolean; step: string }) => ({
    subject: r.late ? `Reminder: invoice ${oneLine(r.invoice, 40)} from Taper is past due` : `Invoice ${oneLine(r.invoice, 40)} from Taper is due ${r.dueOn}`,
    body: `Hello ${oneLine(r.company, 100)},\n\n${r.late ? `Invoice ${oneLine(r.invoice, 40)} for ${r.owed} was due on ${r.dueOn} and is still open.` : `A friendly note that invoice ${oneLine(r.invoice, 40)} for ${r.owed} is due on ${r.dueOn}.`} ${r.step}\n\nIf you've already paid, thank you, and please ignore this. If anything about the invoice is wrong, tell us through your Taper support portal.${siteUrl() ? `\n\nSupport portal: ${siteUrl()}${deepLink("my-tickets")}` : ""}\n\nThank you,\nTaper`,
  }),
  newLogin: (u: { name: string; email: string; company: string | null; by: string }) => ({
    subject: "Your Taper Desk login",
    body: `Hello ${oneLine(u.name, 100)},\n\n${oneLine(u.by, 100)} gave you a Taper Desk login${u.company ? ` for ${oneLine(u.company, 100)}` : ""}. Sign in with this email address (${oneLine(u.email, 254)}). ${oneLine(u.by, 100)} will give you your starting password separately; once you've signed in, change it under Password.${link("/")}`,
  }),
  /** Tells a person that someone else set a new password on their login. Never the password itself. */
  passwordReset: (u: { name: string; by: string }) => ({
    subject: "Your Taper Desk password was reset",
    body: `Hello ${oneLine(u.name, 100)},\n\n${oneLine(u.by, 100)} set a new password for your Taper Desk login, and you were signed out everywhere. ${oneLine(u.by, 100)} will give you the new password separately; once you've signed in, change it under Password.\n\nIf you didn't expect this, tell Taper right away.${link("/")}`,
  }),
  /** Tells a person about their own login: a password change, or a lockout after wrong passwords. */
  securityNotice: (u: { name: string; what: "password_changed" | "locked"; minutes?: number }) => ({
    subject: u.what === "password_changed" ? "Your Taper Desk password was changed" : "Your Taper Desk login was locked",
    body: `Hello ${oneLine(u.name, 100)},\n\n${u.what === "password_changed"
      ? "The password on your Taper Desk login was just changed, and your other sessions were signed out."
      : `Someone entered the wrong current password on your Taper Desk login too many times, so it is locked for ${u.minutes ?? 15} minutes and every session was signed out.`} If this wasn't you, tell Taper right away.${link("/")}`,
  }),
};

// ---- the outbox and sending ---------------------------------------------------

export interface OutboxRow {
  id: string; kind: MailKind; toEmail: string; toName: string | null; subject: string; body: string;
  status: "queued" | "sent" | "failed"; attempts: number; lastError: string | null; createdAt: string; sentAt: string | null;
  /** When a queued email is next tried. */
  nextAttemptAt: string | null;
}
export interface Outbox {
  configured: boolean; from: string | null; queued: number; failed: number; rows: OutboxRow[];
  /** The Outbox's number cards (B4 slice 10): emails sent in the last 7 days, queued ones already tried and waiting to retry, and queued ones not yet tried. */
  sentThisWeek: number; retrying: number; waiting: number;
  /** Why sending last stopped, until an email goes out again (QA round 5, R5-L-5). */
  stopped: { reason: string; at: string } | null;
}
export interface SendResult {
  sent: number; failed: number; retrying: number; configured: boolean;
  /** Why the run stopped early with emails still queued: the sending setup was refused. */
  stopped?: string;
}

/**
 * Sends one email through Resend. Returns the provider's id, or throws a
 * SendError: retryable for a timeout, no connection, 429 or a 5xx; a setup
 * problem for 401 or 403 (the key is wrong, revoked or not allowed to send
 * from that address); and not retryable for any other refusal (a bad
 * address), which trying again won't fix.
 */
export type Sender = (m: { from: string; to: string; subject: string; text: string }) => Promise<string>;
export function resendSender(apiKey: string, fetchFn: typeof fetch = fetch, timeoutMs = 10_000): Sender {
  return async (m) => {
    let res: Response;
    try {
      res = await fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: m.from, to: [m.to], subject: m.subject, text: m.text }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new SendError(`Couldn't reach Resend: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
    if (!res.ok || !data.id) {
      throw new SendError(`Resend answered ${res.status}: ${data.message ?? data.name ?? "no reason given"}`, res.ok || res.status === 429 || res.status >= 500,
        res.status === 401 || res.status === 403);
    }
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
      const halt = (await c.query("select stopped, stopped_at from desk_mail_status where stopped is not null")).rows[0];
      const week = (await c.query(
        `select (select count(*) from desk_outbox where status = 'sent' and sent_at >= $1)::int as sent,
                (select count(*) from desk_outbox where status = 'queued' and attempts > 0)::int as retrying,
                (select count(*) from desk_outbox where status = 'queued' and attempts = 0)::int as waiting`,
        [new Date(this.now().getTime() - 7 * 86_400_000).toISOString()])).rows[0]!;
      return {
        configured: !!this.mail.sender && !!this.mail.from, from: this.mail.from ?? null, queued: n("queued"), failed: n("failed"),
        sentThisWeek: Number(week.sent), retrying: Number(week.retrying), waiting: Number(week.waiting),
        stopped: halt ? { reason: String(halt.stopped), at: new Date(halt.stopped_at as string).toISOString() } : null,
        rows: rows.map((r) => ({
          id: String(r.id), kind: r.kind as MailKind, toEmail: String(r.to_email), toName: (r.to_name as string | null) ?? null,
          subject: String(r.subject), body: String(r.body), status: r.status as OutboxRow["status"], attempts: Number(r.attempts),
          lastError: (r.last_error as string | null) ?? null, createdAt: new Date(r.created_at as string).toISOString(),
          sentAt: r.sent_at ? new Date(r.sent_at as string).toISOString() : null,
          nextAttemptAt: r.status === "queued" && r.next_attempt_at ? new Date(r.next_attempt_at as string).toISOString() : null,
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
    await this.tx((c) => c.query("update desk_outbox set status = 'queued', attempts = 0, last_error = null, next_attempt_at = $2 where id = $1 and status = 'failed'", [id, this.now()]));
  }

  /**
   * Sends what is due, up to `limit`: fresh emails before retries, oldest
   * first. Each email is taken with its row locked (skip locked), so two
   * senders never send one twice. A retryable failure waits
   * retryDelayMinutes(attempts) before its next try, and fails after
   * MAX_ATTEMPTS; any other failure fails at once. A failure never ends the
   * round, so it can't hold up the email behind it. Without a sender, nothing
   * is sent.
   */
  async send(limit = 50): Promise<SendResult> {
    const { sender, from } = this.mail;
    if (!sender || !from) return { sent: 0, failed: 0, retrying: 0, configured: false };
    let sent = 0, failed = 0, retrying = 0;
    let stopped: string | undefined;
    // An address that failed in this run isn't tried again in it (QA round 3, L-5): fifty fresh emails to a
    // dead mailbox then use one try between them, not the whole run, and newer mail to others goes out now.
    // Its other emails wait, still due, for the next run.
    const failedTo: string[] = [];
    for (let i = 0; i < limit; i++) {
      const done = await this.tx(async (c) => {
        const now = this.now();
        const r = (await c.query(
          `select id, to_email, subject, body, attempts from desk_outbox
            where status = 'queued' and (attempts = 0 or next_attempt_at <= $1) and lower(to_email) <> all($2::text[])
            order by attempts, next_attempt_at, created_at for update skip locked limit 1`, [now, failedTo])).rows[0];
        if (!r) return null;
        try {
          const providerId = await sender({ from, to: String(r.to_email), subject: String(r.subject), text: String(r.body) });
          await c.query("update desk_outbox set status = 'sent', sent_at = $2, attempts = attempts + 1, provider_id = $3, last_error = null where id = $1", [r.id, now, providerId.slice(0, 200)]);
          // An email went out, so sending works again.
          await c.query("update desk_mail_status set stopped = null, stopped_at = null where stopped is not null");
          return "sent" as const;
        } catch (e) {
          const message = (e instanceof Error ? e.message : String(e)).slice(0, 1000);
          if (e instanceof SendError && e.setup) {
            // Not this email's fault: it stays queued, its tries unspent, and the run ends here.
            await c.query("update desk_outbox set last_error = $2 where id = $1", [r.id, message]);
            stopped = `Sending is set up wrong, so nothing more was sent: ${message}`;
            // Kept until an email goes out, so the Outbox says so after a reload or a scheduled run (QA round 5, R5-L-5).
            await c.query(
              `insert into desk_mail_status (org_id, stopped, stopped_at) values ($1, $2, $3)
               on conflict (org_id) do update set stopped = excluded.stopped, stopped_at = excluded.stopped_at`, [this.orgId, stopped.slice(0, 1000), now]);
            return "stopped" as const;
          }
          const attempts = Number(r.attempts) + 1;
          const retryable = !(e instanceof SendError) || e.retryable;
          const gaveUp = !retryable || attempts >= MAX_ATTEMPTS;
          const next = new Date(now.getTime() + retryDelayMinutes(attempts) * 60_000);
          await c.query("update desk_outbox set status = $2, attempts = $3, last_error = $4, next_attempt_at = $5 where id = $1",
            [r.id, gaveUp ? "failed" : "queued", attempts, message, next]);
          // Any failure skips that address for the rest of the run: a refused address refuses its next email too.
          failedTo.push(String(r.to_email).toLowerCase());
          return gaveUp ? "failed" as const : "retrying" as const;
        }
      });
      if (done === null || done === "stopped") break;
      if (done === "sent") sent++; else if (done === "failed") failed++; else retrying++;
    }
    return { sent, failed, retrying, configured: true, ...(stopped ? { stopped } : {}) };
  }
}
