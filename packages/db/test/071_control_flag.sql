-- An account's control flag can't change once the account has posted lines
-- or open items (0071; #119, CLS-11). Each block raises an exception,
-- failing the run, if a guarantee does not hold. Uses its own organization;
-- 071b uses what this file leaves behind. As the application role.
--
-- Mutation check: with the trigger dropped (drop trigger
-- account_control_flag_locked on account), F1 fails.

\set org   '''00000000-0000-0000-0000-000000007200'''
\set who   '''00000000-0000-0000-0000-000000007201'''
\set cal   '''00000000-0000-0000-0000-000000007202'''
\set per   '''00000000-0000-0000-0000-000000007203'''
\set ent   '''00000000-0000-0000-0000-000000007204'''
\set lay   '''00000000-0000-0000-0000-000000007206'''
\set recv  '''00000000-0000-0000-0000-000000007211'''
\set sales '''00000000-0000-0000-0000-000000007212'''
\set fresh '''00000000-0000-0000-0000-000000007213'''
\set plain '''00000000-0000-0000-0000-000000007214'''
\set held  '''00000000-0000-0000-0000-000000007215'''
\set pa    '''00000000-0000-0000-0000-000000007221'''
\set item  '''00000000-0000-0000-0000-000000007231'''
\set lone  '''00000000-0000-0000-0000-000000007232'''
\set post  '''00000000-0000-0000-0000-000000007241'''

insert into organization (id, name, reporting_currency) values (:org, 'Control Flag Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Poster');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
-- Receivables and sales take a posted journal below. "Fresh" is a control
-- account nothing has posted to, "plain" a non-control one, and "held" a
-- non-control account with an open item and no line.
insert into account (id, org_id, code, name, account_type, control_subledger) values
  (:recv, :org, '1100', 'Receivables', 'asset', 'receivables'), (:sales, :org, '4000', 'Sales', 'revenue', null),
  (:fresh, :org, '1200', 'Other receivables', 'asset', 'receivables'), (:plain, :org, '1300', 'Prepaid', 'asset', null),
  (:held, :org, '1400', 'Held', 'asset', null);
insert into party (id, org_id, name) values (:pa, :org, 'Customer A');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'control-flag-1', repeat('d', 64), :who, '{}');
insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on) values
  (:item, :org, :ent, :pa, :recv, 'receivables', 'USD', '2026-12-03'),
  (:lone, :org, :ent, :pa, :held, 'receivables', 'USD', '2026-12-03');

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

-- Helper: a journal of the entity, the next in its chain (0022).
create function pg_temp.journal(j uuid) returns void language sql as $$
  insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  select j, '00000000-0000-0000-0000-000000007200', '00000000-0000-0000-0000-000000007241', '00000000-0000-0000-0000-000000007204',
         '00000000-0000-0000-0000-000000007206', coalesce(c.last_sequence_no, 0) + 1, '2026-12-03', '00000000-0000-0000-0000-000000007203',
         now(), 'standard', 'receivables', 'document.invoice.sales', '00000000-0000-0000-0000-000000007201', 'USD', 'USD',
         coalesce(c.last_hash, repeat('0', 64)), md5(j::text) || md5(j::text)
    from (select 1) one
    left join public.entity_chain c on c.entity_id = '00000000-0000-0000-0000-000000007204';
$$;
-- Helper: line `n` of journal `j`: `amt` on `acct`, naming `party` and the
-- open item `item` (as a receivables line when it names one).
create function pg_temp.line(j uuid, n integer, acct uuid, amt bigint, party uuid, item uuid) returns void language sql as $$
  insert into public.journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                   dimension_set_id, party_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                   reporting_scale, reporting_amount, tax_code, subledger_kind, subledger_record_id)
  values (gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000007200', '00000000-0000-0000-0000-000000007204',
          '00000000-0000-0000-0000-000000007206', '00000000-0000-0000-0000-000000007203', '2026-12-03', acct,
          encode(sha256(''::bytea), 'hex'), party, 'USD', 2, amt, 2, amt, 2, amt, 'OUT_OF_SCOPE',
          case when item is null then null else 'receivables' end, item);
$$;

grant flexy_app to current_user;

-- An invoice, as the application role: receivables names customer A's item.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007200', true);
select pg_temp.journal('00000000-0000-0000-0000-000000007251');
select pg_temp.line('00000000-0000-0000-0000-000000007251', 1, '00000000-0000-0000-0000-000000007211', 100,
                    '00000000-0000-0000-0000-000000007221', '00000000-0000-0000-0000-000000007231');
select pg_temp.line('00000000-0000-0000-0000-000000007251', 2, '00000000-0000-0000-0000-000000007212', -100, null, null);
commit;

begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007200', true);

-- F1. An account with posted lines keeps its flag: off, on, or another subledger.
select pg_temp.must_refuse('F1 (receivables switched off)', 'CONTROL_FLAG_LOCKED: account 1100 has posted lines or open items',
  $q$update account set control_subledger = null where id = '00000000-0000-0000-0000-000000007211'$q$);
select pg_temp.must_refuse('F1 (receivables moved to payables)', 'CONTROL_FLAG_LOCKED: account 1100 has posted lines or open items',
  $q$update account set control_subledger = 'payables' where id = '00000000-0000-0000-0000-000000007211'$q$);
select pg_temp.must_refuse('F1 (sales switched on)', 'CONTROL_FLAG_LOCKED: account 4000 has posted lines or open items',
  $q$update account set control_subledger = 'receivables' where id = '00000000-0000-0000-0000-000000007212'$q$);
