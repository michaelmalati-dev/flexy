-- B4 slice 4 (Customers): a customer's plan (decision 41).
--
--   desk_customer_plan  the dated history of a customer's plan: a name such as
--                       "Growth" and what it costs a month. The plan in force is
--                       the newest row; a row with no name says the customer has
--                       no plan from then on. A plan never changes once set: a
--                       new plan is a new row, as hourly rates are (0069), so
--                       Customers can draw how monthly subscriptions moved.
--
-- Kept in Desk, not the ledger: the ledger's party has no plan field, and the
-- money a plan brings in is what the books post to Subscriptions, which the
-- Customers screen compares it with. Team only: the restrictive
-- app.desk_scope policy shows a client session nothing.

begin;

create table desk_customer_plan (
  id             uuid primary key,
  org_id         uuid not null references organization(id),
  -- Breaks ties between two plans set at the same moment: the later one wins.
  seq            bigint generated always as identity,
  party_id       uuid not null,
  name           text check (name is null or (btrim(name) <> '' and char_length(name) <= 60)),
  monthly_minor  bigint not null check (monthly_minor between 0 and 100000000),
  currency       char(3) not null check (currency ~ '^[A-Z]{3}$'),
  set_by         uuid not null,
  created_at     timestamptz not null default now(),
  check (name is not null or monthly_minor = 0),
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (set_by, org_id) references desk_user (id, org_id)
);
create index desk_customer_plan_lookup on desk_customer_plan (org_id, party_id, created_at desc, seq desc);

create trigger desk_customer_plan_append_only before update or delete on desk_customer_plan
  for each row execute function refuse_change();
create trigger desk_customer_plan_no_truncate before truncate on desk_customer_plan
  for each statement execute function refuse_change();

grant select, insert on desk_customer_plan to flexy_app;
alter table desk_customer_plan enable row level security;
create policy org_isolation on desk_customer_plan to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_customer_plan as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
