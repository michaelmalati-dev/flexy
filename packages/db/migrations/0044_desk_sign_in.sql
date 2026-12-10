-- 0044_desk_sign_in.sql
-- Taper Desk sign-in: staff logins and client portal logins, sessions, the
-- security rules, and a sign-in log. Plain Postgres only; no vendor auth.
--
-- A staff login has no party. A client login names the customer company it
-- belongs to (party), one login per person per company, and a client sees
-- only that company's records (enforced by the desk code from this column).
-- Passwords are stored only as a salted scrypt hash; a session token is
-- stored only as its SHA-256 hash, so a database read never yields a usable
-- token.

begin;

create table desk_user (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organization(id),
  kind             text not null check (kind in ('staff', 'client')),
  email            text not null check (email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  name             text not null check (btrim(name) <> ''),
  role             text not null check (role in (
                     'owner', 'partner', 'member', 'viewer',
                     'client_admin', 'client_user', 'client_viewer')),
  party_id         uuid,
  status           text not null default 'active' check (status in ('invited', 'active', 'disabled')),
  password_hash    text,
  failed_attempts  integer not null default 0 check (failed_attempts >= 0),
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  version          integer not null default 1,
  foreign key (party_id, org_id) references party (id, org_id),
  -- Staff roles belong to staff and client roles to clients, and only a
  -- client names a company.
  check ((kind = 'staff'  and party_id is null     and role in ('owner', 'partner', 'member', 'viewer'))
      or (kind = 'client' and party_id is not null and role in ('client_admin', 'client_user', 'client_viewer'))),
  -- An active login must have a password.
  check (status <> 'active' or password_hash is not null)
);

-- One login per email address in an organization, ignoring case. A person at
-- two client companies uses two addresses or is invited per company.
create unique index desk_user_email_key on desk_user (org_id, lower(email));
create unique index desk_user_id_org_key on desk_user (id, org_id);
create index desk_user_party on desk_user (party_id) where party_id is not null;

create table desk_session (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organization(id),
  user_id       uuid not null,
  token_hash    text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  foreign key (user_id, org_id) references desk_user (id, org_id),
  check (expires_at > created_at)
);
create index desk_session_user on desk_session (user_id);

-- The organization's sign-in rules (Roles and security screen). One row.
create table desk_security_policy (
  org_id                uuid primary key references organization(id),
  min_password_length   integer not null default 12 check (min_password_length between 8 and 128),
  max_failed_attempts   integer not null default 5 check (max_failed_attempts between 3 and 20),
  lockout_minutes       integer not null default 15 check (lockout_minutes between 1 and 1440),
  session_hours         integer not null default 12 check (session_hours between 1 and 720),
  client_session_hours  integer not null default 8 check (client_session_hours between 1 and 720),
  updated_at            timestamptz not null default now()
);

-- Who signed in, failed, was locked out or signed out. Append-only.
create table desk_sign_in_log (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references organization(id),
  user_id     uuid,
  email       text not null,
  event       text not null check (event in ('sign_in', 'sign_in_failed', 'locked', 'sign_out', 'password_changed')),
  reason      text,
  created_at  timestamptz not null default now()
);
create index desk_sign_in_log_org_time on desk_sign_in_log (org_id, created_at desc);

grant select, insert on desk_user, desk_session, desk_security_policy, desk_sign_in_log to flexy_app;
grant update (name, role, status, password_hash, failed_attempts, locked_until, version) on desk_user to flexy_app;
grant update (last_seen_at, revoked_at) on desk_session to flexy_app;
grant update on desk_security_policy to flexy_app;
grant delete on desk_session to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['desk_user', 'desk_session', 'desk_security_policy', 'desk_sign_in_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
