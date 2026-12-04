-- Credit carried between tax returns (migration 0024_tax_return_carried,
-- LED-16, #36 M3). Each block raises an exception, failing the run, if the
-- guarantee does not hold. Uses its own organization.

\set org   '''00000000-0000-0000-0000-000000002400'''
\set who   '''00000000-0000-0000-0000-0000000024b1'''
\set cal   '''00000000-0000-0000-0000-0000000024b2'''
\set ent   '''00000000-0000-0000-0000-0000000024b3'''
\set ent2  '''00000000-0000-0000-0000-0000000024b4'''
\set post  '''00000000-0000-0000-0000-0000000024b5'''

insert into organization (id, name, reporting_currency) values (:org, 'Carried Credit Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Filer');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Inc', 'USD', :cal);
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent2, :org, 'US2', 'Other Inc', 'USD', :cal);
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'carried-1', repeat('c', 64), :who, '{}');

-- Returns c1..c5: c1 and c2 owed back (State), c3 owing (State), c4 owed back for City, c5 owed back for another entity.
-- n1 and n2 are later State returns.
create function pg_temp.ret(n text, ent uuid, authorities text[], due bigint) returns void language sql as $$
  insert into tax_return (id, org_id, entity_id, authorities, period_from, period_to, status, amount_due, figures, filed_by, filed_on)
  values (('00000000-0000-0000-0000-0000000024' || n)::uuid, '00000000-0000-0000-0000-000000002400', ent, authorities,
          '2026-12-01', '2026-12-31', 'filed', due, '{}', '00000000-0000-0000-0000-0000000024b1', '2026-12-31');
$$;
select pg_temp.ret('c1', :ent, array['State'], -825);
select pg_temp.ret('c2', :ent, array['State'], -100);
select pg_temp.ret('c3', :ent, array['State'], 500);
select pg_temp.ret('c4', :ent, array['City'], -300);
select pg_temp.ret('c5', :ent2, array['State'], -300);
select pg_temp.ret('d1', :ent, array['State'], 7425);
select pg_temp.ret('d2', :ent, array['State'], 0);

create function pg_temp.carry(credit text, carrier text) returns void language sql as $$
  insert into tax_return_carried (carried_return_id, return_id, org_id)
  values (('00000000-0000-0000-0000-0000000024' || credit)::uuid, ('00000000-0000-0000-0000-0000000024' || carrier)::uuid, '00000000-0000-0000-0000-000000002400');
$$;

-- C1. A credit is carried, once.
select pg_temp.carry('c1', 'd1');
do $$
begin
  perform pg_temp.carry('c1', 'd2');
  raise exception 'FAILED C1: one credit was carried into two returns';
exception when unique_violation then null;
end;
$$;

-- C2. Only a return that was owed back can be carried.
do $$
begin
  perform pg_temp.carry('c3', 'd1');
  raise exception 'FAILED C2: a return with tax to pay was carried as a credit';
exception when others then
  if sqlerrm not like 'TAX_RETURN_INVALID: only a return that was owed back%' then raise exception 'FAILED C2: %', sqlerrm; end if;
end;
$$;

-- C3. Not across authorities, and not across entities.
do $$
begin
  perform pg_temp.carry('c4', 'd1');
  raise exception 'FAILED C3: a City credit was carried into a State return';
exception when others then
  if sqlerrm not like 'TAX_RETURN_INVALID: a credit carries into a return of the same entity and authorities' then raise exception 'FAILED C3: %', sqlerrm; end if;
end;
$$;
do $$
begin
  perform pg_temp.carry('c5', 'd1');
  raise exception 'FAILED C3: another entity''s credit was carried';
exception when others then
  if sqlerrm not like 'TAX_RETURN_INVALID: a credit carries into a return of the same entity and authorities' then raise exception 'FAILED C3: %', sqlerrm; end if;
end;
$$;

-- C4. A refunded (paid) credit has nothing left to carry.
update tax_return set status = 'paid', remittance_posting_id = :post where id = '00000000-0000-0000-0000-0000000024c2';
do $$
begin
  perform pg_temp.carry('c2', 'd1');
  raise exception 'FAILED C4: a settled credit was carried';
exception when others then
  if sqlerrm not like 'TAX_RETURN_INVALID: that return is already settled%' then raise exception 'FAILED C4: %', sqlerrm; end if;
end;
$$;

-- C5. Rows are append-only, and the table can't be truncated.
do $$
begin
  delete from tax_return_carried;
  raise exception 'FAILED C5: a carried credit was deleted';
exception when others then
  if sqlerrm not like 'APPEND_ONLY%' then raise exception 'FAILED C5: %', sqlerrm; end if;
end;
$$;
do $$
begin
  truncate tax_return_carried;
  raise exception 'FAILED C5: tax_return_carried was truncated';
exception when others then
  if sqlerrm not like 'APPEND_ONLY%' then raise exception 'FAILED C5: %', sqlerrm; end if;
end;
$$;

\echo 'carried credit: once, only from a return owed back, same entity and authorities, append-only'
