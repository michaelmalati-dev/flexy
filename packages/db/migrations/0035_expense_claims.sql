-- 0035_expense_claims.sql
-- Expense claims (DOC-15). Two pieces of setup, each written only by an
-- audited command (CTL-6):
--
-- 1. An employee role names the person who signs in as that employee
--    (party_role.principal_id), or records that the employee has no login
--    (party_role.no_sign_in), so the engine can refuse them as the poster or
--    approver of an entry on their own records (CTL-4). A role that says
--    neither is unknown, and nothing of that employee's posts until someone
--    records it. Only an employee role says either, never both, and the
--    login is a principal of the same organization.
--
-- 2. Mileage rates: what a mile or kilometre driven for work is repaid at,
--    per entity, unit and currency, from a date. A rate in force is never
--    changed: a change is a new rate from a later date, so a claim keeps the
--    rate it was priced at. A rate not yet in force, which has priced
--    nothing posted, can be replaced or withdrawn by the date's next
--    revision, which says why. Every revision is kept; the latest stands,
--    and one with no rate withdraws the date.
--
-- No trigger function: the append-only guard is 0001's refuse_change(),
-- which reads no table.

begin;

alter table party_role
  add column principal_id uuid,
  add column no_sign_in boolean not null default false,
  add constraint party_role_principal_fk foreign key (org_id, principal_id) references principal (org_id, id),
  add constraint party_role_sign_in_employee check (role = 'employee' or (principal_id is null and not no_sign_in)),
  add constraint party_role_sign_in_one check (principal_id is null or not no_sign_in);

create table mileage_rate (
  org_id      uuid not null references organization(id),
  entity_id   uuid not null,
  unit        text not null check (unit in ('mi', 'km')),
  currency    char(3) not null references currency(code),
  valid_from  date not null,
  -- 1 for a date's first rate; each replacement or withdrawal is the next.
  revision    integer not null check (revision >= 1),
  -- An exact decimal, as currency rates are (LED-9). None withdraws the date's rate.
  rate        numeric(30, 12) check (rate > 0),
  -- Why a later revision replaced or withdrew the one before it (CTL-6).
  reason      text check (btrim(reason) <> ''),
  primary key (entity_id, unit, currency, valid_from, revision),
  foreign key (org_id, entity_id) references entity (org_id, id),
  check ((revision = 1) = (reason is null)),
  check (rate is not null or revision > 1)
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
