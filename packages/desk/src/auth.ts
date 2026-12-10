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
import { mailText, queueMail } from "./mail";
import { dummyHash, hashPassword, verifyPassword } from "./password";
import { CLIENT_ROLES, STAFF_ROLES, can, grantableRoles, type Actor, type DeskRole } from "./permissions";

export type AuthErrorCode =
  | "INVALID_CREDENTIALS" | "ACCOUNT_LOCKED" | "WEAK_PASSWORD"
  | "EMAIL_TAKEN" | "ROLE_NOT_ALLOWED" | "UNKNOWN_COMPANY" | "BAD_INPUT"
  | "NOT_FOUND" | "SELF_CHANGE" | "LAST_OWNER" | "ID_TAKEN" | "TICKET_CLOSED" | "SPRINT_ACTIVE" | "SPRINT_COMPLETED"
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

/** A login as the Access screens list it. */
export interface DeskUserRow extends DeskUser {
  companyName: string | null;
  lockedUntil: string | null;
  lastSignIn: string | null;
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
    if (!EMAIL.test(email)) throw new DeskAuthError("BAD_INPUT", "That email address is not valid.");
    if (!input.name.trim()) throw new DeskAuthError("BAD_INPUT", "A name is required.");
    const isClient = (CLIENT_ROLES as readonly string[]).includes(input.role);
    if (!isClient && !(STAFF_ROLES as readonly string[]).includes(input.role)) throw new DeskAuthError("BAD_INPUT", "Unknown role.");
    // Permission first, so a refusal for a role one may not give is never mistaken for a typo.
    if (by && !grantableRoles(by).includes(input.role)) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't give that role.");
    if (isClient && !input.partyId) throw new DeskAuthError("BAD_INPUT", "A client login belongs to a customer company.");
    if (!isClient && input.partyId) throw new DeskAuthError("BAD_INPUT", "A staff login has no customer company.");
    // A client admin adds people only to their own company.
    if (by?.kind === "client" && by.partyId !== input.partyId) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can only add people to your own company.");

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
      const taken = await c.query("select 1 from desk_user where org_id = $1 and lower(email) = lower($2)", [this.orgId, email]);
      if (taken.rows.length > 0) throw new DeskAuthError("EMAIL_TAKEN", "That email address already has a login.");
      const { rows } = await c.query(
        `insert into desk_user (org_id, kind, email, name, role, party_id, status, password_hash)
         values ($1, $2, $3, $4, $5, $6, 'active', $7) returning *`,
        [this.orgId, isClient ? "client" : "staff", email, input.name.trim(), input.role, input.partyId ?? null, hash]);
      if (input.notify) {
        // The outbox is the team's: the email is queued in a team scope, in the same transaction (decision 35).
        const company = input.partyId ? String((await c.query("select name from party where id = $1", [input.partyId])).rows[0]?.name ?? "") || null : null;
        await c.query("select set_config('app.desk_scope', 'staff', true)");
        const m = mailText.newLogin({ name: input.name.trim(), email, company, by: input.notify.byName });
        await queueMail(c, this.orgId, [{ kind: "new_login", to: { email, name: input.name.trim() }, ...m, refId: String(rows[0]!.id) }]);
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
  async changePassword(userId: string, oldPassword: string, newPassword: string, keepToken?: string): Promise<void> {
    const policy = await this.policy();
    this.checkPassword(newPassword, policy);
    const { stored } = await appTransaction(this.pool, this.orgId, async (c) => {
      const { rows } = await c.query("select password_hash from desk_user where id = $1", [userId]);
      return { stored: rows[0]?.password_hash as string | undefined };
    }, { readOnly: true });
    if (!stored || !(await verifyPassword(oldPassword, stored))) throw new DeskAuthError("INVALID_CREDENTIALS", "The current password is wrong.");
    const hash = await hashPassword(newPassword);
    await appTransaction(this.pool, this.orgId, async (c) => {
      await c.query("update desk_user set password_hash = $2, version = version + 1 where id = $1", [userId, hash]);
      await c.query(
        "update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null and ($3::text is null or token_hash <> $3)",
        [userId, this.now(), keepToken ? sha256(keepToken) : null]);
      const { rows } = await c.query("select email from desk_user where id = $1", [userId]);
      await c.query("insert into desk_sign_in_log (org_id, user_id, email, event) values ($1, $2, $3, 'password_changed')",
        [this.orgId, userId, rows[0]!.email]);
    });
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
      return rows.map((r) => ({ ...toUser(r), companyName: (r.company_name as string | null) ?? null, lockedUntil: iso(r.locked_until), lastSignIn: iso(r.last_sign_in) }));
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
      await c.query("update desk_user set role = $2, version = version + 1 where id = $1", [userId, role]);
    });
  }

  /** Disable or re-enable a login. Disabling ends its sessions at once. */
  async setStatus(userId: string, status: "active" | "disabled", by: Actor, byId: string): Promise<void> {
    await this.manage(userId, by, byId, async (c, target) => {
      if (status === "disabled") {
        if (target.role === "owner" && target.status === "active") await this.requireOtherOwner(c, userId);
        await c.query("update desk_user set status = 'disabled', version = version + 1 where id = $1", [userId]);
        await c.query("update desk_session set revoked_at = $2 where user_id = $1 and revoked_at is null", [userId, this.now()]);
      } else {
        if (target.partyId) {
          const p = await c.query("select archived from party where id = $1", [target.partyId]);
          if (p.rows[0]?.archived) throw new DeskAuthError("BAD_INPUT", "That login's company is archived. Restore the customer first.");
        }
        await c.query("update desk_user set status = 'active', failed_attempts = 0, locked_until = null, version = version + 1 where id = $1", [userId]);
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
      const { rows } = await c.query("select * from desk_user where id = $1 for update", [userId]);
      if (!rows[0]) throw new DeskAuthError("NOT_FOUND", "No such login.");
      const target = toUser(rows[0]);
      const manageable = (can(by, "access:manage")) ||
        (can(by, "portal:manage_users") && target.kind === "client" && target.partyId === by.partyId);
      if (!manageable) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change that login.");
      if (target.id === byId) throw new DeskAuthError("SELF_CHANGE", "You can't change your own login here.");
      if (!grantableRoles(by).includes(target.role)) throw new DeskAuthError("ROLE_NOT_ALLOWED", "You can't change a login with a higher role than yours.");
      await work(c, target);
    });
  }

  private async requireOtherOwner(c: Parameters<Parameters<typeof appTransaction>[2]>[0], userId: string): Promise<void> {
    const { rows } = await c.query("select id from desk_user where role = 'owner' and status = 'active' and id <> $1 for update", [userId]);
    if (rows.length === 0) throw new DeskAuthError("LAST_OWNER", "There must be at least one active owner.");
  }

  private checkPassword(password: string, policy: SecurityPolicy): void {
    if (password.length < policy.minPasswordLength) {
      throw new DeskAuthError("WEAK_PASSWORD", `A password needs at least ${policy.minPasswordLength} characters.`);
    }
    if (password.length > 128) throw new DeskAuthError("WEAK_PASSWORD", "A password can be at most 128 characters.");
  }
}
