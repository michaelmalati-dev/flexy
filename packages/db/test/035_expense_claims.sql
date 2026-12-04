-- What the database itself keeps for expense claims (migration 0035; DOC-15,
-- CTL-4, CTL-6). Mileage rates are setup that is never changed or removed:
-- each row is a positive amount per mile or kilometre from a date, for an
-- entity of the same organization. A rate not yet in force is replaced or
-- withdrawn by the date's next revision, which says why. Only an employee
-- role says whether the employee signs in: as a person of the same
-- organization, or not at all, never both. Each attempt must fail with the
-- error named beside it.

\set org    '''00000000-0000-0000-0000-0000000035a1'''
\set org2   '''00000000-0000-0000-0000-0000000035a2'''
\set cal    '''00000000-0000-0000-0000-0000000035c1'''
\set cal2   '''00000000-0000-0000-0000-0000000035c2'''
\set ent    '''00000000-0000-0000-0000-0000000035e1'''
\set ent2   '''00000000-0000-0000-0000-0000000035e2'''
\set ann    '''00000000-0000-0000-0000-0000000035b1'''
\set bob    '''00000000-0000-0000-0000-0000000035b2'''
\set login  '''00000000-0000-0000-0000-0000000035d1'''
\set login2 '''00000000-0000-0000-0000-0000000035d2'''
\set claims '''00000000-0000-0000-0000-0000000035f1'''

insert into organization (id, name, reporting_currency) values (:org, 'Claims Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly'), (:cal2, :org2, 'Calendar', 'monthly');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id)
  values (:ent, :org, 'US', 'US Co', 'USD', :cal), (:ent2, :org2, 'US', 'Other Co', 'USD', :cal2);
insert into principal (id, org_id, kind, name) values (:login, :org, 'person', 'Ann Lee'), (:login2, :org2, 'person', 'Mallory');
insert into account (id, org_id, code, name, account_type, control_subledger)
  values (:claims, :org, '2150', 'Employee claims payable', 'liability', 'employee_claims');
insert into party (id, org_id, name) values (:ann, :org, 'Ann Lee'), (:bob, :org, 'Bob Ray');
insert into party_role (party_id, org_id, role, control_account_id, terms_days, principal_id)
  values (:ann, :org, 'employee', :claims, 14, :login);
insert into party_role (party_id, org_id, role, control_account_id, terms_days, no_sign_in)
  values (:bob, :org, 'employee', :claims, 14, true);
