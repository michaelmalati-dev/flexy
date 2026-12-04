-- 0035_expense_claims.sql
-- Expense claims (DOC-15). Two pieces of setup, each written only by an
-- audited command (CTL-6):
--
-- 1. An employee role may name the person who signs in as that employee
--    (party_role.principal_id), so the engine can refuse them as the poster
--    or approver of an entry to their own claims (CTL-4). Only an employee
--    role names one, and it is a principal of the same organization.
--
-- 2. Mileage rates: what a mile or kilometre driven for work is repaid at,
--    per entity, unit and currency, from a date. A rate is never changed or
--    removed: a change is a new rate from a later date, so a claim keeps the
--    rate it was priced at.
--
-- No trigger function: the append-only guard is 0001's refuse_change(),
-- which reads no table.

begin;

alter table party_role
  add column principal_id uuid,
  add constraint party_role_principal_fk foreign key (org_id, principal_id) references principal (org_id, id),
  add constraint party_role_principal_employee check (principal_id is null or role = 'employee');

create table mileage_rate (
  org_id      uuid not null references organization(id),
  entity_id   uuid not null,
  unit        text not null check (unit in ('mi', 'km')),
  currency    char(3) not null references currency(code),
  -- An exact decimal, as currency rates are (LED-9).
  rate        numeric(30, 12) not null check (rate > 0),
  valid_from  date not null,
  primary key (entity_id, unit, currency, valid_from),
  foreign key (org_id, entity_id) references entity (org_id, id)
);

create trigger mileage_rate_append_only before update or delete on mileage_rate
  for each row execute function refuse_change();
create trigger mileage_rate_no_truncate before truncate on mileage_rate
  for each statement execute function refuse_change();

grant select, insert on mileage_rate to flexy_app;

alter table mileage_rate enable row level security;
create policy org_isolation on mileage_rate to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
