-- 0022_chain_enforced.sql
-- The database keeps each chain gapless and linked (#23 M4; LED-2, engine
-- invariant 5).
--
-- Until now only PgLedgerStore.commit kept sequence numbers contiguous and
-- each prev_hash equal to the hash before it. Any other writer with the app
-- role could insert journal 999 with any prev_hash, or set a chain head to
-- anything.
--
-- 1. A BEFORE INSERT trigger on journal locks the entity's entity_chain row,
--    requires sequence_no = last_sequence_no + 1 and prev_hash = last_hash,
--    then moves the head to the new journal. A first journal creates the
--    head row (sequence 0, hash of 64 zeros). audit_log does the same
--    against audit_chain, per organization and scope.
-- 2. flexy_app loses INSERT and UPDATE on entity_chain and audit_chain. Only
--    the triggers move a head. They run as the tables' owner (SECURITY
--    DEFINER) with a fixed search path, temp schema last.
-- 3. A commit still needs to lock its chains before it reads anything, and
--    SELECT ... FOR UPDATE needs the UPDATE right. lock_entity_chain() and
--    lock_audit_chain() do that for the app role: they create the head row
--    if it is missing, lock it, and return it. Both work only inside the
--    organization named by app.org_id, and change nothing in an existing row.
--
-- The trigger checks what the database can check: position and linkage. It
-- doesn't recompute a hash from the row's content; the verifier does that
-- (docs/hash-spec.md).
--
-- Existing heads are checked first. If a head disagrees with its entity's
-- last journal (or a scope's last audit entry), this migration stops: that
-- chain needs a person to look at it. A missing head row is created.
--
-- A restore marker that accounts for a gap (invariant 5) isn't built yet.
-- When it is, it needs its own owner-run path through this trigger.
--
-- Dump and restore: pg_dump loads data before it creates triggers, so a full
-- restore isn't checked row by row. A data-only load of journal must come in
-- sequence order, or run with triggers off as the owner.

begin;

-- ---------------------------------------------------------------------------
-- Existing chains: create missing heads, refuse wrong ones.
-- ---------------------------------------------------------------------------
insert into entity_chain (entity_id, org_id, last_sequence_no, last_hash)
  select distinct on (j.entity_id) j.entity_id, j.org_id, j.sequence_no, j.hash
    from journal j order by j.entity_id, j.sequence_no desc
  on conflict (entity_id) do nothing;

insert into audit_chain (org_id, scope_entity_id, last_sequence_no, last_hash)
  select distinct on (a.org_id, a.scope_entity_id) a.org_id, a.scope_entity_id, a.sequence_no, a.hash
    from audit_log a order by a.org_id, a.scope_entity_id, a.sequence_no desc
  on conflict (org_id, scope_entity_id) do nothing;

do $$
declare
  bad text;
begin
  select string_agg(c.entity_id::text, ', ') into bad
    from entity_chain c
    left join lateral (select j.sequence_no, j.hash from journal j where j.entity_id = c.entity_id
                        order by j.sequence_no desc limit 1) j on true
   where c.last_sequence_no <> coalesce(j.sequence_no, 0)
      or c.last_hash <> coalesce(j.hash, repeat('0', 64));
  if bad is not null then
    raise exception 'entity_chain heads disagree with the last journal of entities: %', bad;
  end if;
  select string_agg(c.org_id::text || '/' || coalesce(c.scope_entity_id::text, 'organization'), ', ') into bad
    from audit_chain c
    left join lateral (select a.sequence_no, a.hash from audit_log a
                        where a.org_id = c.org_id and a.scope_entity_id is not distinct from c.scope_entity_id
                        order by a.sequence_no desc limit 1) a on true
   where c.last_sequence_no <> coalesce(a.sequence_no, 0)
      or c.last_hash <> coalesce(a.hash, repeat('0', 64));
  if bad is not null then
    raise exception 'audit_chain heads disagree with the last audit entry of: %', bad;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- The triggers
-- ---------------------------------------------------------------------------
create function journal_extends_chain() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  head record;
begin
  insert into public.entity_chain (entity_id, org_id) values (new.entity_id, new.org_id)
    on conflict (entity_id) do nothing;
  select last_sequence_no, last_hash into head from public.entity_chain where entity_id = new.entity_id for update;
  if new.sequence_no is distinct from head.last_sequence_no + 1 then
    raise exception 'CHAIN_BROKEN: journal % has sequence %, but entity % is at %; the next is %',
      new.id, new.sequence_no, new.entity_id, head.last_sequence_no, head.last_sequence_no + 1
      using errcode = 'P0001';
  end if;
  if new.prev_hash is distinct from head.last_hash then
    raise exception 'CHAIN_BROKEN: journal % doesn''t carry the hash of the journal before it in entity %',
      new.id, new.entity_id using errcode = 'P0001';
  end if;
  update public.entity_chain set last_sequence_no = new.sequence_no, last_hash = new.hash
   where entity_id = new.entity_id;
  return new;
end;
$$;

create trigger journal_extends_chain before insert on journal
  for each row execute function journal_extends_chain();

create function audit_log_extends_chain() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  head record;
begin
  insert into public.audit_chain (org_id, scope_entity_id) values (new.org_id, new.scope_entity_id)
    on conflict (org_id, scope_entity_id) do nothing;
  select last_sequence_no, last_hash into head from public.audit_chain
   where org_id = new.org_id and scope_entity_id is not distinct from new.scope_entity_id for update;
  if new.sequence_no is distinct from head.last_sequence_no + 1 then
    raise exception 'CHAIN_BROKEN: audit entry % has sequence %, but its chain is at %; the next is %',
      new.id, new.sequence_no, head.last_sequence_no, head.last_sequence_no + 1
      using errcode = 'P0001';
  end if;
  if new.prev_hash is distinct from head.last_hash then
    raise exception 'CHAIN_BROKEN: audit entry % doesn''t carry the hash of the entry before it', new.id
      using errcode = 'P0001';
  end if;
  update public.audit_chain set last_sequence_no = new.sequence_no, last_hash = new.hash
   where org_id = new.org_id and scope_entity_id is not distinct from new.scope_entity_id;
  return new;
end;
$$;

create trigger audit_log_extends_chain before insert on audit_log
  for each row execute function audit_log_extends_chain();

-- ---------------------------------------------------------------------------
-- Locking a chain before a commit reads. These never change an existing head.
-- ---------------------------------------------------------------------------
create function lock_entity_chain(p_entity_id uuid)
  returns table (last_sequence_no bigint, last_hash char(64)) language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  org uuid := nullif(current_setting('app.org_id', true), '')::uuid;
begin
  -- This runs as the owner, past row-level security, so it checks the
  -- organization itself.
  if org is null or not exists (select 1 from public.entity e where e.id = p_entity_id and e.org_id = org) then
    raise exception 'CHAIN_LOCK_REFUSED: entity % is not in the current organization', p_entity_id
      using errcode = '42501';
  end if;
  insert into public.entity_chain (entity_id, org_id) values (p_entity_id, org)
    on conflict (entity_id) do nothing;
  return query select c.last_sequence_no, c.last_hash from public.entity_chain c
                where c.entity_id = p_entity_id for update;
end;
$$;

create function lock_audit_chain(p_scope_entity_id uuid)
  returns table (last_sequence_no bigint, last_hash char(64)) language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  org uuid := nullif(current_setting('app.org_id', true), '')::uuid;
begin
  if org is null or not exists (select 1 from public.organization o where o.id = org)
     or (p_scope_entity_id is not null
         and not exists (select 1 from public.entity e where e.id = p_scope_entity_id and e.org_id = org)) then
    raise exception 'CHAIN_LOCK_REFUSED: that audit chain is not in the current organization'
      using errcode = '42501';
  end if;
  insert into public.audit_chain (org_id, scope_entity_id) values (org, p_scope_entity_id)
    on conflict (org_id, scope_entity_id) do nothing;
  return query select c.last_sequence_no, c.last_hash from public.audit_chain c
                where c.org_id = org and c.scope_entity_id is not distinct from p_scope_entity_id for update;
end;
$$;

revoke all on function lock_entity_chain(uuid), lock_audit_chain(uuid),
  journal_extends_chain(), audit_log_extends_chain() from public;
grant execute on function lock_entity_chain(uuid), lock_audit_chain(uuid) to flexy_app;

-- Only the triggers move a head now.
revoke insert, update on entity_chain, audit_chain from flexy_app;

commit;
