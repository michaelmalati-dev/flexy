-- The database keeps each chain gapless and linked (#23 M4; LED-2). Each
-- block raises an exception, failing the run, if a guarantee does not hold.
-- Uses its own two organizations.

\set org   '''00000000-0000-0000-0000-000000000071'''
\set org2  '''00000000-0000-0000-0000-000000000072'''
\set who   '''00000000-0000-0000-0000-0000000007a1'''
\set cal   '''00000000-0000-0000-0000-0000000007c1'''
\set per   '''00000000-0000-0000-0000-0000000007f1'''
\set ent   '''00000000-0000-0000-0000-0000000007e1'''
\set lay   '''00000000-0000-0000-0000-0000000007b1'''
\set cash  '''00000000-0000-0000-0000-000000000711'''
\set sales '''00000000-0000-0000-0000-000000000712'''
\set post  '''00000000-0000-0000-0000-0000000007d1'''

insert into organization (id, name, reporting_currency) values (:org, 'Chain Org', 'USD'), (:org2, 'Other Chain Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Poster');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type) values
  (:cash, :org, '1000', 'Cash', 'asset'), (:sales, :org, '4000', 'Sales', 'revenue');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'chain-1', repeat('d', 64), :who, '{}');

-- Helper: a balanced journal at a given position in the entity's chain.
create function pg_temp.chain_journal(seq bigint, prev text, h text) returns void language plpgsql as $$
declare
  j uuid := gen_random_uuid();
begin
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    values (j, '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007d1', '00000000-0000-0000-0000-0000000007e1',
            '00000000-0000-0000-0000-0000000007b1', seq, '2026-12-03', '00000000-0000-0000-0000-0000000007f1', now(),
            'standard', 'gl', 'manual_journal', '00000000-0000-0000-0000-0000000007a1', 'USD', 'USD', prev, h);
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
    values (gen_random_uuid(), j, 1, '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007e1',
            '00000000-0000-0000-0000-0000000007b1', '00000000-0000-0000-0000-0000000007f1', '2026-12-03',
            '00000000-0000-0000-0000-000000000711', encode(sha256(''::bytea), 'hex'), 'USD', 2, 100, 2, 100, 2, 100, 'OUT_OF_SCOPE'),
           (gen_random_uuid(), j, 2, '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007e1',
            '00000000-0000-0000-0000-0000000007b1', '00000000-0000-0000-0000-0000000007f1', '2026-12-03',
            '00000000-0000-0000-0000-000000000712', encode(sha256(''::bytea), 'hex'), 'USD', 2, -100, 2, -100, 2, -100, 'OUT_OF_SCOPE');
end;
$$;

