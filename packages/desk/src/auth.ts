// Taper Desk sign-in. One class over the database, bound to one organization
// that comes from deployment configuration, never from a request.
//
// - A wrong password, an unknown email and a disabled login all answer
//   INVALID_CREDENTIALS, and take the same time, so the answer doesn't say
//   which accounts exist.
// - Too many wrong passwords lock the login for a while; a locked login
//   refuses even the right password.
// - A session token is 32 random bytes. Only its SHA-256 is stored.

import { createHash, randomBytes } from "node:crypto";
import { appTransaction, type SqlPool } from "@flexy/db";
import { whileBusy } from "./busy";
import { mailText, queueMail } from "./mail";
import { dummyHash, hashPassword, verifyPassword } from "./password";
import { CLIENT_ROLES, STAFF_ROLES, can, grantableRoles, type Actor, type DeskRole } from "./permissions";

export type AuthErrorCode =
  | "INVALID_CREDENTIALS" | "ACCOUNT_LOCKED" | "WEAK_PASSWORD"
  | "EMAIL_TAKEN" | "ROLE_NOT_ALLOWED" | "UNKNOWN_COMPANY" | "BAD_INPUT"
  | "NOT_FOUND" | "SELF_CHANGE" | "LAST_OWNER" | "ID_TAKEN" | "TICKET_CLOSED" | "TICKET_ESCALATED" | "SPRINT_ACTIVE" | "SPRINT_COMPLETED"
  | "TIMESHEET_LOCKED" | "TIMER_RUNNING" | "NO_TIMER" | "VERSION_STALE" | "UPDATE_PUBLISHED" | "IDEA_DECIDED" | "DEAL_CLOSED" | "DOCUMENT_STATE" | "DUPLICATE_SUSPECTED" | "NOT_CONFIGURED" | "TOO_MANY";

export class DeskAuthError extends Error {
  constructor(readonly code: AuthErrorCode, message: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "DeskAuthError";
  }
}

export interface DeskUser extends Actor {
  id: string;
  email: string;
  name: string;
  status: "invited" | "active" | "disabled";
}

export interface SecurityPolicy {
  minPasswordLength: number;
  maxFailedAttempts: number;
  lockoutMinutes: number;
  sessionHours: number;
  clientSessionHours: number;
}

/** One line of the Client access screen's "Recent sign-ins" feed (B4 slice 10). */
export interface SignInEvent {
  kind: "signed_in" | "failed" | "login_made";
  /** The person, or the address a failed attempt used. */
  who: string;
  email: string;
  companyName: string | null;
  /** For "failed": how many attempts that day. */
  count: number;
  at: string;
}
/** One change to a team login, for Access's "Recent changes" (B4 slice 13, migration 0080). */
export interface AccessChange {
  at: string; userId: string; userName: string; byId: string | null; byName: string | null;
  event: "created" | "role" | "disabled" | "enabled" | "password_set"; fromRole: string | null; toRole: string | null;
}
/** One of the separation-of-duties checks on Access's "Checks Taper ran today": how many in the last 90 days broke it (0 is a pass). */
export interface TeamCheck { kind: "bills" | "expenses" | "timesheets" | "ideas"; found: number; label: string; screen: string }

/** What the Client access screen's number cards and feed show: client logins only, worked out on read from the logins and the sign-in log. */
export interface AccessOverview {
  clientLogins: number;
  /** Logins that have never signed in. */
  neverSignedIn: number;
  /** Logins that signed in during the last 30 days, and eight weekly counts (oldest first) of those who signed in that week. */
  activeIn30: number;
  activeByWeek: number[];
  /** Failed client sign-ins in the last 30 days, and the company of the latest. */
  failed30: number;
  lastFailedCompany: string | null;
  companiesWithLogins: number;
  recent: SignInEvent[];
}

/** A login as the Access screens list it. */
export interface DeskUserRow extends DeskUser {
  companyName: string | null;
  lockedUntil: string | null;
  lastSignIn: string | null;
  /** When the login was made. */
  createdAt: string | null;
}

export interface NewDeskUser {
  email: string;
  name: string;
  role: DeskRole;
  /** Required for a client role: the customer company the login belongs to. */
  partyId?: string;
  password: string;
  /** Email the new person that they have a login (never the password), naming who added them. */
  notify?: { byName: string };
}

export interface Session {
  token: string;
  user: DeskUser;
  expiresAt: Date;
}

type Row = Record<string, unknown>;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * A person's name as Desk stores and emails it (QA round 2, Medium): one line,
 * at most 100 characters, and nothing that reads as a web address, since the
 * name is written into emails Taper sends ("Hello <name>,").
 */
export function personName(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw new DeskAuthError("BAD_INPUT", "A name is required.");
  const name = v.trim();
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) throw new DeskAuthError("BAD_INPUT", "A name is one line of text, with no line breaks.");
  if (name.length > 100) throw new DeskAuthError("BAD_INPUT", "A name can be at most 100 characters.");
  // Invisible characters that reorder or hide text (QA round 3, L-3): a name is shown in emails as written.
  if (HIDDEN.test(name)) throw new DeskAuthError("BAD_INPUT", "A name can't contain hidden formatting characters.");
  if (looksLikeWebAddress(name)) throw new DeskAuthError("BAD_INPUT", "A name can't contain a web address.");
  return name;
}

/**
 * Characters that show as nothing, or reorder or hide text (QA round 3, L-3;
 * round 4, L-4): the zero-width space and direction marks (not the zero-width
 * joiner and non-joiner, U+200C and U+200D, which emoji such as 👩‍💻 and
 * Persian and Indic names need: QA round 5, R5-L-4), the soft hyphen, the
 * combining grapheme joiner, the Mongolian vowel separator, Hangul fillers,
 * the blank Braille pattern, Khmer inherent vowels, and tag characters.
 */
