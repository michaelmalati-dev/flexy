-- What the database itself keeps for tax authorities and registrations
-- (migration 0044; LED-15, LED-16, CTL-6). Neither is ever removed. An
-- authority's currency is fixed once set. One registration of an entity with
-- an authority is in force on any day; one that ends the day before it
-- starts was withdrawn and is in force on none. A registration's entity,
-- authority and basis never change, and tax due on payment names the account
-- it waits in. A return filed for a registration names one of its own
-- entity's, and keeps it. Each attempt must fail with the error named beside it.

\set org    '''00000000-0000-0000-0000-0000000044a1'''
\set org2   '''00000000-0000-0000-0000-0000000044a2'''
\set cal    '''00000000-0000-0000-0000-0000000044c1'''
\set cal2   '''00000000-0000-0000-0000-0000000044c2'''
\set ent    '''00000000-0000-0000-0000-0000000044e1'''
\set ent2   '''00000000-0000-0000-0000-0000000044e2'''
\set ent3   '''00000000-0000-0000-0000-0000000044e3'''
\set pend   '''00000000-0000-0000-0000-0000000044f1'''
\set pend2  '''00000000-0000-0000-0000-0000000044f2'''
\set who    '''00000000-0000-0000-0000-0000000044d1'''
\set post   '''00000000-0000-0000-0000-0000000044d2'''
\set reg1   '''00000000-0000-0000-0000-0000000044b1'''
\set reg2   '''00000000-0000-0000-0000-0000000044b2'''
\set reg3   '''00000000-0000-0000-0000-0000000044b3'''
\set reg4   '''00000000-0000-0000-0000-0000000044b4'''
\set ret    '''00000000-0000-0000-0000-000000004401'''

insert into organization (id, name, reporting_currency) values (:org, 'Tax Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly'), (:cal2, :org2, 'Calendar', 'monthly');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id)
  values (:ent, :org, 'US', 'US Co', 'USD', :cal), (:ent3, :org, 'UK', 'UK Ltd', 'GBP', :cal), (:ent2, :org2, 'US', 'Other Co', 'USD', :cal2);
insert into account (id, org_id, code, name, account_type)
  values (:pend, :org, '2201', 'Tax not yet due', 'liability'), (:pend2, :org2, '2201', 'Tax not yet due', 'liability'),
         ('00000000-0000-0000-0000-0000000044f3', :org, '2202', 'Other tax not yet due', 'liability');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Filer');
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'remit', 'h', :who, '{"journalIds": []}');
insert into tax_authority (org_id, code, name, level, parent_code, currency)
  values (:org, 'TX', 'Texas', 'state', null, 'USD'), (:org, 'AUSTIN', 'Austin', 'city', 'TX', 'USD'), (:org2, 'TX', 'Texas', 'state', null, 'USD');
-- Carried over from before authorities were records: no level or currency yet, and a currency may be given once.
insert into tax_authority (org_id, code, name) values (:org, 'OLD', 'OLD');
update tax_authority set currency = 'USD', level = 'state' where org_id = :org and code = 'OLD';
-- Texas on the invoice to Jun 30, then on payment; Austin withdrawn, then registered from the same day.
insert into tax_registration (id, org_id, entity_id, authority, valid_from, valid_to, filing_frequency, due_on, not_yet_due_account_id) values
  (:reg1, :org, :ent, 'TX', '2026-01-01', '2026-06-30', 'monthly', 'invoice', null),
  (:reg2, :org, :ent, 'TX', '2026-07-01', null, 'quarterly', 'payment', :pend),
  (:reg3, :org, :ent, 'AUSTIN', '2026-03-01', '2026-02-28', 'monthly', 'invoice', null),
  (:reg4, :org, :ent, 'AUSTIN', '2026-03-01', null, 'monthly', 'invoice', null);
-- The same authority for another entity is another registration, and its days are its own.
insert into tax_registration (id, org_id, entity_id, authority, valid_from, due_on)
  values ('00000000-0000-0000-0000-0000000044b5', :org, :ent3, 'TX', '2026-01-01', 'invoice');
