-- Database-level guarantees for the ledger core. Each block raises an
-- exception (and fails the run) if a guarantee does not hold.

\set org   '''00000000-0000-0000-0000-000000000001'''
\set who   '''00000000-0000-0000-0000-0000000000a1'''
\set cal   '''00000000-0000-0000-0000-0000000000c1'''
\set per   '''00000000-0000-0000-0000-0000000000f1'''
\set ent   '''00000000-0000-0000-0000-0000000000e1'''
\set lay   '''00000000-0000-0000-0000-0000000000b1'''
\set cash  '''00000000-0000-0000-0000-000000000101'''
\set sales '''00000000-0000-0000-0000-000000000102'''
\set post  '''00000000-0000-0000-0000-0000000000d1'''
\set jnl   '''00000000-0000-0000-0000-000000000201'''

-- Fixture: one organization with one posted, balanced journal.
insert into organization (id, name, reporting_currency) values (:org, 'Test Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Michael');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id)
  values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type) values
  (:cash, :org, '1000', 'Cash', 'asset'),
  (:sales, :org, '4000', 'Sales', 'revenue');
insert into account_code_history (org_id, code, account_id, valid_from) values
  (:org, '1000', :cash, '2026-01-01'),
  (:org, '4000', :sales, '2026-01-01');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org);
insert into tax_code (org_id, code, name) values (:org, 'OUT_OF_SCOPE', 'Out of scope');
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'test-1', repeat('a', 64), :who, '{}');
-- A journal and its lines are written in one transaction (0013 seals it at commit).
begin;
insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date,
                     period_id, recorded_at, journal_type, module, source_type, posted_by,
                     functional_currency, reporting_currency, prev_hash, hash)
  values (:jnl, :org, :post, :ent, :lay, 1, '2026-12-03', :per, now(), 'standard', 'gl',
          'manual_journal', :who, 'USD', 'USD', repeat('0', 64), repeat('1', 64));
insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id,
                          effective_date, account_id, dimension_set_id, tx_currency, tx_scale, tx_amount,
                          functional_scale, functional_amount, reporting_scale, reporting_amount, tax_code)
  values
  (gen_random_uuid(), :jnl, 1, :org, :ent, :lay, :per, '2026-12-03', :cash,
   encode(sha256(''::bytea), 'hex'), 'USD', 2, 10000, 2, 10000, 2, 10000, 'OUT_OF_SCOPE'),
  (gen_random_uuid(), :jnl, 2, :org, :ent, :lay, :per, '2026-12-03', :sales,
   encode(sha256(''::bytea), 'hex'), 'USD', 2, -10000, 2, -10000, 2, -10000, 'OUT_OF_SCOPE');
commit;

-- 1. Posted journals and lines can't be updated, deleted or truncated (LED-2).
do $$
declare
  stmt text;
begin
  foreach stmt in array array[
    'update journal set effective_date = ''2026-12-04''',
    'delete from journal',
    'update journal_line set tx_amount = 1',
    'delete from journal_line',
    'truncate journal_line',
    'update posting set result = ''{}''',
    'delete from dimension_set'
  ] loop
    begin
      execute stmt;
      raise exception 'FAILED: % was allowed', stmt;
    exception when sqlstate 'P0001' then
      if sqlerrm not like 'APPEND_ONLY%' then raise; end if;
    end;
  end loop;
end;
$$;

-- 2. No floating-point column anywhere (LED-9).
do $$
declare
  bad text;
begin
  select string_agg(table_name || '.' || column_name, ', ') into bad
  from information_schema.columns
  where table_schema = 'public' and data_type in ('real', 'double precision');
  if bad is not null then
    raise exception 'FAILED: floating-point columns: %', bad;
  end if;
end;
$$;

-- 3. Sequence numbers are unique per entity (LED-2). The unique key answers
-- as the row is written; the chain trigger (0022) runs only after that, so
-- this fails if the key is gone.
do $$
declare
  key text;
begin
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date,
                       period_id, recorded_at, journal_type, module, source_type, posted_by,
                       functional_currency, reporting_currency, prev_hash, hash)
    values (gen_random_uuid(), '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-0000000000d1',
            '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b1', 1, '2026-12-03',
            '00000000-0000-0000-0000-0000000000f1', now(), 'standard', 'gl', 'manual_journal',
            '00000000-0000-0000-0000-0000000000a1', 'USD', 'USD', repeat('1', 64), repeat('2', 64));
  raise exception 'FAILED: duplicate sequence number allowed';
