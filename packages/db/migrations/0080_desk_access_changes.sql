-- B4 slice 13 (Access, "Who can do what"): a list of changes to team logins,
-- for the canvas's "Recent changes" card.
--
--   desk_access_change  one row per change to a team login, written in the
--                       same transaction as the change: a login made, its
--                       role changed (from and to), disabled, enabled, or a
--                       new password set by someone else. Append-only: rows
--                       are never changed or removed.
--
-- Only team logins are listed (client logins have their own sign-in feed on
-- Client access). Team only: the restrictive app.desk_scope policy shows a
-- client session nothing, and a client session can write nothing here.

begin;

create table desk_access_change (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references organization(id),
  user_id    uuid not null,
  by_id      uuid,
  event      text not null check (event in ('created', 'role', 'disabled', 'enabled', 'password_set')),
  from_role  text,
  to_role    text,
  created_at timestamptz not null default now(),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (by_id, org_id) references desk_user (id, org_id),
  check ((event = 'role') = (from_role is not null)),
  check (event not in ('role', 'created') or to_role is not null)
);
create index desk_access_change_recent on desk_access_change (org_id, created_at desc);

-- Only team logins are listed.
create function desk_access_change_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.user_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only changes to team logins are listed' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_access_change_check before insert on desk_access_change
  for each row execute function desk_access_change_check();

-- Append-only: no update or delete grant.
grant select, insert on desk_access_change to flexy_app;

alter table desk_access_change enable row level security;
create policy org_isolation on desk_access_change to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_access_change as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
