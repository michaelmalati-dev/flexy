-- 0007_open_items.sql
-- M2 slice 2: approval posts a document's journal, issues its number and
-- opens what is owed in one commit (invariant 12). Open items are the
-- subledger records control-account lines name (invariant 10, CLS-11).
-- What is still open is the sum of the lines that name an item, never a
-- stored balance.

begin;

create table open_item (
  id                  uuid primary key,
  org_id              uuid not null references organization(id),
  entity_id           uuid not null references entity(id),
  party_id            uuid not null references party(id),
  control_account_id  uuid not null references account(id),
  subledger           text not null,
  currency            char(3) not null references currency(code),
  document_id         uuid references document(id),
  due_date            date,
  opened_on           date not null
);
create index open_item_document on open_item (document_id);
create index open_item_party on open_item (org_id, party_id);

create trigger open_item_append_only before update or delete on open_item
  for each row execute function refuse_change();
create trigger open_item_no_truncate before truncate on open_item
  for each statement execute function refuse_change();

-- journal_line has carried subledger_kind and subledger_record_id since 0001;
-- the record is now an open item.
alter table journal_line
  add constraint journal_line_subledger_record_fk foreign key (subledger_record_id) references open_item(id);
create index journal_line_subledger_record on journal_line (subledger_record_id) where subledger_record_id is not null;

-- A line names an item exactly when its account is a control account, and the
-- item belongs to that account and entity.
create function check_subledger_line() returns trigger language plpgsql as $$
declare
  control text;
  item record;
begin
  select control_subledger into control from account where id = new.account_id;
  if control is null then
    if new.subledger_record_id is not null then
      raise exception 'Line % names an open item on a non-control account', new.line_no;
    end if;
    return new;
  end if;
  if new.subledger_record_id is null or new.subledger_kind is distinct from control then
    raise exception 'Line % posts to a % control account without naming its item', new.line_no, control;
  end if;
  select control_account_id, entity_id into item from open_item where id = new.subledger_record_id;
  if item.control_account_id is distinct from new.account_id or item.entity_id is distinct from new.entity_id then
    raise exception 'Line % names an open item of another account or entity', new.line_no;
  end if;
  return new;
end;
$$;
create trigger journal_line_subledger before insert on journal_line
  for each row execute function check_subledger_line();

-- The document's posting state, moved only by the posting commit.
alter table document
  add column event_count integer not null default 0 check (event_count >= 0),
  add column journal_ids uuid[] not null default '{}';

grant select, insert on open_item to flexy_app;
grant update (event_count, journal_ids) on document to flexy_app;

alter table open_item enable row level security;
create policy org_isolation on open_item to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
