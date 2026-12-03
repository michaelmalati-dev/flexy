-- Database guarantees from the independent review of Dec 3, 2026
-- (issues #20, #21 and #23 M2). Each block raises an exception,
-- failing the run, if a guarantee does not hold. Uses its own organization.

\set org   '''00000000-0000-0000-0000-000000000002'''
\set org2  '''00000000-0000-0000-0000-000000000003'''
\set who   '''00000000-0000-0000-0000-0000000002a1'''
\set cal   '''00000000-0000-0000-0000-0000000002c1'''
\set per   '''00000000-0000-0000-0000-0000000002f1'''
\set ent   '''00000000-0000-0000-0000-0000000002e1'''
\set ent2  '''00000000-0000-0000-0000-0000000002e2'''
\set lay   '''00000000-0000-0000-0000-0000000002b1'''
\set cash  '''00000000-0000-0000-0000-000000000301'''
\set sales '''00000000-0000-0000-0000-000000000302'''
\set post  '''00000000-0000-0000-0000-0000000002d1'''
\set jnl   '''00000000-0000-0000-0000-000000000401'''

insert into organization (id, name, reporting_currency) values (:org, 'Review Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Reviewer');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values
  (:ent, :org, 'US', 'US Co', 'USD', :cal),
  (:ent2, :org, 'UK', 'UK Ltd', 'GBP', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type) values
  (:cash, :org, '1000', 'Cash', 'asset'), (:sales, :org, '4000', 'Sales', 'revenue');
insert into dimension_set (id, org_id) values (encode(sha256('org2'::bytea), 'hex'), :org) on conflict do nothing;
insert into tax_code (org_id, code, name) values (:org, 'OUT_OF_SCOPE', 'Out of scope');
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'review-1', repeat('b', 64), :who, '{}');

-- A posted, balanced journal, committed on its own.
begin;
insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date,
                     period_id, recorded_at, journal_type, module, source_type, posted_by,
                     functional_currency, reporting_currency, prev_hash, hash)
  values (:jnl, :org, :post, :ent, :lay, 1, '2026-12-03', :per, now(), 'standard', 'gl',
          'manual_journal', :who, 'USD', 'USD', repeat('0', 64), repeat('2', 64));
insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id,
                          effective_date, account_id, dimension_set_id, tx_currency, tx_scale, tx_amount,
                          functional_scale, functional_amount, reporting_scale, reporting_amount, tax_code)
  values
  (gen_random_uuid(), :jnl, 1, :org, :ent, :lay, :per, '2026-12-03', :cash, encode(sha256('org2'::bytea), 'hex'), 'USD', 2, 10000, 2, 10000, 2, 10000, 'OUT_OF_SCOPE'),
  (gen_random_uuid(), :jnl, 2, :org, :ent, :lay, :per, '2026-12-03', :sales, encode(sha256('org2'::bytea), 'hex'), 'USD', 2, -10000, 2, -10000, 2, -10000, 'OUT_OF_SCOPE');
commit;

-- Helper: insert one line into a journal, with overrides.
create function pg_temp.add_line(j uuid, n int, e uuid, amt bigint, cur text default 'USD', scale int default 2,
                                 tax text default 'OUT_OF_SCOPE', eff date default '2026-12-03', o uuid default '00000000-0000-0000-0000-000000000002', acct uuid default '00000000-0000-0000-0000-000000000301')
returns void language sql as $$
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
  values (gen_random_uuid(), j, n, o, e, '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1', eff,
          acct, encode(sha256('org2'::bytea), 'hex'), cur, scale, amt, 2, amt, 2, amt, tax);
$$;

-- Helper: a new journal header in the current transaction.
create function pg_temp.add_journal(j uuid, seq int, e uuid default '00000000-0000-0000-0000-0000000002e1') returns void language sql as $$
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  values (j, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002d1', e, '00000000-0000-0000-0000-0000000002b1',
          seq, '2026-12-03', '00000000-0000-0000-0000-0000000002f1', now(), 'standard', 'gl', 'manual_journal',
          '00000000-0000-0000-0000-0000000002a1', 'USD', 'USD', repeat('0', 64), md5(j::text) || md5(j::text));
$$;