insert into tax_return (id, org_id, entity_id, registration_id, authorities, period_from, period_to, status, amount_due, figures, filed_by, filed_on)
  values (:ret, :org, :ent, :reg2, '{TX,AUSTIN}', '2026-07-01', '2026-09-30', 'filed', 0, '{}', :who, '2026-10-20');

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000044a1';
  ent uuid := '00000000-0000-0000-0000-0000000044e1';
  ent2 uuid := '00000000-0000-0000-0000-0000000044e2';
  ent3 uuid := '00000000-0000-0000-0000-0000000044e3';
  pend uuid := '00000000-0000-0000-0000-0000000044f1';
  pend2 uuid := '00000000-0000-0000-0000-0000000044f2';
  who uuid := '00000000-0000-0000-0000-0000000044d1';
  reg text := 'insert into tax_registration (id, org_id, entity_id, authority, number, valid_from, valid_to, filing_frequency, due_on, not_yet_due_account_id) values (gen_random_uuid(), %L, %L, %L, %L, %L, %L, %L, %L, %L)';
  auth text := 'insert into tax_authority (org_id, code, name, level, parent_code, currency) values (%L, %L, %L, %L, %L, %L)';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('a registration in force on a day another is', format(reg, org, ent, 'TX', null, '2026-06-01', null, 'monthly', 'invoice', null), 'P0001'),
      ('one stretched over the next', 'update tax_registration set valid_to = ''2026-07-15'' where id = ''00000000-0000-0000-0000-0000000044b1''', 'P0001'),
      ('a withdrawn one brought back over another', 'update tax_registration set valid_to = null where id = ''00000000-0000-0000-0000-0000000044b3''', 'P0001'),
      ('a change of basis', 'update tax_registration set due_on = ''invoice'', not_yet_due_account_id = null where id = ''00000000-0000-0000-0000-0000000044b2''', 'P0001'),
      ('a change of the account tax waits in', 'update tax_registration set not_yet_due_account_id = ''00000000-0000-0000-0000-0000000044f3'' where id = ''00000000-0000-0000-0000-0000000044b2''', 'P0001'),
      ('a move to another entity', format('update tax_registration set entity_id = %L where id = ''00000000-0000-0000-0000-0000000044b1''', ent3), 'P0001'),
      ('a move to another authority', 'update tax_registration set authority = ''AUSTIN'' where id = ''00000000-0000-0000-0000-0000000044b1''', 'P0001'),
      ('removing a registration', 'delete from tax_registration where id = ''00000000-0000-0000-0000-0000000044b1''', 'P0001'),
      ('tax due on payment with nowhere to wait', format(reg, org, ent3, 'AUSTIN', null, '2026-01-01', null, 'monthly', 'payment', null), '23514'),
      ('a not-yet-due account on the invoice basis', format(reg, org, ent3, 'AUSTIN', null, '2026-01-01', null, 'monthly', 'invoice', pend), '23514'),
      ('an end more than a day before the start', format(reg, org, ent3, 'AUSTIN', null, '2027-01-01', '2026-12-30', 'monthly', 'invoice', null), '23514'),
      ('a blank number', format(reg, org, ent3, 'AUSTIN', ' ', '2026-01-01', null, 'monthly', 'invoice', null), '23514'),
      ('a frequency that isn''t one', format(reg, org, ent3, 'AUSTIN', null, '2026-01-01', null, 'weekly', 'invoice', null), '23514'),
      ('another organization''s entity', format(reg, org, ent2, 'TX', null, '2026-01-01', null, 'monthly', 'invoice', null), '23503'),
      ('an authority that isn''t a record', format(reg, org, ent3, 'NOPE', null, '2026-01-01', null, 'monthly', 'invoice', null), '23503'),
      ('another organization''s not-yet-due account', format(reg, org, ent3, 'AUSTIN', null, '2026-01-01', null, 'monthly', 'payment', pend2), '23503'),
      ('a change of an authority''s currency', 'update tax_authority set currency = ''GBP'' where code = ''TX''', 'P0001'),
      ('a change of a carried-over authority''s currency once given', 'update tax_authority set currency = ''GBP'' where code = ''OLD''', 'P0001'),
      ('removing an authority', 'delete from tax_authority where code = ''OLD''', 'P0001'),
      ('a blank authority code', format(auth, org, ' ', 'Blank', 'state', null, 'USD'), '23514'),
      ('an authority with no name', format(auth, org, 'NONAME', ' ', 'state', null, 'USD'), '23514'),
      ('a level that isn''t one', format(auth, org, 'PROV', 'Province', 'province', null, 'USD'), '23514'),
      ('an authority under itself', format(auth, org, 'SELF', 'Self', 'state', 'SELF', 'USD'), '23514'),
      ('an authority under one that isn''t a record', format(auth, org, 'CHILD', 'Child', 'city', 'NOPE', 'USD'), '23503'),
      ('an authority in an unknown currency', format(auth, org, 'XYZ', 'Xyz', 'state', null, 'XYZ'), '23503'),
      ('a return filed for another entity''s registration',
        format('insert into tax_return (id, org_id, entity_id, registration_id, authorities, period_from, period_to, status, amount_due, figures, filed_by, filed_on) values (gen_random_uuid(), %L, %L, %L, ''{TX}'', ''2026-07-01'', ''2026-09-30'', ''filed'', 0, ''{}'', %L, ''2026-10-20'')',
               org, ent3, '00000000-0000-0000-0000-0000000044b2', who), '23503')
    ) as t(what, sql, state)
  loop
    got := null;
    begin
      execute attempt.sql;
    exception when others then
      got := sqlstate;
    end;
    if got is distinct from attempt.state then
      raise exception 'FAILED: % gave %, not %', attempt.what, coalesce(got, 'no error'), attempt.state;
    end if;
  end loop;
