-- Lock epochs (CLS-2, #55; migration 0026). The database refuses:
--   1. a change of a period's status or lock holder that doesn't raise its lock epoch;
--   2. a lock epoch that goes down;
--   3. approving a reopen request made at another epoch, or for a period no longer closed;
--   4. changing the epoch a request was made at.
-- Each block raises an exception, failing the run, if a guarantee does not hold.

\set org   '''00000000-0000-0000-0000-000000002601'''
\set who   '''00000000-0000-0000-0000-000000002602'''
\set cal   '''00000000-0000-0000-0000-000000002603'''
\set per   '''00000000-0000-0000-0000-000000002604'''
\set ent   '''00000000-0000-0000-0000-000000002605'''
\set lay   '''00000000-0000-0000-0000-000000002606'''
\set other '''00000000-0000-0000-0000-000000002607'''

insert into organization (id, name, reporting_currency) values (:org, 'Lock Epoch Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Holder'), (:other, :org, 'person', 'Other');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into period_status (org_id, entity_id, period_id, module, book_layer_id, status, lock_holder, lock_epoch)
  values (:org, :ent, :per, 'gl', :lay, 'closed', :who, 3);
insert into reopen_request (id, org_id, entity_id, period_id, module, book_layer_id, status, reason, requested_by, lock_holder_id, lock_epoch, state)
  values ('00000000-0000-0000-0000-0000000026a1', :org, :ent, :per, 'gl', :lay, 'open', 'old lock', :other, :who, 2, 'waiting'),
         ('00000000-0000-0000-0000-0000000026a2', :org, :ent, :per, 'gl', :lay, 'open', 'this lock', :other, :who, 3, 'waiting'),
         ('00000000-0000-0000-0000-0000000026a3', :org, :ent, :per, 'gl', :lay, 'open', 'this lock too', :other, :who, 3, 'waiting');

do $$
declare
  ent uuid := '00000000-0000-0000-0000-000000002605';
  other uuid := '00000000-0000-0000-0000-000000002607';
begin
  -- 1. A hand-off, or a reopen, at the same epoch.
  begin
    update period_status set lock_holder = other where entity_id = ent;
    raise exception 'FAILED: the lock changed hands without a new epoch';
  exception when others then
    if sqlerrm not like 'LOCK_EPOCH:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  begin
    update period_status set status = 'open', lock_holder = null where entity_id = ent;
    raise exception 'FAILED: the period reopened without a new epoch';
  exception when others then
    if sqlerrm not like 'LOCK_EPOCH:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- 2. An epoch that goes down, even with nothing else changed.
  begin
    update period_status set lock_epoch = 2 where entity_id = ent;
    raise exception 'FAILED: the lock epoch went down';
  exception when others then
    if sqlerrm not like 'LOCK_EPOCH:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- 3. Approving a request made against an earlier lock.
  begin
    update reopen_request set state = 'approved', decided_by = '00000000-0000-0000-0000-000000002602' where id = '00000000-0000-0000-0000-0000000026a1';
    raise exception 'FAILED: a stale reopen request was approved';
  exception when others then
    if sqlerrm not like 'REOPEN_REQUEST_STALE:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- 4. Moving a request to the current epoch.
  begin
    update reopen_request set lock_epoch = 3 where id = '00000000-0000-0000-0000-0000000026a1';
    raise exception 'FAILED: a reopen request changed its lock epoch';
  exception when others then
    if sqlerrm not like 'APPEND_ONLY:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;

  -- What is allowed: a stale request can still be rejected; a current one is
  -- approved, and then the period reopens at a new epoch.
  update reopen_request set state = 'rejected', decided_by = '00000000-0000-0000-0000-000000002602' where id = '00000000-0000-0000-0000-0000000026a1';
  update reopen_request set state = 'approved', decided_by = '00000000-0000-0000-0000-000000002602' where id = '00000000-0000-0000-0000-0000000026a2';
  update period_status set status = 'open', lock_holder = null, lock_epoch = 4 where entity_id = ent;

  -- 3 again. The period is open now, at epoch 4: the other request, made at 3, can't be approved.
  begin
    update reopen_request set state = 'approved', decided_by = '00000000-0000-0000-0000-000000002602' where id = '00000000-0000-0000-0000-0000000026a3';
    raise exception 'FAILED: a request was approved for a period that is no longer closed';
  exception when others then
    if sqlerrm not like 'REOPEN_REQUEST_STALE:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- An update that changes neither status nor holder needs no new epoch.
  update period_status set updated_at = now() where entity_id = ent;
end;
$$;


-- 5. Each condition of an approval on its own: rows that differ from a live
--    request in one respect only.
--    ar: an open period, with the request's holder and epoch.
--    ap: a closed period held by one person at epoch 7.
insert into period_status (org_id, entity_id, period_id, module, book_layer_id, status, lock_holder, lock_epoch)
  values (:org, :ent, :per, 'ar', :lay, 'open', :who, 7),
         (:org, :ent, :per, 'ap', :lay, 'closed', :who, 7);
insert into reopen_request (id, org_id, entity_id, period_id, module, book_layer_id, status, reason, requested_by, lock_holder_id, lock_epoch, state)
  values ('00000000-0000-0000-0000-0000000026b1', :org, :ent, :per, 'ar', :lay, 'open', 'not closed', :other, :who, 7, 'waiting'),
         ('00000000-0000-0000-0000-0000000026b2', :org, :ent, :per, 'ap', :lay, 'open', 'names another holder', :who, :other, 7, 'waiting'),
         ('00000000-0000-0000-0000-0000000026b3', :org, :ent, :per, 'ap', :lay, 'open', 'live', :other, :who, 7, 'waiting');

do $$
declare
  who uuid := '00000000-0000-0000-0000-000000002602';
  other uuid := '00000000-0000-0000-0000-000000002607';
begin
  -- The period isn't closed; holder and epoch match.
  begin
    update reopen_request set state = 'approved', decided_by = who where id = '00000000-0000-0000-0000-0000000026b1';
    raise exception 'FAILED: a request was approved for an open period at its own epoch';
  exception when others then
    if sqlerrm not like 'REOPEN_REQUEST_STALE:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- The request names a holder who doesn't hold the lock; status and epoch match, and that person decides.
  begin
    update reopen_request set state = 'approved', decided_by = other where id = '00000000-0000-0000-0000-0000000026b2';
    raise exception 'FAILED: a request naming someone who is not the holder was approved';
  exception when others then
    if sqlerrm not like 'REOPEN_REQUEST_STALE:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- A live request, approved by someone other than its holder.
  begin
    update reopen_request set state = 'approved', decided_by = other where id = '00000000-0000-0000-0000-0000000026b3';
    raise exception 'FAILED: someone other than the lock holder approved a request';
  exception when others then
    if sqlerrm not like 'NOT_LOCK_HOLDER:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  -- The same request, approved by its holder: it was live all along.
  update reopen_request set state = 'approved', decided_by = who where id = '00000000-0000-0000-0000-0000000026b3';
end;
$$;

\echo 'lock epochs: stale changes refused'
