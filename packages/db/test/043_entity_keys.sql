-- A settlement's release, currency difference journal and tax journal are
-- of the settlement's own entity; an audit entry's scope is an entity of its
-- own organization; party keeps one unique key on (org_id, id) (0043; #100;
-- ENT-1, LED-14). Each block raises an exception, failing the run, if a
-- guarantee does not hold. Uses its own two organizations.

\set a    '''00000000-0000-0000-0000-000000004300'''
\set b    '''00000000-0000-0000-0000-000000004310'''
\set who  '''00000000-0000-0000-0000-000000004301'''
\set cal  '''00000000-0000-0000-0000-000000004302'''
\set per  '''00000000-0000-0000-0000-000000004303'''
\set e1   '''00000000-0000-0000-0000-000000004304'''
\set e2   '''00000000-0000-0000-0000-000000004305'''
\set lay  '''00000000-0000-0000-0000-000000004306'''
\set cash '''00000000-0000-0000-0000-000000004311'''
\set recv '''00000000-0000-0000-0000-000000004312'''
\set inc  '''00000000-0000-0000-0000-000000004313'''
\set pty  '''00000000-0000-0000-0000-000000004321'''
\set post '''00000000-0000-0000-0000-000000004341'''
\set bcal '''00000000-0000-0000-0000-000000004317'''
\set bent '''00000000-0000-0000-0000-000000004318'''

insert into organization (id, name, reporting_currency) values (:a, 'Entity Keys A', 'USD'), (:b, 'Entity Keys B', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :a, 'person', 'Poster');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :a, 'Calendar', 'monthly'), (:bcal, :b, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :a, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values
  (:e1, :a, 'E1', 'Entity One', 'USD', :cal), (:e2, :a, 'E2', 'Entity Two', 'USD', :cal), (:bent, :b, 'B1', 'B Entity', 'USD', :bcal);
insert into book_layer (id, org_id, code, kind) values (:lay, :a, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type, control_subledger) values
  (:cash, :a, '1000', 'Cash', 'asset', null), (:recv, :a, '1100', 'Receivables', 'asset', 'receivables'),
  (:inc, :a, '4000', 'Sales', 'revenue', null);
insert into party (id, org_id, name) values (:pty, :a, 'Customer');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :a) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :a, 'natural', 'entity-keys', repeat('c', 64), :who, '{}');
-- Two items in each entity: ...433n, where n is 1 and 2 in E1, 3 and 4 in E2.
insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on)
  select ('00000000-0000-0000-0000-00000000433' || n)::uuid, :a, case when n <= 2 then :e1 else :e2 end::uuid,
         :pty, :recv, 'receivables', 'USD', '2026-12-03'
    from generate_series(1, 4) n;

-- One balanced journal in each entity (...4351 in E1, ...4352 in E2), and a
-- settlement in each (...4361 in E1, ...4362 in E2).
create function pg_temp.keys_journal(j uuid, e uuid) returns void language sql as $$
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    values (j, '00000000-0000-0000-0000-000000004300', '00000000-0000-0000-0000-000000004341', e, '00000000-0000-0000-0000-000000004306',
            1, '2026-12-03', '00000000-0000-0000-0000-000000004303', now(), 'standard', 'gl', 'manual_journal',
            '00000000-0000-0000-0000-000000004301', 'USD', 'USD', repeat('0', 64), md5(j::text) || md5(j::text));
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
    select gen_random_uuid(), j, v.n, '00000000-0000-0000-0000-000000004300', e, '00000000-0000-0000-0000-000000004306',
           '00000000-0000-0000-0000-000000004303', '2026-12-03', v.acc, encode(sha256(''::bytea), 'hex'), 'USD', 2, v.x, 2, v.x, 2, v.x, 'OUT_OF_SCOPE'
      from (values (1, '00000000-0000-0000-0000-000000004311'::uuid, 100), (2, '00000000-0000-0000-0000-000000004313'::uuid, -100)) v(n, acc, x);
$$;
begin;
select pg_temp.keys_journal('00000000-0000-0000-0000-000000004351', :e1);
select pg_temp.keys_journal('00000000-0000-0000-0000-000000004352', :e2);
insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount, settlement_date, posting_id, recorded_at)
  values ('00000000-0000-0000-0000-000000004361', :a, :e1, 'cash', '00000000-0000-0000-0000-000000004331', '00000000-0000-0000-0000-000000004332',
          100, 100, '2026-12-03', :post, now()),
         ('00000000-0000-0000-0000-000000004362', :a, :e2, 'cash', '00000000-0000-0000-0000-000000004333', '00000000-0000-0000-0000-000000004334',
          100, 100, '2026-12-03', :post, now());
commit;

