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

-- The balance check (0014) likewise reads the real journal_line: a temp
-- table of balanced lines can't hide an unbalanced journal.
begin;
create temp table journal_line as select * from public.journal_line where false;
insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                            journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
-- The next journal in its entity's chain (0022).
select '00000000-0000-0000-0000-000000000499', '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-0000000002d1',
       '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002b1', c.last_sequence_no + 1, '2026-12-03',
       '00000000-0000-0000-0000-0000000002f1', now(), 'standard', 'gl', 'manual_journal', '00000000-0000-0000-0000-0000000002a1',
       'USD', 'USD', c.last_hash, repeat('9', 64)
  from public.entity_chain c where c.entity_id = '00000000-0000-0000-0000-0000000002e1';
insert into public.journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                 dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                 reporting_scale, reporting_amount, tax_code)
values (gen_random_uuid(), '00000000-0000-0000-0000-000000000499', 1, '00000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002f1',
        '2026-12-03', '00000000-0000-0000-0000-000000000301', encode(sha256('org2'::bytea), 'hex'), 'USD', 2, 5, 2, 5, 2, 5, 'OUT_OF_SCOPE');
-- Two balanced fake lines for that journal, in the temp table only.
insert into pg_temp.journal_line select * from public.journal_line where journal_id = '00000000-0000-0000-0000-000000000499';
insert into pg_temp.journal_line select * from public.journal_line where journal_id = '00000000-0000-0000-0000-000000000499';
update pg_temp.journal_line set line_no = 2, tx_amount = -5, functional_amount = -5, reporting_amount = -5, id = gen_random_uuid()
  where ctid = (select min(ctid) from pg_temp.journal_line);
do $$
begin
  set constraints all immediate;
  raise exception 'FAILED S2: a temp journal_line hid an unbalanced journal';
exception when others then
  if sqlerrm not like 'JOURNAL_UNBALANCED%' then raise exception 'FAILED S2: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'balance check shadowing: refused'

-- The tax entry guard (0024) likewise reads the real entity: a temp table
-- that says the entity keeps its books in another currency can't let in an
-- entry in the entity's own currency whose functional base isn't its base.
begin;
create temp table entity as select * from public.entity where false;
insert into pg_temp.entity select * from public.entity where id = '00000000-0000-0000-0000-0000000002e1';
update pg_temp.entity set functional_currency = case functional_currency when 'EUR' then 'GBP' else 'EUR' end;
insert into public.tax_code (org_id, code, name, kind) values ('00000000-0000-0000-0000-000000000002', 'ZERO-SHADOW', 'Zero-rated', 'zero_rated');
do $$
begin
  insert into public.tax_entry (id, org_id, entity_id, posting_id, tax_code, direction, kind, currency, base, tax, tax_date, functional_base)
  select gen_random_uuid(), e.org_id, e.id, '00000000-0000-0000-0000-0000000002d1', 'ZERO-SHADOW', 'sales', 'zero_rated', e.functional_currency, -100000, 0, '2026-12-15', -1
    from public.entity e where e.id = '00000000-0000-0000-0000-0000000002e1';
  raise exception 'FAILED S3: a temp entity table let in a functional base that isn''t the base';
exception when others then
  if sqlerrm not like 'TAX_ENTRY_MISMATCH%' then raise exception 'FAILED S3: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'tax entry guard shadowing: refused'
