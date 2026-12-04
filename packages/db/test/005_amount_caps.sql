-- Amount caps (0018; issue #28 M4). A line above 10^15 minor units either
-- way is refused by the database itself; a line at the cap is fine. Uses the
-- organization and posting 002 created. Everything here rolls back.

-- A journal header and lines with the amounts given, signed as given. It
-- extends the entity's chain (0022 checks that), so the seq argument is no
-- longer used.
create function pg_temp.capped_journal(j uuid, seq int, tx bigint[], fn bigint[], rp bigint[], qty bigint[]) returns void language sql as $$
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  select j, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002d1', '00000000-0000-0000-0000-0000000002e1',
         '00000000-0000-0000-0000-0000000002b1', coalesce(c.last_sequence_no, 0) + 1, '2026-12-03', '00000000-0000-0000-0000-0000000002f1',
         now(), 'standard', 'gl', 'manual_journal', '00000000-0000-0000-0000-0000000002a1', 'USD', 'USD',
         coalesce(c.last_hash, repeat('0', 64)), md5(j::text) || md5(j::text)
    from (select 1) one left join entity_chain c on c.entity_id = '00000000-0000-0000-0000-0000000002e1';
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code, quantity, quantity_scale, unit)
  select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002e1',
         '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1', '2026-12-03',
         case n % 2 when 1 then '00000000-0000-0000-0000-000000000301'::uuid else '00000000-0000-0000-0000-000000000302'::uuid end,
         encode(sha256('org2'::bytea), 'hex'), 'USD', 2, tx[n], 2, fn[n], 2, rp[n], 'OUT_OF_SCOPE',
         qty[n], case when qty[n] is null then null else 0 end, case when qty[n] is null then null else 'bbl' end
    from generate_series(1, cardinality(tx)) as n;
$$;

-- A1. A journal whose lines sit exactly at the cap, one each way, is accepted.
begin;
do $$ begin
  perform pg_temp.capped_journal('00000000-0000-0000-0000-000000005001', 9001,
    array[1000000000000000, -1000000000000000], array[1000000000000000, -1000000000000000],
    array[1000000000000000, -1000000000000000], array[1000000000000000, -1000000000000000]);
end; $$;
set constraints all immediate;
rollback;

-- A2. One minor unit more is refused, for each amount and the quantity, on
-- each side, one line at a time: a constraint that checked only one side
-- would let the other side's line through.
do $$
declare
  c record;
  over constant bigint := 1000000000000001;
begin
  for c in select what, sign from unnest(array['transaction', 'functional', 'reporting', 'quantity']) as what,
                                  unnest(array[1, -1]) as sign
  loop
    begin
      perform pg_temp.capped_journal('00000000-0000-0000-0000-000000005002', 9002,
        array[case when c.what = 'transaction' then c.sign * over else 100 end],
        array[case when c.what = 'functional' then c.sign * over else 100 end],
        array[case when c.what = 'reporting' then c.sign * over else 100 end],
        array[case when c.what = 'quantity' then c.sign * over end]);
      raise exception 'FAILED A2: a % amount of % was stored', c.what, c.sign * over;
    exception when check_violation then
      if sqlerrm not like '%journal_line_amount_cap%' then raise exception 'FAILED A2 (% %): %', c.what, c.sign, sqlerrm; end if;
    end;
  end loop;
end;
$$;

-- A3. 0018 adds the cap NOT VALID, so lines written before it can't stop the
-- migration (see its notes). Validating is a separate step, and on a
-- database with no line above the cap, such as this one, it succeeds.
do $$ begin
  if (select convalidated from pg_constraint where conname = 'journal_line_amount_cap' and conrelid = 'journal_line'::regclass) then
    raise exception 'FAILED A3: journal_line_amount_cap is validated; 0018 adds it NOT VALID';
  end if;
end; $$;
begin;
alter table journal_line validate constraint journal_line_amount_cap;
rollback;

\echo 'amount caps: refused above 10^15, either way'