exception when unique_violation then
  get stacked diagnostics key = constraint_name;
  if key is distinct from 'journal_entity_id_sequence_no_key' then
    raise exception 'FAILED: a duplicate sequence number met % instead of the unique key on (entity_id, sequence_no)', key;
  end if;
end;
$$;

-- 4. A journal can be reversed only once.
do $$
declare
  p uuid := gen_random_uuid();
begin
  insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
    values (p, '00000000-0000-0000-0000-000000000001', 'natural', 'test-rev', repeat('b', 64),
            '00000000-0000-0000-0000-0000000000a1', '{}');
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date,
                       period_id, recorded_at, journal_type, module, source_type, posted_by,
                       reverses_journal_id, functional_currency, reporting_currency, prev_hash, hash)
    values (gen_random_uuid(), '00000000-0000-0000-0000-000000000001', p,
            '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b1', 2, '2026-12-03',
            '00000000-0000-0000-0000-0000000000f1', now(), 'reversal', 'gl', 'manual_journal',
            '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000201',
            'USD', 'USD', repeat('1', 64), repeat('3', 64));
  -- Its lines, so the journal balances at commit (0014).
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id,
                            effective_date, account_id, dimension_set_id, tx_currency, tx_scale, tx_amount,
                            functional_scale, functional_amount, reporting_scale, reporting_amount, tax_code)
  select gen_random_uuid(), j.id, n, j.org_id, j.entity_id, j.book_layer_id, j.period_id, j.effective_date, a,
         encode(sha256(''::bytea), 'hex'), 'USD', 2, amt, 2, amt, 2, amt, 'OUT_OF_SCOPE'
  from journal j,
       (values (1, '00000000-0000-0000-0000-000000000101'::uuid, -10000::bigint),
               (2, '00000000-0000-0000-0000-000000000102'::uuid, 10000::bigint)) v(n, a, amt)
  where j.posting_id = p;
  begin
    insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date,
                         period_id, recorded_at, journal_type, module, source_type, posted_by,
                         reverses_journal_id, functional_currency, reporting_currency, prev_hash, hash)
      values (gen_random_uuid(), '00000000-0000-0000-0000-000000000001', p,
              '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000b1', 3, '2026-12-03',
              '00000000-0000-0000-0000-0000000000f1', now(), 'reversal', 'gl', 'manual_journal',
              '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000201',
              'USD', 'USD', repeat('3', 64), repeat('4', 64));
    raise exception 'FAILED: second reversal allowed';
  exception when unique_violation then null;
  end;
end;
$$;

-- 5. Request keys are unique per organization and scope (LED-12).
do $$
begin
  insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result)
    values ('00000000-0000-0000-0000-000000000001', 'natural', 'test-1', repeat('c', 64),
            '00000000-0000-0000-0000-0000000000a1', '{}');
  raise exception 'FAILED: duplicate request key allowed';
exception when unique_violation then null;
end;
$$;

-- 6. An account code is never reused, even after the account is renumbered (LED-13).
do $$
declare
  other uuid := gen_random_uuid();
begin
  insert into account (id, org_id, code, name, account_type)
    values (other, '00000000-0000-0000-0000-000000000001', '1001', 'Petty cash', 'asset');
  insert into account_code_history (org_id, code, account_id, valid_from)
    values ('00000000-0000-0000-0000-000000000001', '1000', other, '2026-12-01');
  raise exception 'FAILED: code 1000 reused';
exception when unique_violation then null;
end;
$$;

-- 7. The application role can't change ledger rows and sees only its organization.
grant flexy_app to current_user;
do $$
declare
  n bigint;
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000001', true);
  select count(*) into n from journal;
  if n <> 2 then raise exception 'FAILED: app role sees % journals in its org, expected 2', n; end if;

  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000999', true);
  select count(*) into n from journal;
  if n <> 0 then raise exception 'FAILED: app role sees % journals of another org', n; end if;

  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000001', true);
  begin
    update journal set module = 'ap';
    raise exception 'FAILED: app role updated a journal';
  exception when insufficient_privilege then null;
  end;
  begin
    delete from journal_line;
    raise exception 'FAILED: app role deleted a line';
  exception when insufficient_privilege then null;
  end;
  reset role;
end;
$$;

-- 8. Journal balance is now enforced by the database at commit (0014); its
-- negative tests are R3 and R4 in 002_review_db_guarantees.sql.

\echo 'ledger invariants: all 7 checks passed'
