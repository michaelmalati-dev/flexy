-- A temp table can't stand in for a real table inside the chain triggers or
-- the chain lock functions (0022; see 003 for the same check on the 0013 and
-- 0014 triggers). Its own file so it runs in a fresh session: a function's
-- plan must be built while the temp tables exist. Uses the organization and
-- the chains 007 left behind: entity ...7e1 at sequence 3, hash ccc...; the
-- organization's audit chain at 2, hash fff...; and organization 72's entity
-- ...7e2. Everything rolls back.

begin;

-- Forged heads: the entity chain "at 998", the audit chain "at 98". With the
-- real tables' keys, so a function that read them would find its ON CONFLICT
-- target there and go on to use the forged head.
create temp table entity_chain (like public.entity_chain including all);
insert into pg_temp.entity_chain select * from public.entity_chain;
update pg_temp.entity_chain set last_sequence_no = 998, last_hash = repeat('9', 64);
create temp table audit_chain (like public.audit_chain including all);
insert into pg_temp.audit_chain select * from public.audit_chain;
update pg_temp.audit_chain set last_sequence_no = 98, last_hash = repeat('9', 64);
-- A forged entity table that puts organization 72's entity in organization 71.
create temp table entity as select * from public.entity;
update pg_temp.entity set org_id = '00000000-0000-0000-0000-000000000071' where id = '00000000-0000-0000-0000-0000000007e2';

-- H1. A journal that extends the forged head is refused: the trigger read the real one.
do $$
begin
  insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    values (gen_random_uuid(), '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007d1',
            '00000000-0000-0000-0000-0000000007e1', '00000000-0000-0000-0000-0000000007b1', 999, '2026-12-03',
            '00000000-0000-0000-0000-0000000007f1', now(), 'standard', 'gl', 'manual_journal',
            '00000000-0000-0000-0000-0000000007a1', 'USD', 'USD', repeat('9', 64), repeat('8', 64));
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'CHAIN_BROKEN%' then raise exception 'FAILED H1: a temp entity_chain moved the chain head: %', sqlerrm; end if;
end;
$$;

-- H2. The same for an audit entry.
do $$
begin
  insert into public.audit_log (org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
    values ('00000000-0000-0000-0000-000000000071', null, 99, '00000000-0000-0000-0000-0000000007a1', 'test', 'test', 'x', now(),
            repeat('9', 64), repeat('7', 64));
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'CHAIN_BROKEN%' then raise exception 'FAILED H2: a temp audit_chain moved the audit head: %', sqlerrm; end if;
end;
$$;

-- H3. The real next journal and audit entry are still accepted, and move the
-- real heads, not the forged ones.
insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                            journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
  values ('00000000-0000-0000-0000-000000000791', '00000000-0000-0000-0000-000000000071', '00000000-0000-0000-0000-0000000007d1',
          '00000000-0000-0000-0000-0000000007e1', '00000000-0000-0000-0000-0000000007b1', 4, '2026-12-03',
          '00000000-0000-0000-0000-0000000007f1', now(), 'standard', 'gl', 'manual_journal',
          '00000000-0000-0000-0000-0000000007a1', 'USD', 'USD', repeat('c', 64), repeat('8', 64));
insert into public.audit_log (org_id, scope_entity_id, sequence_no, principal_id, command, target_type, target_id, recorded_at, prev_hash, hash)
  values ('00000000-0000-0000-0000-000000000071', null, 3, '00000000-0000-0000-0000-0000000007a1', 'test', 'test', 'x', now(),
          repeat('f', 64), repeat('7', 64));
do $$
begin
  if not exists (select 1 from public.entity_chain where entity_id = '00000000-0000-0000-0000-0000000007e1' and last_sequence_no = 4)
     or not exists (select 1 from public.audit_chain where org_id = '00000000-0000-0000-0000-000000000071'
                       and scope_entity_id is null and last_sequence_no = 3) then
    raise exception 'FAILED H3: the real heads did not move';
  end if;
  if exists (select 1 from pg_temp.entity_chain where last_sequence_no <> 998)
     or exists (select 1 from pg_temp.audit_chain where last_sequence_no <> 98) then
    raise exception 'FAILED H3: a trigger wrote to a temp table';
  end if;
end;
$$;

-- H4. The lock functions read the real entity table and the real heads.
do $$
declare
  n bigint;
begin
  -- The forged entity table says organization 72's entity is organization 71's. It isn't.
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000071', true);
  begin
    perform public.lock_entity_chain('00000000-0000-0000-0000-0000000007e2');
    raise exception 'FAILED H4: a temp entity table let another organization lock the chain';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.lock_audit_chain('00000000-0000-0000-0000-0000000007e2');
    raise exception 'FAILED H4: a temp entity table let another organization lock an entity''s audit chain';
  exception when insufficient_privilege then null;
  end;
  select last_sequence_no into n from public.lock_entity_chain('00000000-0000-0000-0000-0000000007e1');
  if n is distinct from 4 then raise exception 'FAILED H4: lock_entity_chain returned the forged head (%)', n; end if;
  select last_sequence_no into n from public.lock_audit_chain(null);
  if n is distinct from 3 then raise exception 'FAILED H4: lock_audit_chain returned the forged head (%)', n; end if;
end;
$$;

rollback;

\echo 'chain shadowing: refused'
