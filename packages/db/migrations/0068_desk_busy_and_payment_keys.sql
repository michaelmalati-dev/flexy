-- QA round 3, Mediums (money races).
--
--   desk_payment_key  who claimed a payment key. A key is claimed, and the
--                     claim committed, before anything posts, so two people
--                     sending the same key at the same moment can't both
--                     post (M-3): the second finds the first's claim.
--   desk_busy         a short lease on a bill or expense while a change to it
--                     is under way: a receipt swap, an approval, a pay run.
--                     Leases are taken in id order in one transaction, so of
--                     two overlapping pay runs one is refused before it posts
--                     anything (M-2), and an approval can't land in the middle
--                     of a receipt swap (M-1, L-1). A lease that outlives a
--                     crash simply expires.

begin;

create table desk_payment_key (
  org_id        uuid not null references organization(id),
  request_key   text not null check (char_length(request_key) <= 500),
  principal_id  uuid not null,
  created_at    timestamptz not null default now(),
  primary key (org_id, request_key)
);
grant select, insert on desk_payment_key to flexy_app;
alter table desk_payment_key enable row level security;
create policy org_isolation on desk_payment_key to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_payment_key as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

create table desk_busy (
  org_id      uuid not null references organization(id),
  subject_id  uuid not null,
  token       uuid not null,
  until       timestamptz not null,
  primary key (org_id, subject_id)
);
grant select, insert, update, delete on desk_busy to flexy_app;
alter table desk_busy enable row level security;
create policy org_isolation on desk_busy to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_busy as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