-- R1 (#20, critical). A line can't be added to a journal committed earlier.
do $$
begin
  perform pg_temp.add_line('00000000-0000-0000-0000-000000000401', 3, '00000000-0000-0000-0000-0000000002e1', 1);
  raise exception 'FAILED R1: a line was appended to a posted journal';
exception when others then
  if sqlerrm not like 'JOURNAL_SEALED%' then raise exception 'FAILED R1: %', sqlerrm; end if;
end;
$$;

-- R2 (#20, #23 M2). A line must agree with its journal header, use its currency's
-- scale, name a real tax code and reference only its own organization's records.
do $$
declare
  t text;
  expected text;
  j uuid;
  acct uuid;
begin
  insert into account (id, org_id, code, name, account_type)
    values ('00000000-0000-0000-0000-000000000309', '00000000-0000-0000-0000-000000000003', '9000', 'Other org', 'asset');
  foreach t in array array['entity', 'org', 'date', 'scale', 'tax', 'account'] loop
    expected := case t when 'scale' then 'LINE_SCALE_MISMATCH%' when 'tax' then 'LINE_TAX_CODE_UNKNOWN%'
                       when 'account' then 'LINE_FOREIGN_REFERENCE%' else 'LINE_HEADER_MISMATCH%' end;
    begin
      j := gen_random_uuid();
      perform pg_temp.add_journal(j, 900);
      perform pg_temp.add_line(j, 1,
        case t when 'entity' then '00000000-0000-0000-0000-0000000002e2'::uuid else '00000000-0000-0000-0000-0000000002e1'::uuid end,
        5, 'USD', case t when 'scale' then 7 else 2 end, case t when 'tax' then 'NOPE' else 'OUT_OF_SCOPE' end,
        case t when 'date' then '2030-01-01'::date else '2026-12-03'::date end,
        case t when 'org' then '00000000-0000-0000-0000-000000000003'::uuid else '00000000-0000-0000-0000-000000000002'::uuid end,
        case t when 'account' then '00000000-0000-0000-0000-000000000309'::uuid else '00000000-0000-0000-0000-000000000301'::uuid end);
      raise exception 'FAILED R2: a line with the wrong % was accepted', t;
    exception when others then
      if sqlerrm not like expected then raise exception 'FAILED R2 (%): %', t, sqlerrm; end if;
    end;
  end loop;
  delete from account where id = '00000000-0000-0000-0000-000000000309';
end;
$$;

-- R3 (#21). A journal must have at least two lines and balance in functional and
-- reporting amounts, and in transaction amounts when it uses one currency. Checked at commit.
do $$
declare
  t text;
  j uuid;
begin
  foreach t in array array['unbalanced', 'one line', 'no lines', 'tx unbalanced'] loop
    begin
      j := gen_random_uuid();
      perform pg_temp.add_journal(j, 901);
      if t = 'unbalanced' then
        perform pg_temp.add_line(j, 1, '00000000-0000-0000-0000-0000000002e1', 500);
        perform pg_temp.add_line(j, 2, '00000000-0000-0000-0000-0000000002e1', -499);
      elsif t = 'one line' then
        perform pg_temp.add_line(j, 1, '00000000-0000-0000-0000-0000000002e1', 0);
      elsif t = 'tx unbalanced' then
        -- Functional and reporting balance; the one currency's transaction amounts don't.
        insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                  dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                  reporting_scale, reporting_amount, tax_code)
        select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002e1',
               '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1', '2026-12-03',
               '00000000-0000-0000-0000-000000000301', encode(sha256('org2'::bytea), 'hex'), 'USD', 2, tx, 2, f, 2, f, 'OUT_OF_SCOPE'
        from (values (1, 100000::bigint, 100::bigint), (2, -100, -100)) v(n, tx, f);
      end if;
      set constraints all immediate;
      raise exception 'FAILED R3: a journal with % was accepted', t;
    exception when others then
      if sqlerrm not like 'JOURNAL_UNBALANCED%' then raise exception 'FAILED R3 (%): %', t, sqlerrm; end if;
    end;
  end loop;
end;
$$;

-- R4 (#21). A balanced journal, including one mixing currencies, still commits.
begin;
select pg_temp.add_journal('00000000-0000-0000-0000-000000000402', 2);
select pg_temp.add_line('00000000-0000-0000-0000-000000000402', 1, '00000000-0000-0000-0000-0000000002e1', 700);
-- A EUR line whose functional amount offsets the USD line.
insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                          dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                          reporting_scale, reporting_amount, tax_code)
values (gen_random_uuid(), '00000000-0000-0000-0000-000000000402', 2, '00000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1',
        '2026-12-03', '00000000-0000-0000-0000-000000000302', encode(sha256('org2'::bytea), 'hex'), 'EUR', 2, -650, 2, -700, 2, -700, 'OUT_OF_SCOPE');
commit;

\echo 'review guarantees: all 4 checks passed'
