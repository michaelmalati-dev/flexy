-- B4 slice 7 (Suppliers): a supplier's type (decision 41), such as "Hosting",
-- "Contractor" or "Software", shown in the Suppliers list.
--
--   desk_supplier_type  the dated history of a supplier's type. The type in
--                       force is the newest row; a row with no type takes it
--                       away. A row never changes once written: a new type is
--                       a new row, as customer plans (0075) and hourly rates
--                       (0069) are, so the history says who set what and when.
--
-- Kept in Desk, not the ledger: the ledger's party has no type field, and a
-- type posts nothing. Partners and owners set it with the supplier (the same
-- people who add and change suppliers). Team only: the restrictive
-- app.desk_scope policy shows a client session nothing.

begin;

create table desk_supplier_type (
  id          uuid primary key,
  org_id      uuid not null references organization(id),
  -- Breaks ties between two types set at the same moment: the later one wins.
  seq         bigint generated always as identity,
  party_id    uuid not null,
  type        text check (type is null or (btrim(type) <> '' and char_length(type) <= 40)),
  set_by      uuid not null,
  created_at  timestamptz not null default now(),
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (set_by, org_id) references desk_user (id, org_id)
);
create index desk_supplier_type_lookup on desk_supplier_type (org_id, party_id, created_at desc, seq desc);

create trigger desk_supplier_type_append_only before update or delete on desk_supplier_type
  for each row execute function refuse_change();
create trigger desk_supplier_type_no_truncate before truncate on desk_supplier_type
  for each statement execute function refuse_change();

grant select, insert on desk_supplier_type to flexy_app;
alter table desk_supplier_type enable row level security;
create policy org_isolation on desk_supplier_type to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_supplier_type as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
