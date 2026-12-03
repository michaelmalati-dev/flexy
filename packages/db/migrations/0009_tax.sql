-- 0009_tax.sql
-- Tax codes with components and dated rates, and the tax sub-ledger
-- (LED-15, LED-16). A tax code's components are kept as one versioned JSON
-- value: rates are dated and never edited, and a change adds a version, so a
-- posted document never changes when setup does. Tax entries are written in
-- the same transaction as the journal holding their tax lines.

begin;

alter table tax_code
  add column kind text not null default 'out_of_scope'
    check (kind in ('taxable', 'zero_rated', 'exempt', 'out_of_scope', 'self_assessed')),
  add column components jsonb not null default '[]',
  add column version integer not null default 1 check (version > 0);
update tax_code set kind = 'exempt' where code = 'EXEMPT';

grant update (name, kind, components, version) on tax_code to flexy_app;

create table tax_entry (
  id               uuid primary key,
  org_id           uuid not null references organization(id),
  entity_id        uuid not null references entity(id),
  document_id      uuid references document(id),
  posting_id       uuid not null references posting(id),
  journal_id       uuid references journal(id),
  line_no          integer,
  tax_code         text not null,
  component_id     text,
  authority        text,
  direction        text not null check (direction in ('sales', 'purchase', 'self_assessed_output', 'self_assessed_input')),
  kind             text not null,
  rate             numeric(20, 12),
  currency         char(3) not null references currency(code),
  -- In the document's currency, signed as posted.
  base             bigint not null,
  tax              bigint not null,
  non_recoverable  bigint,
  tax_date         date not null,
  boxes            jsonb,
  -- Set when a return takes the entry; never changed after filing (next slice).
  return_period    text,
  check ((journal_id is null) = (line_no is null)),
  foreign key (org_id, tax_code) references tax_code (org_id, code)
);
create index tax_entry_document on tax_entry (document_id);
create index tax_entry_date on tax_entry (org_id, entity_id, tax_date);

create trigger tax_entry_append_only before update or delete on tax_entry
  for each row execute function refuse_change();
create trigger tax_entry_no_truncate before truncate on tax_entry
  for each statement execute function refuse_change();

grant select, insert on tax_entry to flexy_app;

alter table tax_entry enable row level security;
create policy org_isolation on tax_entry to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
