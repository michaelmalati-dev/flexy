-- What the database itself keeps for tax exemptions (migration 0061; DOC-22,
-- LED-16, CTL-6). An exemption is never removed. One exemption of a party
-- from an authority is in force on any day; one that lapses the day before it
-- starts was withdrawn and is in force on none. Its party and authority never
-- change, and it names its certificate. A tax entry that names an exemption
-- is exempt, carries no tax, and names one of its own organization's. An
-- account's default tax code is a code of its own organization. Uses the
-- organizations, entity, principal, posting and authorities 060 wrote. Each
-- attempt must fail with the error named beside it.

\set org    '''00000000-0000-0000-0000-0000000060a1'''
\set org2   '''00000000-0000-0000-0000-0000000060a2'''
\set ent    '''00000000-0000-0000-0000-0000000060e1'''
\set post   '''00000000-0000-0000-0000-0000000060d2'''
\set party  '''00000000-0000-0000-0000-0000000061b1'''
\set party2 '''00000000-0000-0000-0000-0000000061b2'''
\set ex1    '''00000000-0000-0000-0000-0000000061e1'''
\set ex2    '''00000000-0000-0000-0000-0000000061e2'''
\set ex3    '''00000000-0000-0000-0000-0000000061e3'''
\set ex4    '''00000000-0000-0000-0000-0000000061e4'''
\set ex5    '''00000000-0000-0000-0000-0000000061e5'''

insert into party (id, org_id, name) values (:party, :org, 'Acme Corp'), (:party2, :org2, 'Other Co');
insert into tax_code (org_id, code, name, kind) values (:org, 'SALES', 'Sales tax', 'taxable'), (:org2, 'SALES2', 'Sales tax', 'taxable');
-- Texas to Jun 30, renewed from Jul 1; Austin withdrawn, then given again from the same day; and one of the other organization's.
insert into tax_exemption (id, org_id, party_id, authority, certificate_number, valid_from, valid_to) values
  (:ex1, :org, :party, 'TX', 'C-1', '2026-01-01', '2026-06-30'),
  (:ex2, :org, :party, 'TX', 'C-2', '2026-07-01', null),
  (:ex3, :org, :party, 'AUSTIN', 'A-1', '2026-03-01', '2026-02-28'),
  (:ex4, :org, :party, 'AUSTIN', 'A-2', '2026-03-01', null),
  (:ex5, :org2, :party2, 'TX', 'O-1', '2026-01-01', null);
