-- 0002_engine_store.sql
-- What the Postgres store for the posting engine needs beyond 0001:
--   * the rounding account each entity posts conversion residuals to (LED-9)
--   * the due-from and due-to accounts a balancing dimension posts to (ENT-4)
--   * proposals: requests waiting for approval, which never touch the ledger
--     (CTL-4, AI-1, AI-4). A proposal's status changes; a journal's never does.

begin;

alter table entity add column rounding_account_id uuid references account(id);

-- The journal's own description, like a line's: a salted digest here, the
-- words in journal_text where a court order can redact them.
alter table journal add column description_digest char(64) references journal_text(digest);

alter table dimension
  add column due_from_account_id uuid references account(id),
  add column due_to_account_id uuid references account(id),
  add constraint dimension_balancing_accounts
    check (not balancing or (due_from_account_id is not null and due_to_account_id is not null));

create table proposal (
  id             uuid primary key,
  org_id         uuid not null references organization(id),
  key_scope      text not null,
  request_key    text not null,
  request_hash   char(64) not null,
  -- The request as submitted. Amounts are encoded as {"$bigint": "123"}.
  request        jsonb not null,
  snapshot_hash  char(64) not null,
  proposed_by    uuid not null references principal(id),
  status         text not null check (status in ('waiting', 'posted', 'returned', 'rejected')),
  approved_by    uuid[] not null default '{}',
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- A key holds at most one live proposal. A returned or rejected proposal frees it.
create unique index proposal_live_key on proposal (org_id, key_scope, request_key)
  where status in ('waiting', 'posted');

-- A proposal's content never changes; only its status and approvals move.
create function proposal_status_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or new.request is distinct from old.request
     or new.snapshot_hash <> old.snapshot_hash or new.request_hash <> old.request_hash
     or new.proposed_by <> old.proposed_by or new.request_key <> old.request_key then
    raise exception 'APPEND_ONLY: only a proposal''s status and approvals can change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger proposal_status_only before update or delete on proposal
  for each row execute function proposal_status_only();

grant select, insert on proposal to flexy_app;
grant update (status, approved_by, updated_at) on proposal to flexy_app;

alter table proposal enable row level security;
create policy org_isolation on proposal to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