-- A rate, and one not yet in force that a second revision withdraws.
insert into mileage_rate (org_id, entity_id, unit, currency, valid_from, revision, rate, reason) values
  (:org, :ent, 'mi', 'USD', '2026-01-01', 1, 0.655, null),
  (:org, :ent, 'mi', 'USD', '2072-01-01', 1, 0.70, null),
  (:org, :ent, 'mi', 'USD', '2072-01-01', 2, null, 'Typed 2072 for 2027');

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000035a1';
  ent uuid := '00000000-0000-0000-0000-0000000035e1';
  ent2 uuid := '00000000-0000-0000-0000-0000000035e2';
  ann uuid := '00000000-0000-0000-0000-0000000035b1';
  bob uuid := '00000000-0000-0000-0000-0000000035b2';
  login uuid := '00000000-0000-0000-0000-0000000035d1';
  login2 uuid := '00000000-0000-0000-0000-0000000035d2';
  claims uuid := '00000000-0000-0000-0000-0000000035f1';
  rate text := 'insert into mileage_rate (org_id, entity_id, unit, currency, valid_from, revision, rate, reason) values (%L, %L, %L, %L, %L, %s, %s, %L)';
  role text := 'insert into party_role (party_id, org_id, role, control_account_id, terms_days, principal_id, no_sign_in) values (%L, %L, %L, %L, 30, %L, %s)';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('changing a mileage rate', format('update mileage_rate set rate = 0.70 where entity_id = %L and valid_from = ''2026-01-01''', ent), 'P0001'),
      ('removing a mileage rate', format('delete from mileage_rate where entity_id = %L', ent), 'P0001'),
      ('a second row for the same revision', format(rate, org, ent, 'mi', 'USD', '2026-01-01', '1', '0.70', null), '23505'),
      ('a rate of nothing', format(rate, org, ent, 'mi', 'USD', '2026-06-01', '1', '0', null), '23514'),
      ('a negative rate', format(rate, org, ent, 'mi', 'USD', '2026-06-01', '1', '-0.5', null), '23514'),
      ('revision 0', format(rate, org, ent, 'mi', 'USD', '2026-06-01', '0', '0.70', null), '23514'),
      ('a first revision with no rate', format(rate, org, ent, 'mi', 'USD', '2026-06-01', '1', 'null', null), '23514'),
      ('a first revision with a reason', format(rate, org, ent, 'mi', 'USD', '2026-06-01', '1', '0.70', 'Because'), '23514'),
      ('a later revision with no reason', format(rate, org, ent, 'mi', 'USD', '2072-01-01', '3', '0.70', null), '23514'),
      ('a blank reason', format(rate, org, ent, 'mi', 'USD', '2072-01-01', '3', '0.70', '  '), '23514'),
      ('a unit other than mi or km', format(rate, org, ent, 'mile', 'USD', '2026-06-01', '1', '0.70', null), '23514'),
      ('an unknown currency', format(rate, org, ent, 'mi', 'XYZ', '2026-06-01', '1', '0.70', null), '23503'),
      ('a rate for another organization''s entity', format(rate, org, ent2, 'mi', 'USD', '2026-06-01', '1', '0.70', null), '23503'),
      ('a sign-in on a supplier role', format(role, ann, org, 'supplier', claims, login, 'false'), '23514'),
      ('no sign-in on a supplier role', format(role, bob, org, 'supplier', claims, null, 'true'), '23514'),
      ('both a sign-in and no sign-in', format('update party_role set no_sign_in = true where party_id = %L', ann), '23514'),
      ('another organization''s person as the sign-in', format('update party_role set principal_id = %L where party_id = %L', login2, ann), '23503')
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

-- TRUNCATE is refused too: row triggers don't fire on it.
do $$
begin
  truncate mileage_rate cascade;
  raise exception 'FAILED: mileage_rate was truncated';
exception when others then
  if sqlerrm <> 'APPEND_ONLY: TRUNCATE on mileage_rate is not allowed; post a reversal instead' then
    raise exception 'FAILED: %', sqlerrm;
  end if;
end;
$$;

-- The application role, in the other organization: it sees none of this
-- organization's rates, can't add one for it, and can't change any rate.
begin;
set local role flexy_app;
set local app.org_id = '00000000-0000-0000-0000-0000000035a2';
do $$
declare
  got text;
begin
  if (select count(*) from mileage_rate) <> 0 then raise exception 'FAILED: another organization''s mileage rates are visible'; end if;
  insert into mileage_rate (org_id, entity_id, unit, currency, valid_from, revision, rate)
    values ('00000000-0000-0000-0000-0000000035a2', '00000000-0000-0000-0000-0000000035e2', 'km', 'USD', '2026-06-01', 1, 0.40);
  if (select count(*) from mileage_rate) <> 1 then raise exception 'FAILED: the app role can''t add its own organization''s rate'; end if;
  begin
    insert into mileage_rate (org_id, entity_id, unit, currency, valid_from, revision, rate)
      values ('00000000-0000-0000-0000-0000000035a1', '00000000-0000-0000-0000-0000000035e1', 'km', 'USD', '2026-06-01', 1, 0.40);
  exception when others then got := sqlstate;
  end;
  if got is distinct from '42501' then raise exception 'FAILED: a rate went in for another organization (%)', coalesce(got, 'no error'); end if;
  got := null;
  begin
    update mileage_rate set rate = 1;
  exception when others then got := sqlstate;
  end;
  if got is distinct from '42501' then raise exception 'FAILED: the app role changed a mileage rate (%)', coalesce(got, 'no error'); end if;
end;
$$;
rollback;

\echo 'expense claims: the database refused every bad row'
