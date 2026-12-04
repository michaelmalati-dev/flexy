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

-- Helper: run a statement that must be refused with CHAIN_BROKEN, or with
-- the error `also` names (a LIKE pattern).
create function pg_temp.must_break(what text, stmt text, also text default null) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlerrm like 'CHAIN_BROKEN%' or sqlerrm like also then return; end if;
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
-- A repeat meets the unique key on (entity_id, sequence_no) first: the row
-- is checked against it as it is written, before the trigger runs.
select pg_temp.must_break('C2 (repeat: 2 after 2)', $q$select pg_temp.chain_journal(2, repeat('b', 64), repeat('c', 64))$q$,
  '%"journal_entity_id_sequence_no_key"%');

-- C3. The right sequence number with the wrong previous hash is refused.
select pg_temp.must_break('C3 (made-up prev_hash)', $q$select pg_temp.chain_journal(3, repeat('9', 64), repeat('c', 64))$q$);
select pg_temp.must_break('C3 (prev_hash of an older journal)', $q$select pg_temp.chain_journal(3, repeat('a', 64), repeat('c', 64))$q$);

-- One message for every refusal, with no position or hash in it: if a wrong
-- position read differently from a wrong hash, trying numbers would find
-- where a chain is.
do $$
declare
  by_seq text;
  by_hash text;
begin
  begin
    perform pg_temp.chain_journal(7, repeat('b', 64), repeat('c', 64));
  exception when others then by_seq := regexp_replace(sqlerrm, '[0-9a-f-]{36}', 'J', 'g');
  end;
  begin
    perform pg_temp.chain_journal(3, repeat('9', 64), repeat('c', 64));
  exception when others then by_hash := regexp_replace(sqlerrm, '[0-9a-f-]{36}', 'J', 'g');
  end;
  if by_seq is distinct from 'CHAIN_BROKEN: journal J is not the next in its entity''s chain' or by_hash is distinct from by_seq then
    raise exception 'FAILED C3: a wrong position was told "%", a wrong hash "%"', by_seq, by_hash;
  end if;
