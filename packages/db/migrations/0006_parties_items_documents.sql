-- 0006_parties_items_documents.sql
-- M2 slice 1: parties, items, documents and their versions, and number
-- sequences (DOC-1, DOC-3, DOC-4, DOC-19). Drafts post nothing.

begin;

-- A party's roles live in party_role now; kind stays only for rows written before.
alter table party
  alter column kind drop not null,
  add column tax_id text,
  add column email text,
  add column parent_id uuid references party(id),
  add column archived boolean not null default false;

create table party_role (
  party_id            uuid not null references party(id),
  org_id              uuid not null references organization(id),
  role                text not null check (role in ('customer', 'supplier', 'employee')),
  control_account_id  uuid not null references account(id),
  terms_days          integer not null check (terms_days between 0 and 3650),
  currency            char(3) references currency(code),
  default_account_id  uuid references account(id),
  default_tax_code    text,
  default_dimensions  jsonb not null default '{}',
  primary key (party_id, role)
);

create table item (
  id                  uuid primary key,
  org_id              uuid not null references organization(id),
  code                text not null,
  name                text not null,
  unit                text not null,
  -- Exact decimals as entered, never float (LED-9).
  sale_price          numeric(30, 12),
  purchase_price      numeric(30, 12),
  currency            char(3) not null references currency(code),
  income_account_id   uuid references account(id),
  expense_account_id  uuid references account(id),
  sales_tax_code      text,
  purchase_tax_code   text,
  tracked             boolean not null default false,
  archived            boolean not null default false,
  version             integer not null default 1,
  unique (org_id, code)
);

create table document (
  id               uuid primary key,
  org_id           uuid not null references organization(id),
  kind             text not null check (kind in ('invoice', 'credit_note', 'quote', 'order', 'expense_claim')),
  direction        text not null check (direction in ('sales', 'purchase')),
  entity_id        uuid not null references entity(id),
  status           text not null check (status in ('draft', 'submitted', 'approved', 'voided', 'deleted')),
  number           text,
  current_version  integer not null check (current_version > 0),
  flags            jsonb not null default '{"sent": false, "disputed": false, "onHold": false}',
  created_by       uuid not null references principal(id),
  created_at       timestamptz not null,
  unique (org_id, entity_id, kind, direction, number)
);

-- Every save is a new version, and a version never changes.
create table document_version (
  document_id  uuid not null references document(id),
  version      integer not null,
  org_id       uuid not null references organization(id),
  header       jsonb not null,
  lines        jsonb not null,
  subtotal     bigint not null,
  saved_by     uuid not null references principal(id),
  saved_at     timestamptz not null,
  primary key (document_id, version)
);

create trigger document_version_append_only before update or delete on document_version
  for each row execute function refuse_change();

-- A number, once issued, is never reused and never moves.
create function document_number_fixed() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'APPEND_ONLY: documents are never deleted; a draft is marked deleted' using errcode = 'P0001';
  end if;
  if old.number is not null and new.number is distinct from old.number then
    raise exception 'APPEND_ONLY: a document number never changes' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger document_number_fixed before update or delete on document
  for each row execute function document_number_fixed();

-- Gapless numbering per entity and sequence key, such as INV or BILL.
create table number_sequence (
  org_id     uuid not null references organization(id),
  entity_id  uuid not null references entity(id),
  key        text not null,
  last_value bigint not null default 0,
  primary key (entity_id, key)
);

grant select, insert on party_role, item, document, document_version, number_sequence to flexy_app;
grant update, delete on party_role to flexy_app;
grant update on item, number_sequence to flexy_app;
grant update (status, current_version, number, flags) on document to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['party_role', 'item', 'document', 'document_version', 'number_sequence'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
