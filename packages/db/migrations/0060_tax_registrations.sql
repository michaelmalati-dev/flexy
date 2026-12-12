-- 0060_tax_registrations.sql
-- Tax authorities and registrations (LED-15, LED-16; documents design, "Tax
-- codes" and "Return periods").
--
-- 1. tax_authority: a government that taxes, by code: a country, state,
--    county, city or district, with the authority above it and the currency
--    its tax is owed in, fixed once set. A component names its authority by
--    code. An authority is never removed.
-- 2. tax_registration: one entity's registration with one authority: its
--    number, the days it is in force, how often it files, and whether its tax
--    falls due on the invoice or on payment (and, on payment, the account the
--    tax waits in until it is paid). One registration of an entity with an
--    authority is in force on any day, and its entity, authority, basis and
--    not-yet-due account never change (trigger): tax already waiting is moved
--    out of that account when paid. One that ends the day before it starts was
--    withdrawn: it was never in force. A registration is never removed.
-- 3. tax_return.registration_id: the registration a return was filed for, of
--    the return's own entity. It never changes.
--
-- The application now refuses a code that charges an authority the entity
-- isn't registered with on the tax date, on a sale or as purchase tax it
-- recovers, and takes due on payment from the registration, not the
-- component.
--
-- Existing setups keep working, and nothing posted changes:
--   - every authority a component or a tax entry names becomes a row, named
--     by its code, with no level, parent or currency yet. With no currency,
--     its tax stays in each registered entity's own currency, as all tax was;
--   - each entity is registered with each authority it posted tax entries
--     for that need a registration now (sales, and purchase tax it
--     recovered) or that it self-assessed (use tax, which it files a return
--     for), from the first day of its calendar, with no end, number or
--     filing frequency recorded: those tell a carried-over registration apart.
--     Its documents still correct, void and settle, and its returns go on. An
--     authority it never charged needs a registration made first;
--   - such a registration has tax due on payment when every taxable component
--     naming its authority said so (each had its own not-yet-due account, and
--     the registration takes the first by ID), and on the invoice otherwise.
--     Where its components disagreed, a notice names the organization, the
--     authority and the codes that said payment, to register again if that
--     was the basis meant. A component's own flag is no longer read; its
--     not-yet-due account is.
-- Returns filed before this name no registration and keep their IDs.

begin;

create table tax_authority (
  org_id       uuid not null references organization(id),
  code         text not null check (btrim(code) <> ''),
  name         text not null check (btrim(name) <> ''),
  -- Unknown only for an authority carried over below.
  level        text check (level in ('country', 'state', 'county', 'city', 'district')),
  parent_code  text,
  -- Fixed once set (trigger). Unknown only for an authority carried over below.
  currency     char(3) references currency(code),
  version      integer not null default 1 check (version > 0),
  primary key (org_id, code),
  foreign key (org_id, parent_code) references tax_authority (org_id, code),
  check (parent_code is null or parent_code <> code)
);

create table tax_registration (
  id                      uuid primary key,
  org_id                  uuid not null references organization(id),
  entity_id               uuid not null,
  authority               text not null,
  number                  text check (btrim(number) <> ''),
  valid_from              date not null,
  valid_to                date,
  -- Unknown only for a registration carried over below.
  filing_frequency        text check (filing_frequency in ('monthly', 'quarterly', 'semiannual', 'annual')),
  due_on                  text not null check (due_on in ('invoice', 'payment')),
  not_yet_due_account_id  uuid,
  version                 integer not null default 1 check (version > 0),
  unique (org_id, entity_id, id),
  foreign key (org_id, entity_id) references entity (org_id, id),
  foreign key (org_id, authority) references tax_authority (org_id, code),
  foreign key (org_id, not_yet_due_account_id) references account (org_id, id),
  -- Ending the day before it starts withdraws it.
  check (valid_to is null or valid_to >= valid_from - 1),
  check ((due_on = 'payment') = (not_yet_due_account_id is not null))
);
create index tax_registration_entity_authority on tax_registration (org_id, entity_id, authority);

-- The search path is pinned so a temp table named "tax_registration" can't stand in for the real one.
create function tax_registration_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and (new.id, new.org_id, new.entity_id, new.authority, new.due_on, new.not_yet_due_account_id)
       is distinct from (old.id, old.org_id, old.entity_id, old.authority, old.due_on, old.not_yet_due_account_id) then
    raise exception 'TAX_REGISTRATION_INVALID: a registration''s entity, authority, basis and not-yet-due account never change; end it and register again';
  end if;
  -- Two registrations of one entity with one authority are written one at a time, so neither misses the other.
  perform pg_advisory_xact_lock(hashtextextended('flexy:tax_registration:' || new.entity_id::text || ':' || new.authority, 0));
  -- One in force on any day. A withdrawn one, which ends before it starts, is in force on none.
  if (new.valid_to is null or new.valid_to >= new.valid_from) and exists (
       select 1 from public.tax_registration r
        where r.org_id = new.org_id and r.entity_id = new.entity_id and r.authority = new.authority and r.id <> new.id
          and (r.valid_to is null or r.valid_to >= r.valid_from)
          and r.valid_from <= coalesce(new.valid_to, 'infinity'::date) and new.valid_from <= coalesce(r.valid_to, 'infinity'::date)) then
    raise exception 'TAX_REGISTRATION_OVERLAP: the entity is already registered with % on one of those days', new.authority;
  end if;
  return new;
end;
$$;
create trigger tax_registration_guard before insert or update on tax_registration
  for each row execute function tax_registration_guard();
create trigger tax_registration_no_delete before delete on tax_registration
  for each row execute function refuse_change();
create trigger tax_registration_no_truncate before truncate on tax_registration
  for each statement execute function refuse_change();

-- Reads no table; pinned like every function.
create function tax_authority_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.currency is not null and new.currency is distinct from old.currency then
    raise exception 'TAX_AUTHORITY_INVALID: an authority''s currency is fixed once set';
  end if;
  return new;
end;
$$;
create trigger tax_authority_guard before update on tax_authority
  for each row execute function tax_authority_guard();
create trigger tax_authority_no_delete before delete on tax_authority
  for each row execute function refuse_change();
create trigger tax_authority_no_truncate before truncate on tax_authority
  for each statement execute function refuse_change();

alter table tax_return add column registration_id uuid;
alter table tax_return add constraint tax_return_registration_fk
  foreign key (org_id, entity_id, registration_id) references tax_registration (org_id, entity_id, id);

-- Reads no table; pinned like every function. 0010's guard keeps the rest of a filed return as filed.
create function tax_return_registration_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.registration_id is distinct from old.registration_id then
    raise exception 'APPEND_ONLY: a filed tax return keeps the registration it was filed for';
  end if;
  return new;
end;
$$;
create trigger tax_return_registration_guard before update on tax_return
  for each row execute function tax_return_registration_guard();

grant select, insert on tax_authority, tax_registration to flexy_app;
grant update (name, level, parent_code, currency, version) on tax_authority to flexy_app;
grant update (number, valid_from, valid_to, filing_frequency, version) on tax_registration to flexy_app;

do $$
declare t text;
begin
  foreach t in array array['tax_authority', 'tax_registration'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

-- Authorities named before they were records.
insert into tax_authority (org_id, code, name)
select distinct named.org_id, named.code, named.code
  from (select t.org_id, c.value ->> 'authority' as code
          from tax_code t cross join lateral jsonb_array_elements(case when jsonb_typeof(t.components) = 'array' then t.components else '[]'::jsonb end) c
        union
        select x.org_id, x.authority from tax_entry x where x.authority is not null) named
 where named.code is not null and btrim(named.code) <> '';

-- Each taxable component's authority, flag and not-yet-due account, as the codes say now.
create temporary table carried_components on commit drop as
select t.org_id, t.code, c.value ->> 'authority' as authority, c.value ->> 'dueOn' as due_on, c.value ->> 'notYetDueAccountId' as pending
  from public.tax_code t cross join lateral jsonb_array_elements(case when jsonb_typeof(t.components) = 'array' then t.components else '[]'::jsonb end) c
 where t.kind = 'taxable' and c.value ->> 'authority' is not null and btrim(c.value ->> 'authority') <> '';

-- Registrations for what posted before, each on the basis its components said (self-assessed tax only: the invoice).
with basis as (
  select org_id, authority, bool_and(due_on is not distinct from 'payment' and pending is not null) as on_payment, min(pending) as pending
    from carried_components
   group by org_id, authority
),
pairs as (
  select distinct x.org_id, x.entity_id, x.authority from public.tax_entry x
   where x.authority is not null and btrim(x.authority) <> ''
     and (x.direction in ('sales', 'self_assessed_output', 'self_assessed_input') or (x.direction = 'purchase' and x.tax <> 0))
)
insert into tax_registration (id, org_id, entity_id, authority, valid_from, due_on, not_yet_due_account_id)
select gen_random_uuid(), p.org_id, p.entity_id, p.authority,
       coalesce((select min(fp.start_date) from public.fiscal_period fp join public.entity e on e.fiscal_calendar_id = fp.calendar_id where e.id = p.entity_id),
                date '1900-01-01'),
       case when b.on_payment then 'payment' else 'invoice' end,
       case when b.on_payment then b.pending::uuid end
  from pairs p left join basis b on b.org_id = p.org_id and b.authority = p.authority;

-- Where an authority's components disagreed, it was carried over on the invoice basis: say so, with the codes that said payment.
do $$
declare r record;
begin
  for r in
    select c.org_id, c.authority, string_agg(distinct c.code, ', ' order by c.code) filter (where c.due_on is not distinct from 'payment') as codes
      from carried_components c
     where exists (select 1 from public.tax_registration g where g.org_id = c.org_id and g.authority = c.authority)
     group by c.org_id, c.authority
    having bool_or(c.due_on is not distinct from 'payment') and not bool_and(c.due_on is not distinct from 'payment' and c.pending is not null)
     order by c.org_id, c.authority
  loop
    raise notice '0060: organization %: % is carried over with its tax due on the invoice, though % said on payment; register it again on payment if that is right',
      r.org_id, r.authority, r.codes;
  end loop;
end;
$$;

commit;
