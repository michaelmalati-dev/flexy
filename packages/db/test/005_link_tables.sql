-- Link tables and dimension sets belong to one organization (#23 M3, L2;
-- ENT-1, DIM-1, DIM-3). Each block raises an exception, failing the run, if
-- a guarantee does not hold. Uses its own two organizations.

\set a     '''00000000-0000-0000-0000-000000000051'''
\set b     '''00000000-0000-0000-0000-000000000052'''

insert into organization (id, name, reporting_currency) values (:a, 'Link Org A', 'USD'), (:b, 'Link Org B', 'USD');

-- Two dimension sets per organization, each with its real ID, the hash of
-- its members (0070 refuses any other): set 5 is {DEPT = Sales}, set 6 is
-- {FUND = Grant}. `n` is the organization's digit.
create function pg_temp.set5(n text) returns char(64) language sql as $$
  select encode(sha256(convert_to('00000000-0000-0000-0000-00000000051' || n || '=00000000-0000-0000-0000-00000000052' || n, 'UTF8')), 'hex')::char(64);
$$;
create function pg_temp.set6(n text) returns char(64) language sql as $$
  select encode(sha256(convert_to('00000000-0000-0000-0000-00000000057' || n || '=00000000-0000-0000-0000-00000000058' || n, 'UTF8')), 'hex')::char(64);
$$;

-- The same setup in both organizations. IDs end in the organization's digit.
create function pg_temp.link_fixture(o uuid, n text) returns void language plpgsql as $$
declare
  p text := '00000000-0000-0000-0000-0000000005';
  cal uuid := (p || 'c' || n)::uuid;
  ent uuid := (p || 'e' || n)::uuid;
  lay uuid := (p || 'b' || n)::uuid;
  bk  uuid := (p || 'd' || n)::uuid;
  acc uuid := (p || 'a' || n)::uuid;
  dim uuid := (p || '1' || n)::uuid;
  val uuid := (p || '2' || n)::uuid;
  par uuid := (p || '3' || n)::uuid;
  fund uuid := (p || '7' || n)::uuid;
  grnt uuid := (p || '8' || n)::uuid;
begin
  insert into fiscal_calendar (id, org_id, name, kind) values (cal, o, 'Calendar', 'monthly');
  -- A poster, a period and a posting, for the journal in K3.
  insert into principal (id, org_id, kind, name) values ((p || '4' || n)::uuid, o, 'person', 'Poster');
  insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
    values ((p || 'f' || n)::uuid, o, cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
  insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
    values ((p || '6' || n)::uuid, o, 'natural', 'link-' || n, repeat('e', 64), (p || '4' || n)::uuid, '{}');
  insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (ent, o, 'US', 'US Co', 'USD', cal);
  insert into book_layer (id, org_id, code, kind) values (lay, o, 'BASE', 'base');
  insert into book (id, org_id, code, name) values (bk, o, 'GAAP', 'GAAP');
  insert into account (id, org_id, code, name, account_type) values (acc, o, '6100', 'Rent', 'expense');
  insert into dimension (id, org_id, code, name) values (dim, o, 'DEPT', 'Department');
  insert into dimension_value (id, org_id, dimension_id, code, name) values (val, o, dim, 'SALES', 'Sales'), (par, o, dim, 'ALL', 'All');
  insert into book_layer_member (org_id, book_id, layer_id) values (o, bk, lay);
  insert into account_entity (org_id, account_id, entity_id) values (o, acc, ent);
  insert into dimension_value_parent (org_id, value_id, parent_value_id, valid_from) values (o, val, par, '2026-01-01');
  insert into account_dimension_rule (org_id, account_id, dimension_id, rule) values (o, acc, dim, 'required');
  -- Both organizations use the empty set: the same ID, one row each (L2).
  insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), o) on conflict do nothing;
  insert into dimension (id, org_id, code, name) values (fund, o, 'FUND', 'Fund');
  insert into dimension_value (id, org_id, dimension_id, code, name) values (grnt, o, fund, 'GRANT', 'Grant');
  insert into dimension_set (id, org_id) values (pg_temp.set5(n), o), (pg_temp.set6(n), o);
  insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values (o, pg_temp.set5(n), dim, val), (o, pg_temp.set6(n), fund, grnt);
end;
$$;
do $$
begin
  perform pg_temp.link_fixture('00000000-0000-0000-0000-000000000051', '1');
  perform pg_temp.link_fixture('00000000-0000-0000-0000-000000000052', '2');
end;
$$;

-- K1 (L2). Each organization owns its own row for the empty dimension set.
do $$
declare
  n bigint;
begin
  select count(*) into n from dimension_set
   where id = encode(sha256(''::bytea), 'hex')
     and org_id in ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-000000000052');
  if n <> 2 then raise exception 'FAILED K1: % rows for the empty set across two organizations, expected 2', n; end if;
end;
$$;

