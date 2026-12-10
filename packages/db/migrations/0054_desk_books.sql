-- Taper Desk Books: which ledger entity and accounts Desk's books use, and a
-- map from a draft request's ID to the document it created, so a retried
-- "save draft" finds its first draft instead of making a second one.
--
-- Nothing here holds money. Invoices, bills, expenses and payments are ledger
-- documents and postings (packages/documents, packages/ledger); this table only
-- says which accounts Desk points them at. The settings are set once and then
-- never change (a different chart means a new organization or a new migration).
-- Team only, same app.desk_scope policy as the rest of Desk.

begin;

create table desk_books (
  org_id                  uuid primary key references organization(id),
  entity_id               uuid not null,
  bank_account_id         uuid not null,
  receivables_account_id  uuid not null,
  payables_account_id     uuid not null,
  card_account_id         uuid not null,
  claims_account_id       uuid not null,
  configured_at           timestamptz not null default now(),
  foreign key (org_id, entity_id) references entity (org_id, id),
  foreign key (org_id, bank_account_id) references account (org_id, id),
  foreign key (org_id, receivables_account_id) references account (org_id, id),
  foreign key (org_id, payables_account_id) references account (org_id, id),
  foreign key (org_id, card_account_id) references account (org_id, id),
  foreign key (org_id, claims_account_id) references account (org_id, id)
);
create trigger desk_books_final before update or delete on desk_books for each row execute function refuse_change();
create trigger desk_books_no_truncate before truncate on desk_books for each statement execute function refuse_change();

-- A draft is not a posting, but a retried save must still not make a second
-- one. The request ID is claimed first; the document ID is filled in once the
-- draft is saved. A refused save gives the claim back.
create table desk_books_draft (
  org_id       uuid not null references organization(id),
  request_id   uuid not null,
  document_id  uuid,
  created_by   uuid not null,
  claimed_at   timestamptz not null default now(),
  primary key (org_id, request_id),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (created_by, org_id) references desk_user (id, org_id)
);
create unique index desk_books_draft_document on desk_books_draft (org_id, document_id) where document_id is not null;

create function desk_books_draft_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login keeps books' using errcode = 'P0001';
    end if;
    return new;
  end if;
  -- Once a claim names its document it is final: it is how a retry finds that draft.
  if old.document_id is not null then
    raise exception 'APPEND_ONLY: a saved draft request does not change' using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
create trigger desk_books_draft_guard before insert or update or delete on desk_books_draft
  for each row execute function desk_books_draft_guard();
create trigger desk_books_draft_no_truncate before truncate on desk_books_draft for each statement execute function refuse_change();

grant select, insert on desk_books to flexy_app;
grant select, insert, delete on desk_books_draft to flexy_app;
grant update (document_id, claimed_at) on desk_books_draft to flexy_app;

alter table desk_books enable row level security;
alter table desk_books_draft enable row level security;
create policy org_isolation on desk_books to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_books as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');
create policy org_isolation on desk_books_draft to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_books_draft as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
