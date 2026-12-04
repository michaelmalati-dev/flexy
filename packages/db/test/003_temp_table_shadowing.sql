-- A temp table can't stand in for a real table inside the ledger triggers
-- (review of #37/#38). Its own file so it runs in a fresh session: the
-- trigger's plan must be built while the temp table exists. Uses the
-- journal 002 posted. One transaction, so the forged stamp names it.

begin;
create temp table journal as select * from public.journal where false;
insert into pg_temp.journal select * from public.journal where id = '00000000-0000-0000-0000-000000000401';
update pg_temp.journal set created_xact = pg_current_xact_id(), created_server = pg_postmaster_start_time();

do $$
begin
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
  values (gen_random_uuid(), '00000000-0000-0000-0000-000000000401', 3, '00000000-0000-0000-0000-000000000002',
          '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1',
          '2026-12-03', '00000000-0000-0000-0000-000000000301', encode(sha256('org2'::bytea), 'hex'),
          'USD', 2, 1, 2, 1, 2, 1, 'OUT_OF_SCOPE');
  raise exception 'FAILED S1: a temp table let a line into a posted journal';
exception when others then
  if sqlerrm not like 'JOURNAL_SEALED%' then raise exception 'FAILED S1: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'temp table shadowing: refused'
