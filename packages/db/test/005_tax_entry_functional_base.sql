-- A tax entry states its base in the entity's own currency (migration 0024,
-- LED-16, #36 M5). Each block raises an exception, failing the run, if the
-- guarantee does not hold. Uses its own organization.

\set org   '''00000000-0000-0000-0000-000000000024'''
\set who   '''00000000-0000-0000-0000-0000000024a1'''
\set cal   '''00000000-0000-0000-0000-0000000024c1'''
\set ent   '''00000000-0000-0000-0000-0000000024e1'''
\set post  '''00000000-0000-0000-0000-0000000024d1'''

insert into organization (id, name, reporting_currency) values (:org, 'Functional Base Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Reviewer');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'UK', 'UK Ltd', 'GBP', :cal);
insert into tax_code (org_id, code, name, kind) values (:org, 'ZERO', 'Zero-rated', 'zero_rated');
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'functional-base-1', repeat('b', 64), :who, '{}');

-- Helper: one zero-rated sales entry of -1,000.00 for the GBP entity.
create function pg_temp.add_entry(cur text, functional bigint) returns void language sql as $$
  insert into tax_entry (id, org_id, entity_id, posting_id, tax_code, direction, kind, currency, base, tax, tax_date, functional_base)
  values (gen_random_uuid(), '00000000-0000-0000-0000-000000000024', '00000000-0000-0000-0000-0000000024e1',
          '00000000-0000-0000-0000-0000000024d1', 'ZERO', 'sales', 'zero_rated', cur, -100000, 0, '2026-12-15', functional);
$$;

-- F1. A new entry must state its functional base.
do $$
begin
  perform pg_temp.add_entry('EUR', null);
  raise exception 'FAILED F1: a tax entry was written without a functional base';
exception when check_violation then
  if sqlerrm not like '%tax_entry_functional_base_stated%' then raise exception 'FAILED F1: %', sqlerrm; end if;
end;
$$;

-- F2. In the entity's own currency the functional base is the base.
do $$
begin
  perform pg_temp.add_entry('GBP', -90000);
  raise exception 'FAILED F2: a GBP entry of a GBP entity stated a functional base other than its base';
exception when others then
  if sqlerrm not like 'TAX_ENTRY_MISMATCH%' then raise exception 'FAILED F2: %', sqlerrm; end if;
end;
$$;

-- F3. The allowed rows still go in: own currency at the base, a foreign one converted.
do $$
begin
  perform pg_temp.add_entry('GBP', -100000);
  perform pg_temp.add_entry('EUR', -83330);
end;
$$;

\echo 'tax entry functional base: stated on every new row, and equal to the base in the entity''s own currency'