-- An exempt entry naming its exemption.
insert into tax_entry (id, org_id, entity_id, posting_id, tax_code, component_id, authority, direction, kind, currency, base, tax, tax_date, functional_base, exemption_id)
  values (gen_random_uuid(), :org, :ent, :post, 'SALES', 'tx', 'TX', 'sales', 'exempt', 'USD', -100000, 0, '2026-12-03', -100000, :ex2);

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000060a1';
  ent uuid := '00000000-0000-0000-0000-0000000060e1';
  post uuid := '00000000-0000-0000-0000-0000000060d2';
  party uuid := '00000000-0000-0000-0000-0000000061b1';
  party2 uuid := '00000000-0000-0000-0000-0000000061b2';
  ex text := 'insert into tax_exemption (id, org_id, party_id, authority, certificate_number, valid_from, valid_to) values (gen_random_uuid(), %L, %L, %L, %L, %L, %L)';
  entry text := 'insert into tax_entry (id, org_id, entity_id, posting_id, tax_code, component_id, authority, direction, kind, currency, base, tax, tax_date, functional_base, exemption_id) values (gen_random_uuid(), %L, %L, %L, ''SALES'', ''tx'', ''TX'', ''sales'', %L, ''USD'', -100000, %s, ''2026-12-03'', -100000, %L)';
  acct text := 'insert into account (id, org_id, code, name, account_type, default_tax_code) values (gen_random_uuid(), %L, %L, ''Goods'', ''revenue'', %L)';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('an exemption in force on a day another is', format(ex, org, party, 'TX', 'C-3', '2026-06-01', null), 'P0001'),
      ('one stretched over the next', 'update tax_exemption set valid_to = ''2026-07-15'' where id = ''00000000-0000-0000-0000-0000000061e1''', 'P0001'),
      ('a withdrawn one brought back over another', 'update tax_exemption set valid_to = null where id = ''00000000-0000-0000-0000-0000000061e3''', 'P0001'),
      ('a move to another party', format('update tax_exemption set party_id = %L where id = ''00000000-0000-0000-0000-0000000061e1''', party2), 'P0001'),
      ('a move to another authority', 'update tax_exemption set authority = ''AUSTIN'' where id = ''00000000-0000-0000-0000-0000000061e1''', 'P0001'),
      ('removing an exemption', 'delete from tax_exemption where id = ''00000000-0000-0000-0000-0000000061e1''', 'P0001'),
      ('a blank certificate', format(ex, org, party, 'OLD', ' ', '2026-01-01', null), '23514'),
      ('no certificate', format(ex, org, party, 'OLD', null, '2026-01-01', null), '23502'),
      ('a lapse more than a day before the start', format(ex, org, party, 'OLD', 'C', '2027-01-01', '2026-12-30'), '23514'),
      ('another organization''s party', format(ex, org, party2, 'OLD', 'C', '2026-01-01', null), '23503'),
      ('an authority that isn''t a record', format(ex, org, party, 'NOPE', 'C', '2026-01-01', null), '23503'),
      ('an entry naming an exemption that charges tax', format(entry, org, ent, post, 'exempt', '-6250', '00000000-0000-0000-0000-0000000061e2'), '23514'),
      ('a taxable entry naming an exemption', format(entry, org, ent, post, 'taxable', '0', '00000000-0000-0000-0000-0000000061e2'), '23514'),
      ('an entry naming another organization''s exemption', format(entry, org, ent, post, 'exempt', '0', '00000000-0000-0000-0000-0000000061e5'), '23503'),
      ('changing the exemption an entry names', 'update tax_entry set exemption_id = ''00000000-0000-0000-0000-0000000061e1'' where exemption_id is not null', 'P0001'),
      ('an account defaulting to a code that isn''t a record', format(acct, org, '4101', 'NOPE'), '23503'),
      ('an account defaulting to another organization''s code', format(acct, org, '4102', 'SALES2'), '23503')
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
  insert into tax_exemption (id, org_id, party_id, authority, certificate_number, valid_from)
    values (gen_random_uuid(), '00000000-0000-0000-0000-0000000060a1', '00000000-0000-0000-0000-0000000061b1', 'TX', 'C-9', '2026-06-30');
  raise exception 'FAILED: a second exemption in force on Jun 30';
exception when others then
  if sqlerrm not like 'TAX_EXEMPTION_OVERLAP:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
do $$
begin
  update tax_exemption set authority = 'AUSTIN' where id = '00000000-0000-0000-0000-0000000061e1';
  raise exception 'FAILED: an exemption moved to another authority';
exception when others then
  if sqlerrm not like 'TAX_EXEMPTION_INVALID:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;

-- It can't be truncated.
do $$
begin
  truncate tax_exemption;
  raise exception 'FAILED: tax_exemption was truncated';
exception when others then
  if sqlerrm not like 'APPEND_ONLY: TRUNCATE on %' and sqlerrm not like 'cannot truncate a table referenced in a foreign key constraint%' then
    raise exception 'FAILED: %', sqlerrm;
  end if;
end;
$$;

-- The application role, in the other organization: it sees none of this organization's exemptions, can't add one
-- for it, and changes only an exemption's certificate and dates.
begin;
set local role flexy_app;
set local app.org_id = '00000000-0000-0000-0000-0000000060a2';
do $$
declare
  got text;
  stmt text;
begin
  if (select count(*) from tax_exemption) <> 1 then raise exception 'FAILED: another organization''s exemptions are visible'; end if;
  update tax_exemption set certificate_number = 'O-2', valid_to = '2026-12-31', version = 2;
  foreach stmt in array array[
    'insert into tax_exemption (id, org_id, party_id, authority, certificate_number, valid_from) values (gen_random_uuid(), ''00000000-0000-0000-0000-0000000060a1'', ''00000000-0000-0000-0000-0000000061b1'', ''OLD'', ''X'', ''2026-01-01'')',
    'update tax_exemption set party_id = party_id',
    'update tax_exemption set authority = authority',
    'delete from tax_exemption'] loop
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

\echo 'tax exemptions: the database refused every bad row'
