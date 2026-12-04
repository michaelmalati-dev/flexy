-- 0025_open_item_due_dates.sql
-- A new due date re-ages the item (#36 M8; DOC-3). Changing a posted
-- document's due date is a words-only change: nothing posts, and a new
-- version is saved. The open item's due date is kept as dated history: one
-- row here per change, written in the same commit as the document version
-- that made it. open_item rows and journal lines stay as they are; an item
-- reads with its latest row here, or the date it was opened with.

begin;

create table open_item_due_date (
  item_id           uuid not null references open_item(id),
  document_id       uuid not null,
  document_version  integer not null,
  org_id            uuid not null references organization(id),
  -- Null when the new version has no due date.
  due_date          date,
  posting_id        uuid not null references posting(id),
  recorded_at       timestamptz not null,
  primary key (item_id, document_version),
  foreign key (document_id, document_version) references document_version(document_id, version)
);

create trigger open_item_due_date_append_only before update or delete on open_item_due_date
  for each row execute function refuse_change();
create trigger open_item_due_date_no_truncate before truncate on open_item_due_date
  for each statement execute function refuse_change();

-- A due date changes only on an item of the document whose version says so.
-- The search path is pinned and the table is named with its schema, so a
-- temp table called open_item can't stand in for the real one.
create function check_open_item_due_date() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  item record;
begin
  select document_id, org_id into item from public.open_item where id = new.item_id;
  if item.document_id is distinct from new.document_id or item.org_id is distinct from new.org_id then
    raise exception 'Due date for item % names a document that did not open it', new.item_id;
  end if;
  return new;
end;
$$;
create trigger open_item_due_date_own_document before insert on open_item_due_date
  for each row execute function check_open_item_due_date();

grant select, insert on open_item_due_date to flexy_app;

alter table open_item_due_date enable row level security;
create policy org_isolation on open_item_due_date to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
