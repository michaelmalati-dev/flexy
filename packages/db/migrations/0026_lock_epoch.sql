-- 0026_lock_epoch.sql
-- Reopen requests decide only the lock they were made against (CLS-2, #55).
--
-- A period's lock epoch counts the changes to its status or lock holder. A
-- reopen request records the epoch it was made at. Comparing the holder alone
-- missed two cases: the lock handed away and back (A to B to A), and a period
-- reopened and closed again by the same holder. In both, an old request could
-- still reopen the period.
--
-- The engine sets the epochs; the database refuses a status or holder change
-- that doesn't raise the epoch, and an approval of a request whose epoch,
-- holder or period status no longer match.
--
-- Requests that exist when this migration runs get epoch -1, which no period
-- has, so the waiting ones are stale: nothing recorded tells whether their lock has
-- changed since. The engine decides no stale request; the requester asks again.

begin;

alter table period_status add column lock_epoch integer not null default 0 check (lock_epoch >= 0);

create function period_status_lock_epoch() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.lock_epoch < old.lock_epoch then
    raise exception 'LOCK_EPOCH: a period''s lock epoch never goes down' using errcode = 'P0001';
  end if;
  if (new.status, new.lock_holder) is distinct from (old.status, old.lock_holder) and new.lock_epoch <= old.lock_epoch then
    raise exception 'LOCK_EPOCH: a change of a period''s status or lock holder starts a new lock epoch' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger period_status_lock_epoch before update on period_status
  for each row execute function period_status_lock_epoch();

alter table reopen_request add column lock_epoch integer not null default -1;
alter table reopen_request alter column lock_epoch drop default;

-- Only the decision moves; what was asked, of whom, and against which lock never changes.
-- An approval needs the period still closed, by the same holder, at the same epoch.
-- The search path is pinned, so a temp table can't stand in for period_status.
create or replace function reopen_request_decision_only() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'DELETE' or old.state <> 'waiting'
     or (new.entity_id, new.period_id, new.module, new.book_layer_id, new.status, new.reason, new.requested_by, new.lock_holder_id, new.lock_epoch)
        is distinct from (old.entity_id, old.period_id, old.module, old.book_layer_id, old.status, old.reason, old.requested_by, old.lock_holder_id, old.lock_epoch) then
    raise exception 'APPEND_ONLY: a reopen request can only be decided once' using errcode = 'P0001';
  end if;
  if new.state = 'approved' then
    if new.decided_by is distinct from new.lock_holder_id then
      raise exception 'NOT_LOCK_HOLDER: only the period''s lock holder approves a reopen request' using errcode = 'P0001';
    end if;
    perform 1 from period_status p
      where p.entity_id = new.entity_id and p.period_id = new.period_id and p.module = new.module
        and p.book_layer_id = new.book_layer_id and p.status = 'closed'
        and p.lock_holder = new.lock_holder_id and p.lock_epoch = new.lock_epoch
      for share;
    if not found then
      raise exception 'REOPEN_REQUEST_STALE: the period''s status or lock holder changed after this request was made' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

commit;