-- Helper: an audit entry at a given position in the organization's chain.
create function pg_temp.chain_audit(seq bigint, prev text, h text) returns void language sql as $$
  insert into audit_log (org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
    values ('00000000-0000-0000-0000-000000000071', null, seq, '00000000-0000-0000-0000-0000000007a1', 'test', 'test', 'x', now(), prev, h);
$$;

-- Helper: run a statement that must be refused with CHAIN_BROKEN.
create function pg_temp.must_break(what text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlerrm like 'CHAIN_BROKEN%' then return; end if;
    raise exception 'FAILED %: wrong error: %', what, sqlerrm;
  end;
  raise exception 'FAILED %: accepted', what;
end;
$$;

-- C1. The first journal must be sequence 1 on the zero hash. A first journal
-- that starts anywhere else is refused, with no head row yet.
select pg_temp.must_break('C1 (first journal at 5)', $q$select pg_temp.chain_journal(5, repeat('0', 64), repeat('a', 64))$q$);
select pg_temp.must_break('C1 (first journal on a made-up hash)', $q$select pg_temp.chain_journal(1, repeat('9', 64), repeat('a', 64))$q$);

-- Two journals that extend the chain commit, and the head follows them.
begin;
select pg_temp.chain_journal(1, repeat('0', 64), repeat('a', 64));
select pg_temp.chain_journal(2, repeat('a', 64), repeat('b', 64));
commit;
do $$
begin
  if not exists (select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1'
                    and last_sequence_no = 2 and last_hash = repeat('b', 64)) then
    raise exception 'FAILED C1: the head did not follow the journals';
  end if;
end;
$$;

-- C2. A gap, a repeat and a step back are refused.
select pg_temp.must_break('C2 (gap: 999 after 2)', $q$select pg_temp.chain_journal(999, repeat('b', 64), repeat('c', 64))$q$);
select pg_temp.must_break('C2 (gap: 4 after 2)', $q$select pg_temp.chain_journal(4, repeat('b', 64), repeat('c', 64))$q$);
select pg_temp.must_break('C2 (repeat: 2 after 2)', $q$select pg_temp.chain_journal(2, repeat('b', 64), repeat('c', 64))$q$);

-- C3. The right sequence number with the wrong previous hash is refused.
select pg_temp.must_break('C3 (made-up prev_hash)', $q$select pg_temp.chain_journal(3, repeat('9', 64), repeat('c', 64))$q$);
select pg_temp.must_break('C3 (prev_hash of an older journal)', $q$select pg_temp.chain_journal(3, repeat('a', 64), repeat('c', 64))$q$);

-- A refused journal leaves the head where it was.
do $$
begin
  if not exists (select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1'
                    and last_sequence_no = 2 and last_hash = repeat('b', 64)) then
    raise exception 'FAILED C3: a refused journal moved the head';
  end if;
end;
$$;

-- C4. The audit chain: same rules.
select pg_temp.must_break('C4 (first audit entry at 2)', $q$select pg_temp.chain_audit(2, repeat('0', 64), repeat('e', 64))$q$);
select pg_temp.chain_audit(1, repeat('0', 64), repeat('e', 64));
select pg_temp.must_break('C4 (audit gap)', $q$select pg_temp.chain_audit(3, repeat('e', 64), repeat('f', 64))$q$);
select pg_temp.must_break('C4 (audit wrong prev_hash)', $q$select pg_temp.chain_audit(2, repeat('1', 64), repeat('f', 64))$q$);
select pg_temp.chain_audit(2, repeat('e', 64), repeat('f', 64));

-- C5. The application role can't write a chain head, but its journals still
-- move it through the trigger, and it can lock its own chains only.
grant flexy_app to current_user;
do $$
declare
  stmt text;
  n bigint;
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000071', true);
  foreach stmt in array array[
    $q$update entity_chain set last_sequence_no = 5 where entity_id = '00000000-0000-0000-0000-0000000007e1'$q$,
    $q$update entity_chain set last_hash = repeat('9', 64) where entity_id = '00000000-0000-0000-0000-0000000007e1'$q$,
    $q$insert into entity_chain (entity_id, org_id, last_sequence_no) values (gen_random_uuid(), '00000000-0000-0000-0000-000000000071', 5)$q$,
    $q$delete from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1'$q$,
    $q$select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1' for update$q$,
    $q$update audit_chain set last_sequence_no = 9 where org_id = '00000000-0000-0000-0000-000000000071'$q$,
    $q$insert into audit_chain (org_id, scope_entity_id, last_sequence_no) values ('00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007e1', 7)$q$,
    $q$delete from audit_chain where org_id = '00000000-0000-0000-0000-000000000071'$q$
  ] loop
    begin
      execute stmt;
      raise exception 'FAILED C5: the app role ran: %', stmt;
    exception when insufficient_privilege then null;
    end;
  end loop;

  -- Locking its own chains works and returns the head.
  select last_sequence_no into n from lock_entity_chain('00000000-0000-0000-0000-0000000007e1');
  if n is distinct from 2 then raise exception 'FAILED C5: lock_entity_chain returned %', n; end if;
  select last_sequence_no into n from lock_audit_chain(null);
  if n is distinct from 2 then raise exception 'FAILED C5: lock_audit_chain returned %', n; end if;

  -- The app role's own journal extends the chain through the trigger ...
  perform pg_temp.chain_journal(3, repeat('b', 64), repeat('c', 64));
  select last_sequence_no into n from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1';
  if n is distinct from 3 then raise exception 'FAILED C5: the app role''s journal did not move the head'; end if;
  -- ... and a gap is refused for it too.
  perform pg_temp.must_break('C5 (app role gap)', $q$select pg_temp.chain_journal(9, repeat('c', 64), repeat('d', 64))$q$);

  -- Another organization's chains can't be locked or created.
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000072', true);
  begin
    perform lock_entity_chain('00000000-0000-0000-0000-0000000007e1');
    raise exception 'FAILED C5: locked another organization''s entity chain';
  exception when insufficient_privilege then null;
  end;
  begin
    perform lock_audit_chain('00000000-0000-0000-0000-0000000007e1');
    raise exception 'FAILED C5: locked an audit chain scoped to another organization''s entity';
  exception when insufficient_privilege then null;
  end;
  perform set_config('app.org_id', '', true);
  begin
    perform lock_entity_chain('00000000-0000-0000-0000-0000000007e1');
    raise exception 'FAILED C5: locked a chain with no organization set';
  exception when insufficient_privilege then null;
  end;
  reset role;
end;
$$;

\echo 'chains: all 5 checks passed'
