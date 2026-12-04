-- A row references only its own organization's records, and a settlement
-- only its own entity's open items (#23 M2; ENT-1, LED-2). Each block raises
-- an exception, failing the run, if a guarantee does not hold. Uses its own
-- two organizations. Everything runs as the owner: foreign keys bind every
-- role.

-- The same records in both organizations. IDs end in the organization's digit.
create function pg_temp.fk_fixture(o uuid, n text) returns void language plpgsql as $$
declare
  p text := '00000000-0000-0000-0000-0000000006';
  who uuid := (p || 'a' || n)::uuid;
  cal uuid := (p || 'c' || n)::uuid;
  per uuid := (p || 'f' || n)::uuid;
  ent uuid := (p || 'e' || n)::uuid;
  en2 uuid := (p || '9' || n)::uuid;
  lay uuid := (p || 'b' || n)::uuid;
  acc uuid := (p || '1' || n)::uuid;
  ac2 uuid := (p || '2' || n)::uuid;
  pty uuid := (p || '3' || n)::uuid;
  pst uuid := (p || 'd' || n)::uuid;
  doc uuid := (p || '4' || n)::uuid;
  it1 uuid := (p || '5' || n)::uuid;
  it2 uuid := (p || '6' || n)::uuid;
  it3 uuid := (p || '7' || n)::uuid;
  jnl uuid := (p || '8' || n)::uuid;
  empty_set text := encode(sha256(''::bytea), 'hex');
begin
  insert into principal (id, org_id, kind, name) values (who, o, 'person', 'Poster');
  insert into fiscal_calendar (id, org_id, name, kind) values (cal, o, 'Calendar', 'monthly');
  insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
    values (per, o, cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
  insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values
    (ent, o, 'US', 'US Co', 'USD', cal), (en2, o, 'US2', 'US Two', 'USD', cal);
  insert into book_layer (id, org_id, code, kind) values (lay, o, 'BASE', 'base');
  insert into account (id, org_id, code, name, account_type) values
    (acc, o, '1000', 'Cash', 'asset'), (ac2, o, '4000', 'Sales', 'revenue');
  insert into party (id, org_id, name) values (pty, o, 'Customer');
  insert into dimension_set (id, org_id) values (empty_set, o) on conflict do nothing;
  insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
    values (pst, o, 'natural', 'fk-' || n, repeat('c', 64), who, '{}');
  insert into document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at)
    values (doc, o, 'invoice', 'sales', ent, 'draft', 1, who, now());
  -- Two items in the first entity, one in the second.
  insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, document_id, opened_on) values
    (it1, o, ent, pty, acc, 'receivables', 'USD', doc, '2026-12-03'),
    (it2, o, ent, pty, acc, 'receivables', 'USD', null, '2026-12-03'),
    (it3, o, en2, pty, acc, 'receivables', 'USD', null, '2026-12-03');
  -- One posted, balanced journal: the first in its entity's chain.
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    values (jnl, o, pst, ent, lay, 1, '2026-12-03', per, now(), 'standard', 'gl', 'manual_journal', who, 'USD', 'USD',
            repeat('0', 64), repeat('6', 63) || n);
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
    values (gen_random_uuid(), jnl, 1, o, ent, lay, per, '2026-12-03', acc, empty_set, 'USD', 2, 100, 2, 100, 2, 100, 'OUT_OF_SCOPE'),
           (gen_random_uuid(), jnl, 2, o, ent, lay, per, '2026-12-03', ac2, empty_set, 'USD', 2, -100, 2, -100, 2, -100, 'OUT_OF_SCOPE');
  -- A settlement that is fine: both items in its own entity.
  insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount,
                          settlement_date, posting_id, recorded_at)
    values ((p || '0' || n)::uuid, o, ent, 'cash', it1, it2, 100, 100, '2026-12-03', pst, now());
end;
$$;

insert into organization (id, name, reporting_currency) values
  ('00000000-0000-0000-0000-000000000061', 'Key Org A', 'USD'), ('00000000-0000-0000-0000-000000000062', 'Key Org B', 'USD');
begin;
select pg_temp.fk_fixture('00000000-0000-0000-0000-000000000061', '1');
commit;
begin;
select pg_temp.fk_fixture('00000000-0000-0000-0000-000000000062', '2');
commit;

