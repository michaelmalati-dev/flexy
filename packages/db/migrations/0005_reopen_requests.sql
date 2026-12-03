-- 0005_reopen_requests.sql
-- Reopening a closed period needs its lock holder (CLS-2). Anyone else asks;
-- the lock holder approves or rejects. Each step is also an audit entry.

begin;

create table reopen_request (
  id              uuid primary key,
  org_id          uuid not null references organization(id),
  entity_id       uuid not null references entity(id),
  period_id       uuid not null references fiscal_period(id),
  module          text not null,
  book_layer_id   uuid not null references book_layer(id),
  status          text not null check (status in ('open', 'soft_closed')),
  reason          text not null,
  requested_by    uuid not null references principal(id),
  lock_holder_id  uuid not null references principal(id),
  state           text not null check (state in ('waiting', 'approved', 'rejected')),
  decided_by      uuid references principal(id),
  created_at      timestamptz not null default now(),
  decided_at      timestamptz
);

-- Only the decision moves; what was asked, and of whom, never changes.
create function reopen_request_decision_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.state <> 'waiting'
     or (new.entity_id, new.period_id, new.module, new.book_layer_id, new.status, new.reason, new.requested_by, new.lock_holder_id)
        is distinct from (old.entity_id, old.period_id, old.module, old.book_layer_id, old.status, old.reason, old.requested_by, old.lock_holder_id) then
    raise exception 'APPEND_ONLY: a reopen request can only be decided once' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger reopen_request_decision_only before update or delete on reopen_request
  for each row execute function reopen_request_decision_only();

grant select, insert on reopen_request to flexy_app;
grant update (state, decided_by, decided_at) on reopen_request to flexy_app;

alter table reopen_request enable row level security;
create policy org_isolation on reopen_request to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
