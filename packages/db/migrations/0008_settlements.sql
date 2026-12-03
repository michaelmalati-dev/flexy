-- 0008_settlements.sql
-- M2 slice 3: settlements pair a debit open item with a credit open item of
-- one party and move an amount off both. They are never edited; a release
-- is a second row with the amounts negated. What is still open on an item
-- is its lines less its settlements, never a stored balance.

begin;

-- A settlement's currency difference posts as its own journal type.
alter table journal drop constraint journal_journal_type_check;
alter table journal add constraint journal_journal_type_check check (journal_type in (
  'standard', 'reversal', 'opening', 'revaluation', 'translation',
  'elimination', 'allocation', 'migration', 'repair', 'restore_marker', 'closing', 'settlement'));

alter table open_item
  add column kind text,
  add column reference text;

create table settlement (
  id                      uuid primary key,
  org_id                  uuid not null references organization(id),
  entity_id               uuid not null references entity(id),
  type                    text not null check (type in ('cash', 'credit_note', 'deposit', 'discount', 'write_off', 'netting')),
  debit_item_id           uuid not null references open_item(id),
  credit_item_id          uuid not null references open_item(id),
  -- In the items' currency. Positive; negative only on a release.
  amount                  bigint not null,
  -- The home-currency value moved off each item.
  functional_amount       bigint not null,
  settlement_date         date not null,
  releases_settlement_id  uuid unique references settlement(id),
  posting_id              uuid not null references posting(id),
  difference_journal_id   uuid references journal(id),
  recorded_at             timestamptz not null,
  check (debit_item_id <> credit_item_id),
  check ((releases_settlement_id is null) = (amount > 0))
);
create index settlement_debit_item on settlement (debit_item_id);
create index settlement_credit_item on settlement (credit_item_id);

create trigger settlement_append_only before update or delete on settlement
  for each row execute function refuse_change();
create trigger settlement_no_truncate before truncate on settlement
  for each statement execute function refuse_change();

grant select, insert on settlement to flexy_app;

alter table settlement enable row level security;
create policy org_isolation on settlement to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