-- E1. A settlement of E1 can't name E2's journal as its currency difference
-- or its tax, and a release in E1 can't release E2's settlement. Each row is
-- otherwise one E2 below accepts, so only the entity is wrong.
create function pg_temp.keys_settlement(e uuid, d uuid, c uuid, amt bigint, diff uuid, tax uuid, releases uuid) returns void language sql as $$
  insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount, settlement_date,
                          posting_id, recorded_at, difference_journal_id, tax_journal_id, releases_settlement_id)
  values (gen_random_uuid(), '00000000-0000-0000-0000-000000004300', e, 'cash', d, c, amt, amt, '2026-12-03',
          '00000000-0000-0000-0000-000000004341', now(), diff, tax, releases);
$$;
do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('a currency difference journal of another entity', 100::bigint, '00000000-0000-0000-0000-000000004352'::uuid, null::uuid, null::uuid),
      ('a tax journal of another entity', 100, null, '00000000-0000-0000-0000-000000004352', null),
      ('the release of another entity''s settlement', -100, null, null, '00000000-0000-0000-0000-000000004362')
    ) as t(what, amt, diff, tax, releases)
  loop
    begin
      perform pg_temp.keys_settlement('00000000-0000-0000-0000-000000004304', '00000000-0000-0000-0000-000000004331',
                                      '00000000-0000-0000-0000-000000004332', c.amt, c.diff, c.tax, c.releases);
      raise exception 'FAILED E1: a settlement of E1 named %', c.what;
    exception when foreign_key_violation then null;
    end;
  end loop;
end;
$$;

-- E2. The same rows with E1's own journal and settlement are accepted.
begin;
select pg_temp.keys_settlement(:e1, '00000000-0000-0000-0000-000000004331', '00000000-0000-0000-0000-000000004332', 100,
                               '00000000-0000-0000-0000-000000004351', '00000000-0000-0000-0000-000000004351', null);
select pg_temp.keys_settlement(:e1, '00000000-0000-0000-0000-000000004331', '00000000-0000-0000-0000-000000004332', -100,
                               null, null, '00000000-0000-0000-0000-000000004361');
commit;

-- E3. As the application role in organization A, an audit entry can't be
-- scoped to B's entity (the review of #78 and #81). Its chain head would be
-- A's, kept for B's entity.
grant flexy_app to current_user;
do $$
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000004300', true);
  begin
    insert into audit_log (org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
      values ('00000000-0000-0000-0000-000000004300', '00000000-0000-0000-0000-000000004318', 1, '00000000-0000-0000-0000-000000004301',
              'period.setStatus', 'period', 'x', now(), repeat('0', 64), repeat('4', 64));
    raise exception 'FAILED E3: organization A wrote an audit entry scoped to B''s entity';
  exception when foreign_key_violation then null;
  end;
  -- Its own entity is fine.
  insert into audit_log (org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
    values ('00000000-0000-0000-0000-000000004300', '00000000-0000-0000-0000-000000004304', 1, '00000000-0000-0000-0000-000000004301',
            'period.setStatus', 'period', 'x', now(), repeat('0', 64), repeat('3', 64));
  reset role;
end;
$$;

-- E4. Catalog checks, which cover any key added later:
--   every foreign key from settlement to a table with an entity_id carries
--   entity_id (an open item, a journal, a settlement);
--   every foreign key from audit_log to entity carries org_id;
--   party has one unique key on (org_id, id), not two (#100 item 2).
do $$
declare
  bad text;
  n integer;
begin
  select string_agg(con.conname, ', ' order by con.conname) into bad
    from pg_constraint con
   where con.contype = 'f' and con.conrelid = 'settlement'::regclass
     and exists (select 1 from pg_attribute a where a.attrelid = con.confrelid and a.attname = 'entity_id' and not a.attisdropped)
     and not exists (select 1 from pg_attribute a
                      where a.attrelid = con.conrelid and a.attname = 'entity_id' and a.attnum = any (con.conkey));
  if bad is not null then raise exception 'FAILED E4: settlement keys that ignore the entity: %', bad; end if;

  select string_agg(con.conname, ', ' order by con.conname) into bad
    from pg_constraint con
   where con.contype = 'f' and con.conrelid = 'audit_log'::regclass and con.confrelid = 'entity'::regclass
     and not exists (select 1 from pg_attribute a
                      where a.attrelid = con.conrelid and a.attname = 'org_id' and a.attnum = any (con.conkey));
  if bad is not null then raise exception 'FAILED E4: audit_log keys to entity that ignore the organization: %', bad; end if;

  select count(*) into n
    from pg_index i
   where i.indrelid = 'party'::regclass and i.indisunique
     and (select array_agg(a.attname::text order by a.attname::text) from pg_attribute a
           where a.attrelid = i.indrelid and a.attnum = any (i.indkey)) = array['id', 'org_id'];
  if n <> 1 then raise exception 'FAILED E4: party has % unique keys on (org_id, id), expected 1', n; end if;
end;
$$;

\echo 'entity keys: all 4 checks passed'