-- ... also through the stores' upsert.
select pg_temp.must_refuse('F1 (receivables switched off by an upsert)', 'CONTROL_FLAG_LOCKED: account 1100 has posted lines or open items',
  $q$insert into account (id, org_id, code, name, account_type, control_subledger)
     values ('00000000-0000-0000-0000-000000007211', '00000000-0000-0000-0000-000000007200', '1100', 'Receivables', 'asset', null)
     on conflict (id) do update set control_subledger = excluded.control_subledger$q$);

-- F2. An account with an open item and no line keeps its flag too.
select pg_temp.must_refuse('F2 (an account with only an open item switched on)', 'CONTROL_FLAG_LOCKED: account 1400 has posted lines or open items',
  $q$update account set control_subledger = 'receivables' where id = '00000000-0000-0000-0000-000000007215'$q$);

-- F3. Everything else about an account in use still changes, with the flag
-- left out or restated.
update account set name = 'Trade receivables' where id = :recv;
update account set name = 'Trade debtors', control_subledger = 'receivables' where id = :recv;
update account set name = 'Revenue', control_subledger = null where id = :sales;

-- F4. An account nothing has posted to changes freely, both ways and back.
update account set control_subledger = null where id = :fresh;
update account set control_subledger = 'payables' where id = :fresh;
update account set control_subledger = 'receivables' where id = :fresh;
update account set control_subledger = 'receivables' where id = :plain;
update account set control_subledger = null where id = :plain;

-- F5. The issue's sequence in one transaction, on a control account nothing
-- has posted to: off (allowed, nothing is there yet), a line with no item,
-- and back on. The last step is refused, because the line is there by then.
-- The line check never needs to look again at commit: after an account's
-- first line, its flag doesn't change.
savepoint f5;
update account set control_subledger = null where id = :fresh;
select pg_temp.journal('00000000-0000-0000-0000-000000007252');
select pg_temp.line('00000000-0000-0000-0000-000000007252', 1, '00000000-0000-0000-0000-000000007213', 100, null, null);
select pg_temp.line('00000000-0000-0000-0000-000000007252', 2, '00000000-0000-0000-0000-000000007212', -100, null, null);
select pg_temp.must_refuse('F5 (off, a line with no item, on)', 'CONTROL_FLAG_LOCKED: account 1200 has posted lines or open items',
  $q$update account set control_subledger = 'receivables' where id = '00000000-0000-0000-0000-000000007213'$q$);
rollback to savepoint f5;
-- The other way: a plain account takes a plain line, then can't become a control account.
savepoint f5b;
select pg_temp.journal('00000000-0000-0000-0000-000000007253');
select pg_temp.line('00000000-0000-0000-0000-000000007253', 1, '00000000-0000-0000-0000-000000007214', 100, null, null);
select pg_temp.line('00000000-0000-0000-0000-000000007253', 2, '00000000-0000-0000-0000-000000007212', -100, null, null);
select pg_temp.must_refuse('F5 (a line with no item, then on)', 'CONTROL_FLAG_LOCKED: account 1300 has posted lines or open items',
  $q$update account set control_subledger = 'receivables' where id = '00000000-0000-0000-0000-000000007214'$q$);
rollback to savepoint f5b;
commit;

-- F6. The check must see lines that commit while it waits, so the flag
-- changes only at READ COMMITTED, even on an account nothing has posted to.
begin isolation level repeatable read;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007200', true);
select pg_temp.must_refuse('F6 (a flag change at REPEATABLE READ)', 'CONTROL_FLAG_LOCKED: the subledger account 1200 belongs to changes only in a READ COMMITTED transaction',
  $q$update account set control_subledger = null where id = '00000000-0000-0000-0000-000000007213'$q$);
update account set name = 'Other debtors' where id = :fresh;
rollback;
begin isolation level serializable;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007200', true);
select pg_temp.must_refuse('F6 (a flag change at SERIALIZABLE)', 'CONTROL_FLAG_LOCKED: the subledger account 1200 belongs to changes only in a READ COMMITTED transaction',
  $q$update account set control_subledger = null where id = '00000000-0000-0000-0000-000000007213'$q$);
rollback;

-- F7. The lock on the account's row is taken before the line check reads the
-- flag: BEFORE triggers fire in name order.
do $$
declare
  names text[];
begin
  select array_agg(tgname::text order by tgname) into names from pg_trigger
   where tgrelid = 'public.journal_line'::regclass and not tgisinternal and tgtype & 2 = 2 and tgtype & 4 = 4;
  if array_position(names, 'journal_line_account_flag_held') is null or array_position(names, 'journal_line_subledger') is null
     or array_position(names, 'journal_line_account_flag_held') > array_position(names, 'journal_line_subledger') then
    raise exception 'FAILED F7: journal_line_account_flag_held must fire before journal_line_subledger; BEFORE INSERT triggers in order: %', names;
  end if;
  if not exists (select 1 from pg_trigger where tgrelid = 'public.open_item'::regclass and tgname = 'open_item_account_flag_held') then
    raise exception 'FAILED F7: open_item has no trigger holding its account''s flag';
  end if;
end;
$$;

-- F8. Nothing changed that shouldn't have.
do $$
begin
  if (select array_agg(coalesce(control_subledger, '-') order by code) from account where org_id = '00000000-0000-0000-0000-000000007200')
     is distinct from array['receivables', 'receivables', '-', '-', '-'] then
    raise exception 'FAILED F8: control flags are %',
      (select array_agg(code || '=' || coalesce(control_subledger, '-') order by code) from account where org_id = '00000000-0000-0000-0000-000000007200');
  end if;
end;
$$;

\echo 'control flag: locked once an account is in use'
