-- A temp table can't stand in for account or open_item inside the subledger
-- line check (0042; see 003 for the same on the 0013 and 0014 triggers). Its
-- own file so it runs in a fresh session: the trigger's plan must be built
-- while the temp table exists. As the application role, which may create
-- temp tables. Uses what 042 left behind: receivables ...4211, sales ...4212,
-- customer A's item ...4231 in the first entity, A's item ...4232 in the
-- second, and customer B ...4222. Each case is one transaction, rolled back.
--
-- Each forged row says what the check would need to hear, so a check that
-- read it would let the line in ("NOT REFUSED").

grant flexy_app to current_user;

-- Helper: journal `j` of the first entity, the next in its chain.
create function pg_temp.shadow_journal(j uuid) returns void language sql as $$
  insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  select j, '00000000-0000-0000-0000-000000004200', '00000000-0000-0000-0000-000000004241', '00000000-0000-0000-0000-000000004204',
         '00000000-0000-0000-0000-000000004206', coalesce(c.last_sequence_no, 0) + 1, '2026-12-03', '00000000-0000-0000-0000-000000004203',
         now(), 'standard', 'receivables', 'document.invoice.sales', '00000000-0000-0000-0000-000000004201', 'USD', 'USD',
         coalesce(c.last_hash, repeat('0', 64)), md5(j::text) || md5(j::text)
    from (select 1) one
    left join public.entity_chain c on c.entity_id = '00000000-0000-0000-0000-000000004204';
$$;
-- Helper: line 1 of journal `j`, 1.00 on receivables, naming `party` and `item`.
create function pg_temp.shadow_line(j uuid, party uuid, item uuid) returns void language sql as $$
  insert into public.journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                   dimension_set_id, party_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                   reporting_scale, reporting_amount, tax_code, subledger_kind, subledger_record_id)
  values (gen_random_uuid(), j, 1, '00000000-0000-0000-0000-000000004200', '00000000-0000-0000-0000-000000004204',
          '00000000-0000-0000-0000-000000004206', '00000000-0000-0000-0000-000000004203', '2026-12-03',
          '00000000-0000-0000-0000-000000004211', encode(sha256(''::bytea), 'hex'), party, 'USD', 2, 100, 2, 100, 2, 100,
          'OUT_OF_SCOPE', case when item is null then null else 'receivables' end, item);
$$;

-- SH1. A temp account table that says receivables is no control account
-- can't let a receivables line in without its open item.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000004200', true);
create temp table account as select * from public.account where false;
insert into pg_temp.account select * from public.account where org_id = '00000000-0000-0000-0000-000000004200';
update pg_temp.account set control_subledger = null;
select pg_temp.shadow_journal('00000000-0000-0000-0000-000000004261');
do $$
begin
  perform pg_temp.shadow_line('00000000-0000-0000-0000-000000004261', '00000000-0000-0000-0000-000000004221', null);
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'Line % posts to a receivables control account without naming its item' then
    raise exception 'FAILED SH1: a temp account table let a receivables line in without its item: %', sqlerrm;
  end if;
end;
$$;
rollback;

-- SH2. A temp open_item table that moves customer A's second-entity item
-- into the first entity can't let a first-entity line name it.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000004200', true);
create temp table open_item as select * from public.open_item where false;
insert into pg_temp.open_item select * from public.open_item where id = '00000000-0000-0000-0000-000000004232';
update pg_temp.open_item set entity_id = '00000000-0000-0000-0000-000000004204';
select pg_temp.shadow_journal('00000000-0000-0000-0000-000000004262');
do $$
begin
  perform pg_temp.shadow_line('00000000-0000-0000-0000-000000004262', '00000000-0000-0000-0000-000000004221',
                              '00000000-0000-0000-0000-000000004232');
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'Line % names an open item of another account or entity' then
    raise exception 'FAILED SH2: a temp open_item table let a line name another entity''s item: %', sqlerrm;
  end if;
end;
$$;
rollback;

-- SH3. A temp open_item table that gives customer A's item to customer B
-- can't let a line carry B's name on A's item.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000004200', true);
create temp table open_item as select * from public.open_item where false;
insert into pg_temp.open_item select * from public.open_item where id = '00000000-0000-0000-0000-000000004231';
update pg_temp.open_item set party_id = '00000000-0000-0000-0000-000000004222';
select pg_temp.shadow_journal('00000000-0000-0000-0000-000000004263');
do $$
begin
  perform pg_temp.shadow_line('00000000-0000-0000-0000-000000004263', '00000000-0000-0000-0000-000000004222',
                              '00000000-0000-0000-0000-000000004231');
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'Line % must carry the party of the open item it names' then
    raise exception 'FAILED SH3: a temp open_item table let a line carry another party on an item: %', sqlerrm;
  end if;
end;
$$;
rollback;

\echo 'subledger line shadowing: refused'