-- F1. Rows of organization A that name a record of organization B are refused.
-- F2. A settlement naming an item of another entity of its own organization is refused.
do $$
declare
  a text := '''00000000-0000-0000-0000-000000000061''';
  p text := '00000000-0000-0000-0000-0000000006';
  c record;
  -- %1$s = A's org_id; A's records end in 1, B's in 2.
  journal_cols text := 'insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
      journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash, reverses_journal_id) values (gen_random_uuid(), ';
  journal_mid text := ', 2, ''2026-12-03'', ''00000000-0000-0000-0000-0000000006f1'', now(), ''standard'', ''gl'', ''manual_journal'', ';
  journal_end text := ', ''USD'', ''USD'', repeat(''6'', 63) || ''1'', repeat(''f'', 64), ';
  settlement_cols text := 'insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount,
      settlement_date, posting_id, recorded_at, difference_journal_id, tax_journal_id, releases_settlement_id) values (gen_random_uuid(), ';
begin
  for c in
    select * from (values
      ('party_role: party',
       'insert into party_role (party_id, org_id, role, control_account_id, terms_days) values (''' || p || '32'', ' || a || ', ''customer'', ''' || p || '11'', 30)'),
      ('party_role: control account',
       'insert into party_role (party_id, org_id, role, control_account_id, terms_days) values (''' || p || '31'', ' || a || ', ''customer'', ''' || p || '12'', 30)'),
      ('party_role: default account',
       'insert into party_role (party_id, org_id, role, control_account_id, terms_days, default_account_id) values (''' || p || '31'', ' || a || ', ''customer'', ''' || p || '11'', 30, ''' || p || '22'')'),
      ('open_item: entity',
       'insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on) values (gen_random_uuid(), ' || a || ', ''' || p || 'e2'', ''' || p || '31'', ''' || p || '11'', ''receivables'', ''USD'', ''2026-12-03'')'),
      ('open_item: party',
       'insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on) values (gen_random_uuid(), ' || a || ', ''' || p || 'e1'', ''' || p || '32'', ''' || p || '11'', ''receivables'', ''USD'', ''2026-12-03'')'),
      ('open_item: control account',
       'insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on) values (gen_random_uuid(), ' || a || ', ''' || p || 'e1'', ''' || p || '31'', ''' || p || '12'', ''receivables'', ''USD'', ''2026-12-03'')'),
      ('open_item: document',
       'insert into open_item (id, org_id, entity_id, party_id, control_account_id, subledger, currency, opened_on, document_id) values (gen_random_uuid(), ' || a || ', ''' || p || 'e1'', ''' || p || '31'', ''' || p || '11'', ''receivables'', ''USD'', ''2026-12-03'', ''' || p || '42'')'),
      ('journal: posting',
       journal_cols || a || ', ''' || p || 'd2'', ''' || p || 'e1'', ''' || p || 'b1''' || journal_mid || '''' || p || 'a1''' || journal_end || 'null)'),
      ('journal: poster',
       journal_cols || a || ', ''' || p || 'd1'', ''' || p || 'e1'', ''' || p || 'b1''' || journal_mid || '''' || p || 'a2''' || journal_end || 'null)'),
      ('journal: reversed journal',
       journal_cols || a || ', ''' || p || 'd1'', ''' || p || 'e1'', ''' || p || 'b1''' || journal_mid || '''' || p || 'a1''' || journal_end || '''' || p || '82'')'),
      ('settlement: debit item of another organization',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '52'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, null)'),
      ('settlement: credit item of another organization',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '62'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, null)'),
      ('settlement: debit item of another entity',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '71'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, null)'),
      ('settlement: credit item of another entity',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '71'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, null)'),
      ('settlement: entity that owns neither item',
       settlement_cols || a || ', ''' || p || '91'', ''cash'', ''' || p || '51'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, null)'),
      ('settlement: posting',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd2'', now(), null, null, null)'),
      ('settlement: difference journal',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), ''' || p || '82'', null, null)'),
      ('settlement: tax journal',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '61'', 1, 1, ''2026-12-03'', ''' || p || 'd1'', now(), null, ''' || p || '82'', null)'),
      ('settlement: released settlement',
       settlement_cols || a || ', ''' || p || 'e1'', ''cash'', ''' || p || '51'', ''' || p || '61'', -100, -100, ''2026-12-03'', ''' || p || 'd1'', now(), null, null, ''' || p || '02'')')
    ) as t(what, stmt)
  loop
    begin
      execute c.stmt;
      raise exception 'FAILED F1: accepted a row naming a foreign record (%)', c.what;
    exception when foreign_key_violation then null;
    end;
  end loop;
end;
$$;

-- F3. The same rows with the organization's own records are accepted, so the
-- refusals above are for the foreign reference and nothing else.
begin;
insert into party_role (party_id, org_id, role, control_account_id, terms_days, default_account_id)
  values ('00000000-0000-0000-0000-000000000631', '00000000-0000-0000-0000-000000000061', 'customer',
          '00000000-0000-0000-0000-000000000611', 30, '00000000-0000-0000-0000-000000000621');
insert into settlement (id, org_id, entity_id, type, debit_item_id, credit_item_id, amount, functional_amount,
                        settlement_date, posting_id, recorded_at, difference_journal_id, tax_journal_id, releases_settlement_id)
  values (gen_random_uuid(), '00000000-0000-0000-0000-000000000061', '00000000-0000-0000-0000-0000000006e1', 'cash',
          '00000000-0000-0000-0000-000000000651', '00000000-0000-0000-0000-000000000661', -100, -100, '2026-12-03',
          '00000000-0000-0000-0000-0000000006d1', now(), '00000000-0000-0000-0000-000000000681',
          '00000000-0000-0000-0000-000000000681', '00000000-0000-0000-0000-000000000601');
commit;

-- F4. On these five tables, every foreign key to a table that has an org_id
-- carries org_id itself. This covers the keys a trigger from 0013 answers
-- first (a line's account, entity, period, layer, party and open item), and
-- any key added later.
do $$
declare
  bad text;
begin
  select string_agg(con.conrelid::regclass || '.' || con.conname, ', ' order by con.conname) into bad
    from pg_constraint con
   where con.contype = 'f'
     and con.conrelid in ('journal'::regclass, 'journal_line'::regclass, 'party_role'::regclass,
                          'open_item'::regclass, 'settlement'::regclass)
     and con.confrelid <> 'organization'::regclass
     and exists (select 1 from pg_attribute a where a.attrelid = con.confrelid and a.attname = 'org_id' and not a.attisdropped)
     and not exists (select 1 from pg_attribute a
                      where a.attrelid = con.conrelid and a.attname = 'org_id' and a.attnum = any (con.conkey));
  if bad is not null then raise exception 'FAILED F4: foreign keys that ignore the organization: %', bad; end if;
end;
$$;

\echo 'composite keys: all 4 checks passed'