-- K2 (M3). As the application role in organization A, organization B's link
-- rows are invisible, and can't be changed or deleted.
grant flexy_app to current_user;
do $$
declare
  t text;
  n bigint;
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000051', true);
  foreach t in array array['book_layer_member', 'account_entity', 'dimension_value_parent',
                           'account_dimension_rule', 'dimension_set_member'] loop
    execute format('select count(*) from %I where org_id = %L', t, '00000000-0000-0000-0000-000000000052') into n;
    if n <> 0 then raise exception 'FAILED K2: the app role in A sees % rows of B in %', n, t; end if;
    execute format('select count(*) from %I', t) into n;
    -- One row each, but two set members: one for each of its two sets.
    if (t = 'dimension_set_member' and n <> 2) or (t <> 'dimension_set_member' and n <> 1) then
      raise exception 'FAILED K2: the app role in A sees % rows in %, expected only its own', n, t;
    end if;
  end loop;

  -- The review's scenario: delete another organization's "required" rule by account ID.
  delete from account_dimension_rule where account_id = '00000000-0000-0000-0000-0000000005a2';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAILED K2: the app role in A deleted % of B''s dimension rules', n; end if;
  delete from account_entity where account_id = '00000000-0000-0000-0000-0000000005a2';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAILED K2: the app role in A deleted % of B''s account entities', n; end if;
  update account_dimension_rule set rule = 'not_allowed' where account_id = '00000000-0000-0000-0000-0000000005a2';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAILED K2: the app role in A changed % of B''s dimension rules', n; end if;
  update book_layer_member set layer_id = layer_id where book_id = '00000000-0000-0000-0000-0000000005d2';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAILED K2: the app role in A changed % of B''s book layers', n; end if;
  update dimension_value_parent set valid_to = '2026-12-31' where value_id = '00000000-0000-0000-0000-000000000522';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAILED K2: the app role in A changed % of B''s value parents', n; end if;

  -- A can't write a row that carries B's org_id, on any of the six tables: the
  -- policy's WITH CHECK refuses it. Every other value in each row is B's own.
  -- The book_layer_member and account_entity rows are ones B already has, so
  -- their primary keys stand in the way too: without the policy those two
  -- fail on a duplicate key instead of with K2's message (the run still
  -- fails). For the other four, only the policy stands in the way.
  foreach t in array array[
    $q$insert into book_layer_member (org_id, book_id, layer_id) values ('00000000-0000-0000-0000-000000000052', '00000000-0000-0000-0000-0000000005d2', '00000000-0000-0000-0000-0000000005b2')$q$,
    $q$insert into account_entity (org_id, account_id, entity_id) values ('00000000-0000-0000-0000-000000000052', '00000000-0000-0000-0000-0000000005a2', '00000000-0000-0000-0000-0000000005e2')$q$,
    $q$insert into dimension_value_parent (org_id, value_id, parent_value_id, valid_from) values ('00000000-0000-0000-0000-000000000052', '00000000-0000-0000-0000-000000000522', '00000000-0000-0000-0000-000000000532', '2027-01-01')$q$,
    $q$insert into account_dimension_rule (org_id, account_id, dimension_id, entity_id, rule) values ('00000000-0000-0000-0000-000000000052', '00000000-0000-0000-0000-0000000005a2', '00000000-0000-0000-0000-000000000512', '00000000-0000-0000-0000-0000000005e2', 'optional')$q$,
    $q$insert into dimension_set (id, org_id) values (repeat('7', 64), '00000000-0000-0000-0000-000000000052')$q$,
    $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000000052', pg_temp.set6('2'), '00000000-0000-0000-0000-000000000512', '00000000-0000-0000-0000-000000000522')$q$
  ] loop
    begin
      execute t;
      raise exception 'FAILED K2: the app role in A wrote a row for B: %', t;
    exception when insufficient_privilege then null;
    end;
  end loop;
  reset role;
end;
$$;

-- B's rows are all still there, unchanged.
do $$
declare
  n bigint;
begin
  select count(*) into n from account_dimension_rule
   where account_id = '00000000-0000-0000-0000-0000000005a2' and rule = 'required';
  if n <> 1 then raise exception 'FAILED K2: organization B''s required rule is gone or changed'; end if;
end;
$$;

-- K3 (M3). A link row can't join two organizations: its own org_id with the
-- other organization's record is refused by a foreign key, for the owner too.
do $$
declare
  stmt text;