end;
$$;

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

  -- An insert that a conflict skips writes no row, so it moves no head (the
  -- review's probe). Each copies an existing row's ID and claims the next
  -- position after it.
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    select j.id, j.org_id, j.posting_id, j.entity_id, j.book_layer_id, 3, j.effective_date, j.period_id, j.recorded_at,
           j.journal_type, j.module, j.source_type, j.posted_by, j.functional_currency, j.reporting_currency, repeat('b', 64), repeat('f', 64)
      from journal j where j.entity_id = '00000000-0000-0000-0000-0000000007e1' and j.sequence_no = 2
  on conflict do nothing;
  insert into audit_log (id, org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
    select a.id, a.org_id, a.scope_entity_id, 3, a.principal_id, a.command, a.target_type, a.target_id, a.recorded_at, repeat('f', 64), repeat('7', 64)
      from audit_log a where a.org_id = '00000000-0000-0000-0000-000000000071' and a.scope_entity_id is null and a.sequence_no = 2
  on conflict do nothing;
  if not exists (select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1'
                    and last_sequence_no = 2 and last_hash = repeat('b', 64)) then
    raise exception 'FAILED C5: a journal insert that wrote no row moved the entity''s head';
  end if;
  if not exists (select 1 from audit_chain where org_id = '00000000-0000-0000-0000-000000000071' and scope_entity_id is null
                    and last_sequence_no = 2 and last_hash = repeat('f', 64)) then
    raise exception 'FAILED C5: an audit insert that wrote no row moved the audit head';
  end if;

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

-- C6. A refusal says nothing about a chain the caller's organization can't
-- see. Organization 72's entity is at sequence 3. Organization 71's app role
-- names that entity at a wrong position, a far one and the one that would
-- come next there, and each time gets exactly the refusal a made-up entity
-- gets. Nothing moves.
insert into principal (id, org_id, kind, name) values ('00000000-0000-0000-0000-0000000007a2', :org2, 'person', 'Other poster');
insert into fiscal_calendar (id, org_id, name, kind) values ('00000000-0000-0000-0000-0000000007c2', :org2, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values ('00000000-0000-0000-0000-0000000007f2', :org2, '00000000-0000-0000-0000-0000000007c2', 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id)
  values ('00000000-0000-0000-0000-0000000007e2', :org2, 'US', 'Other Co', 'USD', '00000000-0000-0000-0000-0000000007c2');
insert into book_layer (id, org_id, code, kind) values ('00000000-0000-0000-0000-0000000007b2', :org2, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type) values
  ('00000000-0000-0000-0000-000000000721', :org2, '1000', 'Cash', 'asset'),
  ('00000000-0000-0000-0000-000000000722', :org2, '4000', 'Sales', 'revenue');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org2) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values ('00000000-0000-0000-0000-0000000007d2', :org2, 'natural', 'chain-2', repeat('d', 64), '00000000-0000-0000-0000-0000000007a2', '{}');
do $$
declare
  prev text := repeat('0', 64);
  h text;
  j uuid;
begin
  for i in 1..3 loop
    j := gen_random_uuid();
    h := md5('chain-72-' || i) || md5('chain-72-' || i);
    insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                         journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
      values (j, '00000000-0000-0000-0000-000000000072', '00000000-0000-0000-0000-0000000007d2', '00000000-0000-0000-0000-0000000007e2',
              '00000000-0000-0000-0000-0000000007b2', i, '2026-12-03', '00000000-0000-0000-0000-0000000007f2', now(),
              'standard', 'gl', 'manual_journal', '00000000-0000-0000-0000-0000000007a2', 'USD', 'USD', prev, h);
    insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                              dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                              reporting_scale, reporting_amount, tax_code)
      select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000072', '00000000-0000-0000-0000-0000000007e2',
             '00000000-0000-0000-0000-0000000007b2', '00000000-0000-0000-0000-0000000007f2', '2026-12-03', a,
             encode(sha256(''::bytea), 'hex'), 'USD', 2, amt, 2, amt, 2, amt, 'OUT_OF_SCOPE'
        from (values (1, '00000000-0000-0000-0000-000000000721'::uuid, 100::bigint),
                     (2, '00000000-0000-0000-0000-000000000722'::uuid, -100::bigint)) v(n, a, amt);
    prev := h;
  end loop;
end;
$$;

-- Helper: what organization 71 is told when its journal names entity e at
-- sequence seq on prev_hash prev. Nothing it tries is kept.
create function pg_temp.refusal_for(e uuid, seq bigint, prev text) returns text language plpgsql as $$
begin
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    values ('00000000-0000-0000-0000-0000000007ff', '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007d1',
            e, '00000000-0000-0000-0000-0000000007b1', seq, '2026-12-03', '00000000-0000-0000-0000-0000000007f1', now(),
            'standard', 'gl', 'manual_journal', '00000000-0000-0000-0000-0000000007a1', 'USD', 'USD', prev,
            md5('c6-probe') || md5('c6-probe'));
  raise exception 'ACCEPTED';
exception when others then
  return sqlerrm;
end;
$$;

do $$
declare
  head_hash text;
  probe record;
  foreign_err text;
  unknown_err text;
begin
  select last_hash into head_hash from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e2';
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000071', true);
  for probe in select * from (values (1::bigint, repeat('0', 64)), (99, repeat('0', 64)), (4, head_hash)) v(seq, prev) loop
    foreign_err := pg_temp.refusal_for('00000000-0000-0000-0000-0000000007e2', probe.seq, probe.prev);
    unknown_err := pg_temp.refusal_for('00000000-0000-0000-0000-0000000007e9', probe.seq, probe.prev);
    if foreign_err = 'ACCEPTED' or foreign_err is distinct from unknown_err then
      raise exception 'FAILED C6: naming another organization''s entity at sequence % was told "%"; a made-up entity was told "%"',
        probe.seq, foreign_err, unknown_err;
    end if;
  end loop;
  reset role;
  if not exists (select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e2'
                    and last_sequence_no = 3 and last_hash = head_hash)
     or exists (select 1 from entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e9') then
    raise exception 'FAILED C6: a refused journal changed a chain head';
  end if;
end;
$$;

\echo 'chains: all 6 checks passed'
