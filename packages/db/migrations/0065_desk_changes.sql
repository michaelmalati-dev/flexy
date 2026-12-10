-- QA round 2, Lows (approvals and logins).
--
--   desk_change     who changed a bill, an expense or an idea, and how:
--                   edited, a receipt set or replaced (with the old and new
--                   reference), or resubmitted. Append only. Whoever changed
--                   an item can't approve or decide it, as whoever entered it
--                   can't (round 1 H1, round 2 receipts and ideas).
--   disabled_by     who disabled a login, so a client admin can't turn back
--                   on (or reset the password of) a login the team disabled.

begin;

create table desk_change (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organization(id),
  subject_kind  text not null check (subject_kind in ('bill', 'expense', 'idea')),
  subject_id    uuid not null,
  actor_id      uuid not null,
  what          text not null check (what in ('edited', 'receipt', 'resubmitted')),
  detail        text check (char_length(detail) <= 1000),
  created_at    timestamptz not null default now(),
  foreign key (actor_id, org_id) references desk_user (id, org_id)
);
create index desk_change_subject on desk_change (org_id, subject_kind, subject_id);
grant select, insert on desk_change to flexy_app;
alter table desk_change enable row level security;
create policy org_isolation on desk_change to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_change as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

-- Kept as an id, as the sign-in log keeps who reset a password: a login is never deleted.
alter table desk_user add column disabled_by uuid;
grant update (disabled_by) on desk_user to flexy_app;

commit;
