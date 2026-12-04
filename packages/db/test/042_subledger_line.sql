-- A line on a control account carries the party of the open item it names,
-- and every trigger function pins its search path (0042; engine invariant
-- 10, CLS-11, DOC-15). Each block raises an exception, failing the run, if a
-- guarantee does not hold. Uses its own organization; 042b uses what this
-- file leaves behind.

\set org   '''00000000-0000-0000-0000-000000004200'''
\set who   '''00000000-0000-0000-0000-000000004201'''
\set cal   '''00000000-0000-0000-0000-000000004202'''
\set per   '''00000000-0000-0000-0000-000000004203'''
\set ent   '''00000000-0000-0000-0000-000000004204'''
\set en2   '''00000000-0000-0000-0000-000000004205'''
\set lay   '''00000000-0000-0000-0000-000000004206'''
\set recv  '''00000000-0000-0000-0000-000000004211'''
\set sales '''00000000-0000-0000-0000-000000004212'''
\set pa    '''00000000-0000-0000-0000-000000004221'''
\set pb    '''00000000-0000-0000-0000-000000004222'''
\set item  '''00000000-0000-0000-0000-000000004231'''
\set item2 '''00000000-0000-0000-0000-000000004232'''
\set post  '''00000000-0000-0000-0000-000000004241'''

insert into organization (id, name, reporting_currency) values (:org, 'Subledger Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Poster');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values
  (:ent, :org, 'US', 'US Co', 'USD', :cal), (:en2, :org, 'US2', 'US Two', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type, control_subledger) values
  (:recv, :org, '1100', 'Receivables', 'asset', 'receivables'), (:sales, :org, '4000', 'Sales', 'revenue', null);
insert into party (id, org_id, name) values (:pa, :org, 'Customer A'), (:pb, :org, 'Customer B');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'subledger-1', repeat('d', 64), :who, '{}');
-- Customer A's item in the first entity, and one of A's in the second.
insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on) values
  (:item, :org, :ent, :pa, :recv, 'receivables', 'USD', '2026-12-03'),
  (:item2, :org, :en2, :pa, :recv, 'receivables', 'USD', '2026-12-03');

-- Helper: run a statement that must be refused with an error matching
-- `pattern` (a LIKE pattern, matched from the start of the message).
create function pg_temp.must_refuse(what text, pattern text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlerrm like pattern || '%' then return; end if;
    raise exception 'FAILED %: wrong error: %', what, sqlerrm;
  end;
  raise exception 'FAILED %: accepted', what;
end;
$$;

-- Helper: a journal of the first entity, the next in its chain (0022).
create function pg_temp.journal(j uuid) returns void language sql as $$
  insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  select j, '00000000-0000-0000-0000-000000004200', '00000000-0000-0000-0000-000000004241', '00000000-0000-0000-0000-000000004204',
         '00000000-0000-0000-0000-000000004206', coalesce(c.last_sequence_no, 0) + 1, '2026-12-03', '00000000-0000-0000-0000-000000004203',
         now(), 'standard', 'receivables', 'document.invoice.sales', '00000000-0000-0000-0000-000000004201', 'USD', 'USD',
         coalesce(c.last_hash, repeat('0', 64)), md5(j::text) || md5(j::text)
    from (select 1) one
    left join public.entity_chain c on c.entity_id = '00000000-0000-0000-0000-000000004204';
$$;
-- Helper: line `n` of journal `j`: `amt` on `acct`, naming `party` and the
-- open item `item` (as a receivables line when it names one).
create function pg_temp.line(j uuid, n integer, acct uuid, amt bigint, party uuid, item uuid) returns void language sql as $$
  insert into public.journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                   dimension_set_id, party_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                   reporting_scale, reporting_amount, tax_code, subledger_kind, subledger_record_id)
  values (gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000004200', '00000000-0000-0000-0000-000000004204',
          '00000000-0000-0000-0000-000000004206', '00000000-0000-0000-0000-000000004203', '2026-12-03', acct,
          encode(sha256(''::bytea), 'hex'), party, 'USD', 2, amt, 2, amt, 2, amt, 'OUT_OF_SCOPE',
          case when item is null then null else 'receivables' end, item);
$$;

-- P1-P3. As the application role in its own organization: a receivables line
-- that names customer A's item must carry customer A. Another party, or none,
-- is refused; A goes through, and the journal commits.
-- P4-P6. The rules from 0007 still hold.
grant flexy_app to current_user;
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000004200', true);
select pg_temp.journal('00000000-0000-0000-0000-000000004251');
select pg_temp.must_refuse('P1 (customer B''s name on customer A''s item)', 'Line % must carry the party of the open item it names',
  $q$select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004211', 100,
                         '00000000-0000-0000-0000-000000004222', '00000000-0000-0000-0000-000000004231')$q$);
select pg_temp.must_refuse('P2 (no party on customer A''s item)', 'Line % must carry the party of the open item it names',
  $q$select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004211', 100,
                         null, '00000000-0000-0000-0000-000000004231')$q$);
select pg_temp.must_refuse('P4 (a control-account line that names no item)', 'Line % posts to a receivables control account without naming its item',
  $q$select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004211', 100,
                         '00000000-0000-0000-0000-000000004221', null)$q$);
select pg_temp.must_refuse('P5 (an item named on a non-control account)', 'Line % names an open item on a non-control account',
  $q$select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004212', 100,
                         '00000000-0000-0000-0000-000000004221', '00000000-0000-0000-0000-000000004231')$q$);
select pg_temp.must_refuse('P6 (an item of another entity)', 'Line % names an open item of another account or entity',
  $q$select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004211', 100,
                         '00000000-0000-0000-0000-000000004221', '00000000-0000-0000-0000-000000004232')$q$);
-- P3. The item's own party goes through.
select pg_temp.line('00000000-0000-0000-0000-000000004251', 1, '00000000-0000-0000-0000-000000004211', 100,
                    '00000000-0000-0000-0000-000000004221', '00000000-0000-0000-0000-000000004231');
select pg_temp.line('00000000-0000-0000-0000-000000004251', 2, '00000000-0000-0000-0000-000000004212', -100, null, null);
commit;
do $$
begin
  if (select count(*) from journal_line where journal_id = '00000000-0000-0000-0000-000000004251') <> 2 then
    raise exception 'FAILED P3: the journal with the item''s own party did not commit';
  end if;
end;
$$;

-- C1. Every trigger function, and every other plpgsql or SQL function in the
-- schema, pins its search path with the temp schema last (review of #107):
-- otherwise a temp table can stand in for a real one inside it (003, 042b).
-- Functions that belong to an extension are left to the extension.
do $$
declare
  bad text;
begin
  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text) into bad
    from pg_proc p
    join pg_language l on l.oid = p.prolang
   where p.pronamespace = 'public'::regnamespace
     and l.lanname in ('plpgsql', 'sql')
     and not exists (select 1 from pg_depend d
                      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
     and not coalesce('search_path=pg_catalog, public, pg_temp' = any (p.proconfig), false);
  if bad is not null then
    raise exception 'FAILED C1: functions without search_path = pg_catalog, public, pg_temp: %', bad;
  end if;
end;
$$;

\echo 'subledger lines: all 3 checks passed'