end;
$$;

-- The errors say what they refuse.
do $$
begin
  insert into tax_registration (id, org_id, entity_id, authority, valid_from, due_on)
    values (gen_random_uuid(), '00000000-0000-0000-0000-0000000044a1', '00000000-0000-0000-0000-0000000044e1', 'TX', '2026-06-30', 'invoice');
  raise exception 'FAILED: a second registration in force on Jun 30';
exception when others then
  if sqlerrm not like 'TAX_REGISTRATION_OVERLAP:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
do $$
begin
  update tax_registration set entity_id = '00000000-0000-0000-0000-0000000044e3' where id = '00000000-0000-0000-0000-0000000044b1';
  raise exception 'FAILED: a registration moved to another entity';
exception when others then
  if sqlerrm not like 'TAX_REGISTRATION_INVALID:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
-- Settling a return can't move it to another registration either: 0010's guard lets the status and remittance through, and this one the rest.
do $$
begin
  update tax_return set status = 'paid', remittance_posting_id = '00000000-0000-0000-0000-0000000044d2', registration_id = '00000000-0000-0000-0000-0000000044b1'
   where id = '00000000-0000-0000-0000-000000004401';
  raise exception 'FAILED: a filed return moved to another registration';
exception when others then
  if sqlerrm not like 'APPEND_ONLY: a filed tax return keeps the registration%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;

-- Neither table can be truncated. (Quietly: a cascade names every table it would reach.)
begin;
set local client_min_messages = warning;
do $$
declare t text;
begin
  foreach t in array array['tax_registration', 'tax_authority'] loop
    begin
      execute format('truncate %I cascade', t);
      raise exception 'FAILED: % was truncated', t;
    exception when others then
      if sqlerrm not like 'APPEND_ONLY: TRUNCATE on %' then raise exception 'FAILED: %', sqlerrm; end if;
    end;
  end loop;
end;
$$;
rollback;

-- The application role, in the other organization: it sees none of this organization's authorities or
-- registrations, can't add one for it, and changes only what a command may change.
begin;
set local role flexy_app;
set local app.org_id = '00000000-0000-0000-0000-0000000044a2';
do $$
declare
  got text;
  stmt text;
begin
  if (select count(*) from tax_registration) <> 0 or (select count(*) from tax_authority) <> 1 then
    raise exception 'FAILED: another organization''s tax setup is visible';
  end if;
  insert into tax_registration (id, org_id, entity_id, authority, valid_from, due_on)
    values (gen_random_uuid(), '00000000-0000-0000-0000-0000000044a2', '00000000-0000-0000-0000-0000000044e2', 'TX', '2026-01-01', 'invoice');
  update tax_registration set valid_to = '2026-12-31', number = 'N-1', version = 2;
  update tax_authority set name = 'Texas Comptroller', version = 2;
  foreach stmt in array array[
    'insert into tax_registration (id, org_id, entity_id, authority, valid_from, due_on) values (gen_random_uuid(), ''00000000-0000-0000-0000-0000000044a1'', ''00000000-0000-0000-0000-0000000044e1'', ''AUSTIN'', ''2030-01-01'', ''invoice'')',
    'update tax_registration set due_on = ''payment''',
    'update tax_registration set not_yet_due_account_id = null',
    'update tax_registration set entity_id = entity_id',
    'update tax_authority set code = code',
    'delete from tax_registration',
    'delete from tax_authority'] loop
    got := null;
    begin
      execute stmt;
    exception when others then got := sqlstate;
    end;
    if got is distinct from '42501' then raise exception 'FAILED: the app role ran % (%)', stmt, coalesce(got, 'no error'); end if;
  end loop;
end;
$$;
rollback;

\echo 'tax registrations: the database refused every bad row'
