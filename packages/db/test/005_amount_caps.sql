-- Amount caps (0018; issue #28 M4). A line above 10^15 minor units is
-- refused by the database itself; a line at the cap is fine. Uses the
-- organization and posting 002 created. Everything here rolls back.

create function pg_temp.capped_journal(j uuid, seq int, tx bigint, fn bigint, rp bigint, qty bigint default null) returns void language sql as $$
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  values (j, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002d1', '00000000-0000-0000-0000-0000000002e1',
          '00000000-0000-0000-0000-0000000002b1', seq, '2026-12-03', '00000000-0000-0000-0000-0000000002f1', now(), 'standard', 'gl',
          'manual_journal', '00000000-0000-0000-0000-0000000002a1', 'USD', 'USD', repeat('0', 64), md5(j::text) || md5(j::text));
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code, quantity, quantity_scale, unit)
  select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002e1',
         '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1', '2026-12-03',
         case n when 1 then '00000000-0000-0000-0000-000000000301'::uuid else '00000000-0000-0000-0000-000000000302'::uuid end,
         encode(sha256('org2'::bytea), 'hex'), 'USD', 2, sign * tx, 2, sign * fn, 2, sign * rp, 'OUT_OF_SCOPE',
         sign * qty, case when qty is null then null else 0 end, case when qty is null then null else 'bbl' end
    from (values (1, 1), (2, -1)) as v(n, sign);
$$;

-- A1. A journal whose lines sit exactly at the cap is accepted.
begin;
do $$ begin perform pg_temp.capped_journal('00000000-0000-0000-0000-000000005001', 9001, 1000000000000000, 1000000000000000, 1000000000000000, 1000000000000000); end; $$;
set constraints all immediate;
rollback;

-- A2. One minor unit more is refused, for each amount and for the quantity.
do $$
declare
  c record;
begin
  for c in select * from (values
      ('transaction', 1000000000000001, 100::bigint, 100::bigint, null::bigint),
      ('functional', 100, 1000000000000001, 100, null),
      ('reporting', 100, 100, 1000000000000001, null),
      ('quantity', 100, 100, 100, 1000000000000001)) as t(what, tx, fn, rp, qty)
  loop
    begin
      perform pg_temp.capped_journal('00000000-0000-0000-0000-000000005002', 9002, c.tx, c.fn, c.rp, c.qty);
      raise exception 'FAILED A2: a % amount above the cap was stored', c.what;
    exception when check_violation then
      if sqlerrm not like '%journal_line_amount_cap%' then raise exception 'FAILED A2 (%): %', c.what, sqlerrm; end if;
    end;
  end loop;
end;
$$;

\echo 'amount caps: refused above 10^15'