begin
  foreach stmt in array array[
    $q$insert into book_layer_member (org_id, book_id, layer_id) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005d1', '00000000-0000-0000-0000-0000000005b2')$q$,
    $q$insert into book_layer_member (org_id, book_id, layer_id) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005d2', '00000000-0000-0000-0000-0000000005b1')$q$,
    $q$insert into account_entity (org_id, account_id, entity_id) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005a1', '00000000-0000-0000-0000-0000000005e2')$q$,
    $q$insert into account_entity (org_id, account_id, entity_id) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005a2', '00000000-0000-0000-0000-0000000005e1')$q$,
    $q$insert into dimension_value_parent (org_id, value_id, parent_value_id, valid_from) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-000000000521', '00000000-0000-0000-0000-000000000532', '2027-01-01')$q$,
    $q$insert into account_dimension_rule (org_id, account_id, dimension_id, entity_id, rule) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005a2', '00000000-0000-0000-0000-000000000511', '00000000-0000-0000-0000-0000000005e1', 'optional')$q$,
    $q$insert into account_dimension_rule (org_id, account_id, dimension_id, entity_id, rule) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005a1', '00000000-0000-0000-0000-000000000512', '00000000-0000-0000-0000-0000000005e1', 'optional')$q$,
    $q$insert into account_dimension_rule (org_id, account_id, dimension_id, entity_id, rule) values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005a1', '00000000-0000-0000-0000-000000000511', '00000000-0000-0000-0000-0000000005e2', 'optional')$q$,
    $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000000051', pg_temp.set5('2'), '00000000-0000-0000-0000-000000000511', '00000000-0000-0000-0000-000000000521')$q$,
    $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000000051', pg_temp.set5('1'), '00000000-0000-0000-0000-000000000512', '00000000-0000-0000-0000-000000000521')$q$,
    $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000000051', pg_temp.set6('1'), '00000000-0000-0000-0000-000000000511', '00000000-0000-0000-0000-000000000522')$q$
  ] loop
    begin
      execute stmt;
      raise exception 'FAILED K3: a link row joining two organizations was accepted: %', stmt;
    exception when foreign_key_violation then null;
    end;
  end loop;
end;
$$;

-- K3b (L2). A balance row and a journal line can only name a dimension set
-- their own organization has. Set 6 of B exists in B only.
do $$
begin
  begin
    insert into balance_cache (org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, period_id)
      values ('00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-0000000005e1', '00000000-0000-0000-0000-0000000005b1',
              '00000000-0000-0000-0000-0000000005a1', pg_temp.set6('2'), 'USD', '00000000-0000-0000-0000-0000000005f1');
    raise exception 'FAILED K3b: a balance row names a dimension set of another organization';
  exception when foreign_key_violation then null;
  end;
  begin
    -- The journal and its line in one transaction, as a posting writes them.
    insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                         journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
      values ('00000000-0000-0000-0000-000000000571', '00000000-0000-0000-0000-000000000051', '00000000-0000-0000-0000-000000000561',
              '00000000-0000-0000-0000-0000000005e1', '00000000-0000-0000-0000-0000000005b1', 1, '2026-12-03',
              '00000000-0000-0000-0000-0000000005f1', now(), 'standard', 'gl', 'manual_journal',
              '00000000-0000-0000-0000-000000000541', 'USD', 'USD', repeat('0', 64), repeat('5', 64));
    insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                              dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                              reporting_scale, reporting_amount, tax_code)
      values (gen_random_uuid(), '00000000-0000-0000-0000-000000000571', 1, '00000000-0000-0000-0000-000000000051',
              '00000000-0000-0000-0000-0000000005e1', '00000000-0000-0000-0000-0000000005b1', '00000000-0000-0000-0000-0000000005f1',
              '2026-12-03', '00000000-0000-0000-0000-0000000005a1', pg_temp.set6('2'), 'USD', 2, 0, 2, 0, 2, 0, 'OUT_OF_SCOPE');
    raise exception 'FAILED K3b: a journal line names a dimension set of another organization';
  exception when foreign_key_violation then null;
  end;
end;
$$;

-- K5. dimension_set_member is still append-only after the migration's
-- backfill, for the owner too: the trigger it switched off is back on.
do $$
declare
  stmt text;
begin
  foreach stmt in array array[
    $q$update dimension_set_member set value_id = value_id where org_id = '00000000-0000-0000-0000-000000000051'$q$,
    $q$delete from dimension_set_member where org_id = '00000000-0000-0000-0000-000000000051'$q$
  ] loop
    begin
      execute stmt;
      raise exception 'NOT REFUSED';
    exception when others then
      if sqlerrm not like 'APPEND_ONLY%' then
        raise exception 'FAILED K5: dimension_set_member is not append-only (%): %', sqlerrm, stmt;
      end if;
    end;
  end loop;
end;
$$;

-- K4 (M3). Every table with an org_id column has row-level security and the
-- org_isolation policy, so a table added later can't be forgotten.
do $$
declare
  bad text;
begin
  select string_agg(c.relname, ', ' order by c.relname) into bad
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
   where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
     and (not c.relrowsecurity
          or not exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'org_isolation'));
  if bad is not null then raise exception 'FAILED K4: tables with org_id but no org_isolation policy: %', bad; end if;
end;
$$;

\echo 'link tables: all 6 checks passed'