// Combining marks (U+034F, U+17B4, U+17B5, U+180B to U+180D, U+180F) sit outside the class, one by one, so each is matched alone.
const HIDDEN = /[\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]|\u034f|\u17b4|\u17b5|\u180b|\u180c|\u180d|\u180f/u;

/**
 * Whether a name carries a web address (QA round 2 and 3, L-3), since names go
 * into emails: a scheme or "www.", any domain ending in a lowercase top-level
 * label ("evil.shop", "evil-pay.store", with any of the dots people use in
 * place of "."), or a bare IP address. Capitalized words joined by a dot,
 * like "St.John", aren't domains. QA round 4, L-4: a lowercase label before
 * a top-level label in any case ("evil.Shop", "evil.SHOP"), an all-capitals
 * top-level label, a punycode one ("xn--p1ai"), and an IP address straight
 * after a letter ("x1.2.3.4") count too.
 */
export function looksLikeWebAddress(name: string): boolean {
  const n = name.normalize("NFKC").replace(/[\u3002\uff0e\uff61]/g, ".");
  return /:\/\/|www\./i.test(n)
    || /[a-z0-9-]\.[a-z0-9-]+\.[a-z]{2,}/i.test(n)
    || /[A-Za-z0-9-]\.[a-z]{2,24}(?=$|[\s/:?#),;!'"])/.test(n)
    || /\.(com|net|org|io|co|us|uk|info|biz|xyz|app|dev|me|ly|ru|cn|top|site|online|link|click|ai|example)\b/i.test(n)
    || /(?:^|[^A-Za-z0-9])[a-z0-9][a-z0-9_-]*\.[A-Za-z]{2,24}(?=$|[\s/:?#),;!'"])/.test(n)
    || /[A-Za-z0-9-]\.[A-Z]{2,24}(?=$|[\s/:?#),;!'"])/.test(n)
    || /\.xn--[a-z0-9-]+/i.test(n)
    || /(?<!\d)\d{1,3}(\.\d{1,3}){3}(?!\d)/.test(n);
}

/** Mail providers anyone can sign up to: a client admin can't add people by these domains. */
const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "gmx.net", "mail.com", "yandex.com", "zoho.com", "fastmail.com"]);
/** The most logins a client admin's company may add: an hour, and a day. */
export const CLIENT_NEW_LOGINS = { hour: 5, day: 20 };

function toUser(r: Row): DeskUser {
  return {
    id: r.id as string, email: r.email as string, name: r.name as string,
    kind: r.kind as "staff" | "client", role: r.role as DeskRole,
    partyId: (r.party_id as string | null) ?? null, status: r.status as DeskUser["status"],
  };
}

export class DeskAuth {
  constructor(
    private readonly pool: SqlPool,
    private readonly orgId: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async policy(): Promise<SecurityPolicy> {
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("insert into desk_security_policy (org_id) values ($1) on conflict do nothing", [this.orgId]);
      const { rows } = await c.query("select * from desk_security_policy where org_id = $1", [this.orgId]);
      const p = rows[0]!;
      return {
        minPasswordLength: p.min_password_length as number, maxFailedAttempts: p.max_failed_attempts as number,
        lockoutMinutes: p.lockout_minutes as number, sessionHours: p.session_hours as number,
        clientSessionHours: p.client_session_hours as number,
      };
    });
  }

  /**
   * Create a login. `by` is the person creating it (null only for the very
   * first owner, made at setup). Nobody hands out a role above their own.
   */
  async createUser(input: NewDeskUser, by: Actor | null): Promise<DeskUser> {
    const email = input.email.trim();
    if (!EMAIL.test(email) || email.length > 254) throw new DeskAuthError("BAD_INPUT", "That email address is not valid.");
    const name = personName(input.name);
    const isClient = (CLIENT_ROLES as readonly string[]).includes(input.role);
    if (!isClient && !(STAFF_ROLES as readonly string[]).includes(input.role)) throw new DeskAuthError("BAD_INPUT", "Unknown role.");
    // Permission first, so a refusal for a role one may not give is never mistaken for a typo.
    if (by && !grantableRoles(by).includes(input.role)) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't give that role.");
    if (isClient && !input.partyId) throw new DeskAuthError("BAD_INPUT", "A client login belongs to a customer company.");
    if (!isClient && input.partyId) throw new DeskAuthError("BAD_INPUT", "A staff login has no customer company.");
    // A client admin adds people only to their own company.
    if (by?.kind === "client" && by.partyId !== input.partyId) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can only add people to your own company.");
    // A client admin adds only addresses at their own email domain, never a
    // free mail provider's or the team's (QA round 2, Medium). This is checked
    // before whether the address is taken, so a client admin can't learn
    // which addresses have a login elsewhere, or take one another company
    // will need, or have Taper email an address of their choosing.
    const byLogin = by as (Actor & { id?: string; email?: string }) | null;
    const ownDomain = (byLogin?.email ?? "").split("@")[1]?.toLowerCase() ?? "";
    const domain = email.split("@")[1]!.toLowerCase();
    const outside = () => new DeskAuthError("ROLE_NOT_ALLOWED", ownDomain && !FREE_MAIL.has(ownDomain)
      ? `You can add people with an @${ownDomain} address that isn't already in use. Ask Taper to add anyone else.`
      : "Ask Taper to add people to your company.");
    if (by?.kind === "client" && (!ownDomain || FREE_MAIL.has(ownDomain) || domain !== ownDomain)) throw outside();

    const policy = await this.policy();
    this.checkPassword(input.password, policy);
    const hash = await hashPassword(input.password);

    return appTransaction(this.pool, this.orgId, async (c) => {
      if (input.partyId) {
        const { rows } = await c.query(
          `select 1 from party p join party_role r on r.party_id = p.id and r.org_id = p.org_id
            where p.id = $1 and p.org_id = $2 and r.role = 'customer' and not p.archived`,
          [input.partyId, this.orgId]);
        if (rows.length === 0) throw new DeskAuthError("UNKNOWN_COMPANY", "That customer company doesn't exist.");
      }
      if (by?.kind === "client") {
        if ((await c.query("select 1 from desk_user where kind = 'staff' and lower(split_part(email, '@', 2)) = $1 limit 1", [domain])).rows.length) throw outside();
        // One company's additions are counted one at a time, so parallel requests can't slip past the limit.
        await c.query("select pg_advisory_xact_lock(hashtext($1))", [`desk-new-login:${input.partyId}`]);
        const now = this.now().getTime();
        const { rows: n } = await c.query(
          `select count(*) filter (where u.created_at > $2)::int as hour, count(*)::int as day,
                  min(u.created_at) filter (where u.created_at > $2) as hour_oldest, min(u.created_at) as day_oldest
             from desk_user u join desk_user b on b.id = u.created_by and b.org_id = u.org_id
            where u.party_id = $1 and b.kind = 'client' and u.created_at > $3`,
          [input.partyId, new Date(now - 3_600_000), new Date(now - 86_400_000)]);
        const r = n[0]!;
        // When the next one is allowed (QA round 4, L-1): Retry-After, as the other limits give.
        const waits: number[] = [];
        if (Number(r.hour) >= CLIENT_NEW_LOGINS.hour) waits.push(new Date(r.hour_oldest as string).getTime() + 3_600_000 - now);
        if (Number(r.day) >= CLIENT_NEW_LOGINS.day) waits.push(new Date(r.day_oldest as string).getTime() + 86_400_000 - now);
        if (waits.length) {
          throw new DeskAuthError("TOO_MANY", "Your company has added as many logins as it can for now. Try again later, or ask Taper.", Math.max(60, Math.ceil(Math.max(...waits) / 1000)));
        }
      }
      const taken = await c.query("select party_id from desk_user where org_id = $1 and lower(email) = lower($2)", [this.orgId, email]);
      if (taken.rows.length > 0) {
        // A client admin hears only about their own company's logins, which they can see anyway.
        if (by?.kind === "client" && taken.rows[0]!.party_id !== input.partyId) throw outside();
        throw new DeskAuthError("EMAIL_TAKEN", "That email address already has a login.");
      }
      const { rows } = await c.query(
        `insert into desk_user (org_id, kind, email, name, role, party_id, status, password_hash, created_by, created_at)
         values ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9) returning *`,
        [this.orgId, isClient ? "client" : "staff", email, name, input.role, input.partyId ?? null, hash, byLogin?.id ?? null, this.now()]);
      await this.logChange(c, { id: String(rows[0]!.id), kind: isClient ? "client" : "staff" }, byLogin?.id ?? null, "created", null, input.role);
      if (input.notify) {
        // The outbox is the team's: the email is queued in a team scope, in the same transaction (decision 35).
        const company = input.partyId ? String((await c.query("select name from party where id = $1", [input.partyId])).rows[0]?.name ?? "") || null : null;
        await c.query("select set_config('app.desk_scope', 'staff', true)");
        const m = mailText.newLogin({ name, email, company, by: input.notify.byName });
        await queueMail(c, this.orgId, [{ kind: "new_login", to: { email, name }, ...m, refId: String(rows[0]!.id) }]);
      }
      return toUser(rows[0]!);
    });
  }

  async signIn(emailInput: string, password: string): Promise<Session> {
    const email = emailInput.trim();
    const policy = await this.policy();
    // Look up and verify outside the write transaction: scrypt is slow and
    // shouldn't hold a row lock. The outcome is then written under the lock.
    const found = await appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query("select * from desk_user where org_id = $1 and lower(email) = lower($2)", [this.orgId, email]);
      return rows[0];
    }, { readOnly: true });

    const stored = (found?.password_hash as string | null | undefined) ?? null;
    const passwordOk = stored ? await verifyPassword(password, stored) : (await verifyPassword(password, await dummyHash()), false);

    type Outcome =
      | { ok: true; session: Session }
      | { ok: false; error: DeskAuthError };

    const outcome: Outcome = await appTransaction(this.pool, this.orgId, async (c): Promise<Outcome> => {
      const log = (userId: string | null, event: string, reason: string | null) =>
        c.query("insert into desk_sign_in_log (org_id, user_id, email, event, reason) values ($1, $2, $3, $4, $5)",
          [this.orgId, userId, email, event, reason]);
      const invalid = new DeskAuthError("INVALID_CREDENTIALS", "The email or password is wrong.");
      if (!found) {
        // An unknown email goes through exactly what a real login does: the same count of wrong tries, a lock set by the
        // try that reaches the limit, the same Retry-After from that moment, and tries while locked don't count or extend it.
        // So no answer, status or header says whether a login exists (QA M8). Times are this server's clock, like locked_until.
        await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`desk-sign-in:${this.orgId}:${email.toLowerCase()}`]);
        const now = this.now();
        const at = (event: string, reason: string) => c.query(
          "insert into desk_sign_in_log (org_id, user_id, email, event, reason, created_at) values ($1, null, $2, $3, $4, $5)", [this.orgId, email, event, reason, now]);
        const { rows: lk } = await c.query(
          "select max(created_at) as at from desk_sign_in_log where org_id = $1 and user_id is null and lower(email) = lower($2) and event = 'locked'", [this.orgId, email]);
        const lockedAt = lk[0]?.at ? new Date(lk[0].at as string) : null;
        const until = lockedAt ? new Date(lockedAt.getTime() + policy.lockoutMinutes * 60_000) : null;
        if (until && until > now) {
          await at("sign_in_failed", "locked");
          return { ok: false, error: new DeskAuthError("ACCOUNT_LOCKED", "Too many attempts. Try again later.", Math.ceil((until.getTime() - now.getTime()) / 1000)) };
        }
        const { rows: tries } = await c.query(
          `select count(*)::int as n from desk_sign_in_log where org_id = $1 and user_id is null and lower(email) = lower($2)
              and event = 'sign_in_failed' and reason = 'unknown_email' and ($3::timestamptz is null or created_at > $3)`, [this.orgId, email, lockedAt]);
        const attempts = Number(tries[0]!.n) + 1;
        if (attempts >= policy.maxFailedAttempts) await at("locked", `after ${attempts} wrong passwords`);
        else await at("sign_in_failed", "unknown_email");
        return { ok: false, error: invalid };
      }
      // Lock the row, and read it again: another attempt may have run meanwhile.
      const { rows } = await c.query("select * from desk_user where id = $1 for update", [found.id]);
      const u = rows[0]!;
      const now = this.now();
      const lockedUntil = u.locked_until ? new Date(u.locked_until as string) : null;
      if (lockedUntil && lockedUntil > now) {
        await log(u.id as string, "sign_in_failed", "locked");
        return { ok: false, error: new DeskAuthError("ACCOUNT_LOCKED", "Too many attempts. Try again later.", Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000)) };
      }
      // The hash may have changed since it was read (a password change).
      if (!passwordOk || u.password_hash !== stored) {
        const attempts = (u.failed_attempts as number) + 1;
        if (attempts >= policy.maxFailedAttempts) {
          const until = new Date(now.getTime() + policy.lockoutMinutes * 60_000);
          await c.query("update desk_user set failed_attempts = 0, locked_until = $2 where id = $1", [u.id, until]);
          await log(u.id as string, "locked", `after ${attempts} wrong passwords`);
        } else {
          await c.query("update desk_user set failed_attempts = $2 where id = $1", [u.id, attempts]);
          await log(u.id as string, "sign_in_failed", "wrong_password");
        }
        return { ok: false, error: invalid };
      }
      // Checked after the password, so a disabled login locks after wrong tries like any other and doesn't stand out.
      if (u.status !== "active") {
        await log(u.id as string, "sign_in_failed", "not_active");
        return { ok: false, error: invalid };
      }
      await c.query("update desk_user set failed_attempts = 0, locked_until = null where id = $1", [u.id]);
      const user = toUser(u);
      const hours = user.kind === "client" ? policy.clientSessionHours : policy.sessionHours;
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now.getTime() + hours * 3_600_000);
      await c.query(
        "insert into desk_session (org_id, user_id, token_hash, created_at, last_seen_at, expires_at) values ($1, $2, $3, $4, $4, $5)",
        [this.orgId, user.id, sha256(token), now, expiresAt]);
      await log(user.id, "sign_in", null);
      return { ok: true, session: { token, user, expiresAt } };
    });
    if (!outcome.ok) throw outcome.error;
    return outcome.session;
  }

  /** The login a session token belongs to, or null if it is unknown, expired, revoked or the login is disabled. */
  async authenticate(token: string): Promise<DeskUser | null> {
    if (!token) return null;
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(
        `select u.*, s.id as session_id from desk_session s join desk_user u on u.id = s.user_id
          where s.token_hash = $1 and s.revoked_at is null and s.expires_at > $2`,
        [sha256(token), this.now()]);
      const r = rows[0];
      if (!r || r.status !== "active") return null;
      await c.query("update desk_session set last_seen_at = $2 where id = $1", [r.session_id, this.now()]);
      return toUser(r);
    });
  }

  async signOut(token: string): Promise<void> {
    await appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(
        `update desk_session s set revoked_at = $2 from desk_user u
          where s.token_hash = $1 and s.revoked_at is null and u.id = s.user_id returning u.id, u.email`,
        [sha256(token), this.now()]);
      if (rows[0]) {
        await c.query("insert into desk_sign_in_log (org_id, user_id, email, event) values ($1, $2, $3, 'sign_out')",
          [this.orgId, rows[0].id, rows[0].email]);
      }
    });
  }

  /** Change a password, then end every session of that login except the current one. */
  /**
   * Changes the signed-in person's own password (QA round 2, Medium): a wrong
   * current password counts toward the same lockout as sign-in and is logged
   * like it. When the lockout trips, every session ends, the one asking
   * included, and the person is emailed. A change ends the other sessions and
   * emails the person too.
   */
  async changePassword(userId: string, oldPassword: string, newPassword: string, keepToken?: string): Promise<void> {
    const policy = await this.policy();
    this.checkPassword(newPassword, policy);
    const { stored } = await appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query("select password_hash from desk_user where id = $1", [userId]);
      return { stored: rows[0]?.password_hash as string | undefined };
    }, { readOnly: true });
    const ok = !!stored && await verifyPassword(oldPassword, stored);
    const hash = ok ? await hashPassword(newPassword) : null;
    const outcome = await appTransaction(this.pool, this.orgId, async (c): Promise<DeskAuthError | null> => {
      const { rows } = await c.query("select * from desk_user where id = $1 for update", [userId]);
      const u = rows[0];
      if (!u) return new DeskAuthError("INVALID_CREDENTIALS", "The current password is wrong.");
      const log = (event: string, reason: string | null) =>
        c.query("insert into desk_sign_in_log (org_id, user_id, email, event, reason) values ($1, $2, $3, $4, $5)", [this.orgId, userId, u.email, event, reason]);
      const notice = async (what: "password_changed" | "locked") => {
        await c.query("select set_config('app.desk_scope', 'staff', true)"); // the outbox is the team's
        await queueMail(c, this.orgId, [{ kind: "security_notice", to: { email: String(u.email), name: String(u.name) }, ...mailText.securityNotice({ name: String(u.name), what, minutes: policy.lockoutMinutes }), refId: userId }]);
      };
      const now = this.now();
      const lockedUntil = u.locked_until ? new Date(u.locked_until as string) : null;
      if (lockedUntil && lockedUntil > now) {
        await log("password_change_failed", "locked");
        return new DeskAuthError("ACCOUNT_LOCKED", "Too many attempts. Try again later.", Math.ceil((lockedUntil.getTime() - now.getTime()) / 1000));
      }
      // The hash may have changed since it was read (another change, or a reset).
      if (!ok || u.password_hash !== stored) {
        const attempts = (u.failed_attempts as number) + 1;
        if (attempts >= policy.maxFailedAttempts) {
          const until = new Date(now.getTime() + policy.lockoutMinutes * 60_000);
          await c.query("update desk_user set failed_attempts = 0, locked_until = $2 where id = $1", [userId, until]);
          await c.query("update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null", [userId, now]);
          await log("locked", `after ${attempts} wrong current passwords on Change password`);
          await notice("locked");
          return new DeskAuthError("ACCOUNT_LOCKED", "Too many attempts. You've been signed out; try again later.", policy.lockoutMinutes * 60);
        }
        await c.query("update desk_user set failed_attempts = $2 where id = $1", [userId, attempts]);
        await log("password_change_failed", "wrong_password");
        return new DeskAuthError("INVALID_CREDENTIALS", "The current password is wrong.");
      }
      await c.query("update desk_user set password_hash = $2, failed_attempts = 0, locked_until = null, version = version + 1 where id = $1", [userId, hash]);
      await c.query(
        "update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null and ($3::text is null or token_hash <> $3)",
        [userId, now, keepToken ? sha256(keepToken) : null]);
      await log("password_changed", null);
      await notice("password_changed");
      return null;
    });
    if (outcome) throw outcome;
  }

  /** The company a client login belongs to, for the portal's header (B4 slice 11); null for the team. */
  async companyNameOf(user: Actor): Promise<string | null> {
    if (user.kind !== "client" || !user.partyId) return null;
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query("select name from party where id = $1", [user.partyId]);
      return rows[0] ? String(rows[0].name) : null;
    }, { readOnly: true });
  }

  /**
   * The logins `by` may see: everyone for a person who manages access, the own
   * company's people for a client admin, and nobody for anyone else.
   */
  async listUsers(by: Actor): Promise<DeskUserRow[]> {
    const staffWide = can(by, "access:manage");
    if (!staffWide && !can(by, "portal:manage_users")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see logins.");
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(
        `select u.*, p.name as company_name,
                (select max(l.created_at) from desk_sign_in_log l where l.user_id = u.id and l.event = 'sign_in') as last_sign_in
           from desk_user u left join party p on p.id = u.party_id and p.org_id = u.org_id
          where ($1::uuid is null or u.party_id = $1)
          order by u.kind, lower(u.name)`,
        [staffWide ? null : by.partyId]);
      const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
      return rows.map((r) => ({ ...toUser(r), companyName: (r.company_name as string | null) ?? null, lockedUntil: iso(r.locked_until), lastSignIn: iso(r.last_sign_in), createdAt: iso(r.created_at) }));
    }, { readOnly: true });
  }

  /** The Client access screen's overview. Only people who manage access see it. */
  async accessOverview(by: Actor): Promise<AccessOverview> {
    if (!can(by, "access:manage")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see logins.");
    const nowMs = this.now().getTime();
    const DAY = 86_400_000;
    return appTransaction(this.pool, this.orgId, async (c) => {
      const users = (await c.query(
        `select u.id, u.name, u.email, u.status, u.created_at, p.name as company_name, u.party_id
           from desk_user u left join party p on p.id = u.party_id and p.org_id = u.org_id where u.kind = 'client'`)).rows;
      const since = new Date(nowMs - 56 * DAY).toISOString();
      const log = (await c.query(
        `select l.user_id, l.email, l.event, l.created_at from desk_sign_in_log l
          where l.created_at >= $1 and l.event in ('sign_in', 'sign_in_failed')
            and (l.user_id in (select id from desk_user where kind = 'client')
                 or (l.user_id is null and lower(l.email) in (select lower(email) from desk_user where kind = 'client')))
          order by l.created_at desc`, [since])).rows;
      const lastIn = new Map<string, number>();
      for (const r of (await c.query(
        `select user_id, max(created_at) as at from desk_sign_in_log where event = 'sign_in' and user_id is not null group by user_id`)).rows) lastIn.set(String(r.user_id), new Date(r.at as string).getTime());
      const byId = new Map(users.map((u) => [String(u.id), u]));
      const byEmail = new Map(users.map((u) => [String(u.email).toLowerCase(), u]));
      const ms = (v: unknown) => new Date(v as string).getTime();
      const signIns = log.filter((r) => r.event === "sign_in");
      const failedAll = log.filter((r) => r.event === "sign_in_failed");
      const failed30 = failedAll.filter((r) => ms(r.created_at) >= nowMs - 30 * DAY);
      const activeByWeek = [7, 6, 5, 4, 3, 2, 1, 0].map((i) =>
        new Set(signIns.filter((r) => ms(r.created_at) > nowMs - (i + 1) * 7 * DAY && (i === 0 || ms(r.created_at) <= nowMs - i * 7 * DAY)).map((r) => String(r.user_id))).size);
      const owner = (r: Record<string, unknown>) => (r.user_id ? byId.get(String(r.user_id)) : byEmail.get(String(r.email).toLowerCase()));
      const day = (v: number) => new Date(v).toISOString().slice(0, 10);
      const events: SignInEvent[] = [];
      for (const r of signIns.slice(0, 12)) {
        const u = owner(r);
        if (u) events.push({ kind: "signed_in", who: String(u.name), email: String(u.email), companyName: (u.company_name as string | null) ?? null, count: 1, at: new Date(ms(r.created_at)).toISOString() });
      }
      const groups = new Map<string, { email: string; n: number; at: number }>();
      for (const r of failedAll) {
        const key = `${String(r.email).toLowerCase()}|${day(ms(r.created_at))}`;
        const g = groups.get(key);
        if (g) { g.n += 1; g.at = Math.max(g.at, ms(r.created_at)); } else groups.set(key, { email: String(r.email), n: 1, at: ms(r.created_at) });
      }
      for (const g of groups.values()) {
        const u = byEmail.get(g.email.toLowerCase());
        events.push({ kind: "failed", who: g.email, email: g.email, companyName: (u?.company_name as string | null) ?? null, count: g.n, at: new Date(g.at).toISOString() });
      }
      for (const u of users.filter((x) => ms(x.created_at) >= nowMs - 30 * DAY)) {
        events.push({ kind: "login_made", who: String(u.name), email: String(u.email), companyName: (u.company_name as string | null) ?? null, count: 1, at: new Date(ms(u.created_at)).toISOString() });
      }
      events.sort((a, b) => b.at.localeCompare(a.at));
      const latestFailed = failed30[0] ? owner(failed30[0]) : undefined;
      return {
        clientLogins: users.length,
        neverSignedIn: users.filter((u) => u.status !== "disabled" && !lastIn.has(String(u.id))).length,
        activeIn30: users.filter((u) => (lastIn.get(String(u.id)) ?? 0) >= nowMs - 30 * DAY).length,
        activeByWeek, failed30: failed30.length, lastFailedCompany: (latestFailed?.company_name as string | undefined) ?? null,
        companiesWithLogins: new Set(users.map((u) => String(u.party_id))).size, recent: events.slice(0, 6),
      };
    }, { readOnly: true });
  }

  /** The customer companies a login may be created for: all of them for the team, the own company for a client admin. */
  async listCompanies(by: Actor): Promise<{ id: string; name: string }[]> {
    if (!can(by, "access:manage") && !can(by, "portal:manage_users")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see companies.");
    return appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query(
        `select p.id, p.name from party p
          where p.org_id = $1 and not p.archived and ($2::uuid is null or p.id = $2)
            and exists (select 1 from party_role r where r.party_id = p.id and r.org_id = p.org_id and r.role = 'customer')
          order by lower(p.name)`,
        [this.orgId, can(by, "access:manage") ? null : by.partyId]);
      return rows.map((r) => ({ id: r.id as string, name: r.name as string }));
    }, { readOnly: true });
  }

  /** Change a login's role. Kind never changes, nobody changes their own, and the last owner stays an owner. */
  async setRole(userId: string, role: DeskRole, by: Actor, byId: string): Promise<void> {
    await this.manage(userId, by, byId, async (c, target) => {
      if (!grantableRoles(by).includes(role)) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't give that role.");
      const sameKind = (target.kind === "staff" ? STAFF_ROLES : CLIENT_ROLES) as readonly string[];
      if (!sameKind.includes(role)) throw new DeskAuthError("BAD_INPUT", "A staff login stays staff and a client login stays a client.");
      if (target.role === "owner" && role !== "owner") await this.requireOtherOwner(c, userId);
      if (target.role === role) return;
      await c.query("update desk_user set role = $2, version = version + 1 where id = $1", [userId, role]);
      await this.logChange(c, target, byId, "role", target.role, role);
      // A new role starts a new session (QA round 4, L-6), as disabling and a new password do: an open
      // browser would otherwise keep the old role's menu until it reloads.
      await c.query("update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null", [userId, this.now()]);
    });
  }

  /** Disable or re-enable a login. Disabling ends its sessions at once. */
  async setStatus(userId: string, status: "active" | "disabled", by: Actor, byId: string): Promise<void> {
    if (status === "active") {
      // A client login is switched on under a lease on its company, as archiving the company is (QA round 3, L-2).
      const partyId = await appTransaction(this.pool, this.orgId, async (c) => (await c.query("select party_id from desk_user where id = $1", [userId])).rows[0]?.party_id as string | null | undefined, { readOnly: true });
      if (partyId) {
        return whileBusy(this.pool, this.orgId, [partyId], () => this.setStatusNow(userId, status, by, byId),
          () => { throw new DeskAuthError("VERSION_STALE", "Someone is changing this login's company at the same moment. Reload, then try again."); });
      }
    }
    return this.setStatusNow(userId, status, by, byId);
  }

  private async setStatusNow(userId: string, status: "active" | "disabled", by: Actor, byId: string): Promise<void> {
    await this.manage(userId, by, byId, async (c, target) => {
      if (status === "disabled") {
        if (target.role === "owner" && target.status === "active") await this.requireOtherOwner(c, userId);
        await c.query("update desk_user set status = 'disabled', disabled_by = $2, version = version + 1 where id = $1", [userId, byId]);
        await c.query("update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null", [userId, this.now()]);
        if (target.status !== "disabled") await this.logChange(c, target, byId, "disabled");
      } else {
        if (target.partyId) {
          // A login whose company is archived stays off until the customer is restored (QA round 1).
          const p = await c.query("select archived from party where id = $1", [target.partyId]);
          if (p.rows[0]?.archived) throw new DeskAuthError("BAD_INPUT", "That login's company is archived. Restore the customer first.");
        }
        const wasOff = target.status !== "active";
        await c.query("update desk_user set status = 'active', disabled_by = null, failed_attempts = 0, locked_until = null, version = version + 1 where id = $1", [userId]);
        if (wasOff) await this.logChange(c, target, byId, "enabled");
      }
    });
  }

  /**
   * Set a new password for someone else (a forgotten one). The person is told it
   * out of band and changes it themselves. All their sessions end, and a lockout clears.
   */
  async resetPassword(userId: string, newPassword: string, by: Actor, byId: string): Promise<void> {
    this.checkPassword(newPassword, await this.policy());
    const hash = await hashPassword(newPassword);
    await this.manage(userId, by, byId, async (c, target) => {
      await c.query("update desk_user set password_hash = $2, failed_attempts = 0, locked_until = null, version = version + 1 where id = $1", [userId, hash]);
      await c.query("update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null", [userId, this.now()]);
      await this.logChange(c, target, byId, "password_set");
      await c.query("insert into desk_sign_in_log (org_id, user_id, email, event, reason) values ($1, $2, $3, 'password_changed', $4)",
        [this.orgId, userId, target.email, `reset by ${byId}`]);
      // Tell the person, so a reset they didn't ask for doesn't go unnoticed. Never the password.
      const byName = String((await c.query("select name from desk_user where id = $1", [byId])).rows[0]?.name ?? "Someone");
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      const m = mailText.passwordReset({ name: target.name, by: byName });
      await queueMail(c, this.orgId, [{ kind: "password_reset", to: { email: target.email, name: target.name }, ...m, refId: userId }]);
    });
  }

  /** Disable a login and end its sessions at once. */
  async disableUser(userId: string, by: Actor, byId: string): Promise<void> {
    await this.setStatus(userId, "disabled", by, byId);
  }

  /** Change the organization's sign-in rules. Only a person who manages access. */
  async updatePolicy(patch: Partial<SecurityPolicy>, by: Actor): Promise<SecurityPolicy> {
    if (!can(by, "access:manage")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change the security rules.");
    const limits: Record<keyof SecurityPolicy, [string, number, number]> = {
      minPasswordLength: ["min_password_length", 8, 128], maxFailedAttempts: ["max_failed_attempts", 3, 20],
      lockoutMinutes: ["lockout_minutes", 1, 1440], sessionHours: ["session_hours", 1, 720], clientSessionHours: ["client_session_hours", 1, 720],
    };
    const sets: string[] = [];
    const values: unknown[] = [this.orgId];
    for (const [key, value] of Object.entries(patch)) {
      const limit = limits[key as keyof SecurityPolicy];
      if (!limit) throw new DeskAuthError("BAD_INPUT", `Unknown setting ${key}.`);
      if (!Number.isInteger(value) || (value as number) < limit[1] || (value as number) > limit[2]) {
        throw new DeskAuthError("BAD_INPUT", `${key} must be a whole number from ${limit[1]} to ${limit[2]}.`);
      }
      values.push(value);
      sets.push(`${limit[0]} = $${values.length}`);
    }
    await this.policy();
    if (sets.length > 0) {
      await appTransaction(this.pool, this.orgId, (c) =>
        c.query(`update desk_security_policy set ${sets.join(", ")}, updated_at = now() where org_id = $1`, values));
    }
    return this.policy();
  }

  /**
   * Runs `work` on a login `by` may manage, under a lock on its row. A person
   * manages everyone when they hold access:manage, and a client admin manages
   * the own company's logins. Nobody manages themselves here, and nobody
   * manages a login holding a role they could not hand out.
   */
  private async manage(
    userId: string, by: Actor, byId: string,
    work: (c: Parameters<Parameters<typeof appTransaction>[2]>[0], target: DeskUser) => Promise<void>,
  ): Promise<void> {
    await appTransaction(this.pool, this.orgId, async (c) => {
      // The target and every active owner are locked together, in id order (QA
      // round 2): two owners demoting or disabling each other at once then wait
      // in line instead of deadlocking, and the second sees LAST_OWNER.
      const { rows: locked } = await c.query(
        "select * from desk_user where id = $1 or (role = 'owner' and status = 'active') order by id for update", [userId]);
      const rows = locked.filter((r) => r.id === userId);
      if (!rows[0]) throw new DeskAuthError("NOT_FOUND", "No such login.");
      const target = toUser(rows[0]);
      const disabledByTeam = target.status === "disabled" && !!rows[0].disabled_by &&
        (await c.query("select 1 from desk_user where id = $1 and kind = 'staff'", [rows[0].disabled_by])).rows.length > 0;
      const manageable = (can(by, "access:manage")) ||
        (can(by, "portal:manage_users") && target.kind === "client" && target.partyId === by.partyId);
      if (!manageable) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change that login.");
      if (target.id === byId) throw new DeskAuthError("SELF_CHANGE", "You can't change your own login here.");
      if (!grantableRoles(by).includes(target.role)) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change a login with a higher role than yours.");
      // A login the team disabled stays with the team: a client admin can't turn it back on or reset it.
      if (by.kind === "client" && disabledByTeam) throw new DeskAuthError("ROLE_NOT_ALLOWED", "Taper turned this login off. Ask Taper to turn it back on.");
      await work(c, target);
    });
  }

  /** Writes one change to a team login, in the change's own transaction (migration 0080). Client logins aren't listed. */
  private async logChange(c: Parameters<Parameters<typeof appTransaction>[2]>[0], target: { id: string; kind: string }, byId: string | null, event: AccessChange["event"], fromRole: string | null = null, toRole: string | null = null): Promise<void> {
    if (target.kind !== "staff") return;
    await c.query("select set_config('app.desk_scope', 'staff', true)");
    // The person acting, when they are a login here (a script acting for setup is not). The row's actor
    // must be the login the transaction acts for (migration 0081, QA round 6 open question 1).
    await c.query("select set_config('app.desk_user', coalesce((select id::text from desk_user where id = $1::uuid), ''), true)", [byId]);
    await c.query(
      `insert into desk_access_change (org_id, user_id, by_id, event, from_role, to_role, created_at)
       values ($1, $2, nullif(current_setting('app.desk_user', true), '')::uuid, $3, $4, $5, $6)`,
      [this.orgId, target.id, event, fromRole, toRole, this.now()]);
  }

  /** The latest changes to team logins, newest first. Only people who manage access see them. */
  async accessChanges(by: Actor & { id: string }, limit = 10): Promise<AccessChange[]> {
    if (by.kind !== "staff" || !can(by, "access:manage")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see changes to logins.");
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      // Owners only, in the database too (migration 0081): the log is read as this login.
      await c.query("select set_config('app.desk_user', $1, true)", [by.id]);
      const { rows } = await c.query(
        `select a.created_at, a.user_id, u.name as user_name, a.by_id, b.name as by_name, a.event, a.from_role, a.to_role
           from desk_access_change a join desk_user u on u.id = a.user_id and u.org_id = a.org_id
           left join desk_user b on b.id = a.by_id and b.org_id = a.org_id
          order by a.created_at desc, a.id desc limit $1`, [Math.max(1, Math.min(50, limit))]);
      return rows.map((r) => ({
        at: new Date(r.created_at as string).toISOString(), userId: String(r.user_id), userName: String(r.user_name),
        byId: (r.by_id as string | null) ?? null, byName: (r.by_name as string | null) ?? null, event: r.event as AccessChange["event"],
        fromRole: (r.from_role as string | null) ?? null, toRole: (r.to_role as string | null) ?? null,
      }));
    }, { readOnly: true });
  }

  /**
   * Separation of duties over the last 90 days, read from what Desk and the
   * ledger hold: bills approved by whoever entered them, expenses approved by
   * whoever entered them or spent the money, timesheets approved by their own
   * person, and ideas decided by whoever submitted them. The rules refuse all
   * four (decisions 9, 16, 21, 22), so each should find 0.
   */
  async teamChecks(by: Actor): Promise<TeamCheck[]> {
    if (by.kind !== "staff" || !can(by, "access:manage")) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't see the access checks.");
    const since = new Date(this.now().getTime() - 90 * 86_400_000);
    return appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("select set_config('app.desk_scope', 'staff', true)");
      const own = (await c.query(
        `select coalesce(sum(case when e.document_id is null then 1 else 0 end), 0)::int as bills,
                coalesce(sum(case when e.document_id is not null then 1 else 0 end), 0)::int as expenses
           from document d
           join journal j on j.org_id = d.org_id and j.id = d.journal_ids[1]
           join posting p on p.org_id = j.org_id and p.id = j.posting_id
           left join desk_expense e on e.org_id = d.org_id and e.document_id = d.id
          where d.org_id = $1 and d.direction = 'purchase' and p.committed_at >= $2
            and (p.principal_id = d.created_by or p.principal_id = e.spender_id)`, [this.orgId, since])).rows[0]!;
      const sheets = (await c.query("select count(*)::int as n from desk_timesheet where decided_by = user_id and status = 'approved' and decided_at >= $1", [since])).rows[0]!;
      const ideas = (await c.query("select count(*)::int as n from desk_idea where decided_by = submitted_by and decided_at >= $1", [since])).rows[0]!;
      const n = (v: unknown) => Number(v ?? 0);
      return [
        { kind: "bills", found: n(own.bills), screen: "bills", label: n(own.bills) ? `${n(own.bills)} bill${n(own.bills) === 1 ? " was" : "s were"} approved by whoever entered ${n(own.bills) === 1 ? "it" : "them"} in the last 90 days` : "Nobody approved their own bill in the last 90 days" },
        { kind: "expenses", found: n(own.expenses), screen: "expenses", label: n(own.expenses) ? `${n(own.expenses)} expense${n(own.expenses) === 1 ? " was" : "s were"} approved by whoever entered or spent ${n(own.expenses) === 1 ? "it" : "them"} in the last 90 days` : "Nobody approved their own expense in the last 90 days" },
        { kind: "timesheets", found: n(sheets.n), screen: "timesheets", label: n(sheets.n) ? `${n(sheets.n)} timesheet${n(sheets.n) === 1 ? " was" : "s were"} approved by ${n(sheets.n) === 1 ? "its own person" : "their own people"} in the last 90 days` : "Nobody approved their own timesheet in the last 90 days" },
        { kind: "ideas", found: n(ideas.n), screen: "ideas", label: n(ideas.n) ? `${n(ideas.n)} idea${n(ideas.n) === 1 ? " was" : "s were"} decided by whoever submitted ${n(ideas.n) === 1 ? "it" : "them"} in the last 90 days` : "Nobody decided their own idea in the last 90 days" },
      ];
    }, { readOnly: true });
  }

  private async requireOtherOwner(c: Parameters<Parameters<typeof appTransaction>[2]>[0], userId: string): Promise<void> {
    // The owners were locked, in id order, by manage().
    const { rows } = await c.query("select id from desk_user where role = 'owner' and status = 'active' and id <> $1", [userId]);
    if (rows.length === 0) throw new DeskAuthError("LAST_OWNER", "There must be at least one active owner.");
  }

  private checkPassword(password: string, policy: SecurityPolicy): void {
    // Spaces and tabs alone aren't a password (QA round 4, L-5), however many there are.
    if (password.trim() === "") throw new DeskAuthError("WEAK_PASSWORD", "A password can't be only spaces.");
    if (password.length < policy.minPasswordLength) {
      throw new DeskAuthError("WEAK_PASSWORD", `A password needs at least ${policy.minPasswordLength} characters.`);
    }
    if (password.length > 128) throw new DeskAuthError("WEAK_PASSWORD", "A password can be at most 128 characters.");
  }
}
