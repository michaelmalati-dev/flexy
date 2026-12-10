-- 0058_field_sources.sql
-- Defaults and the accuracy count (DIM-3, DIM-5, AI-1, AI-2, AI-8).
--
-- dimension_default: the values a new document line starts from, source 4 of
-- the documents design. An account carries defaults for every entity and may
-- carry its own for one entity; a person carries their own. Setup: each set is
-- replaced whole by an audited command.
--
-- suggestion_outcome: each suggestion on a document line, judged at an
-- approval: kept if the approved value is still the suggested one, changed
-- if a person changed it (a measured miss, AI-1). Rows are written just before
-- the approval's posting, under its request key and hash, and count only once
-- a posting with that key and hash exists; of one suggestion only its latest
-- approval counts. Never changed or removed.
--
-- No function: the append-only guard is 0001's refuse_change(), which reads no table.

begin;

-- A default's value must belong to its dimension.
alter table dimension_value add constraint dimension_value_org_dimension_id_uq unique (org_id, dimension_id, id);

create table dimension_default (
  org_id        uuid not null references organization(id),
  account_id    uuid,
  -- With an account only: the defaults for this entity, ahead of the account's own.
  entity_id     uuid,
  principal_id  uuid,
  dimension_id  uuid not null,
  value_id      uuid not null,
  constraint dimension_default_owner check ((account_id is null) <> (principal_id is null)),
  constraint dimension_default_entity check (entity_id is null or account_id is not null),
  constraint dimension_default_uq unique nulls not distinct (org_id, account_id, entity_id, principal_id, dimension_id),
  constraint dimension_default_account_fk   foreign key (org_id, account_id)   references account (org_id, id),
  constraint dimension_default_entity_fk    foreign key (org_id, entity_id)    references entity (org_id, id),
  constraint dimension_default_principal_fk foreign key (org_id, principal_id) references principal (org_id, id),
  constraint dimension_default_value_fk     foreign key (org_id, dimension_id, value_id) references dimension_value (org_id, dimension_id, id)
);

create table suggestion_outcome (
  org_id          uuid not null references organization(id),
  suggestion_id   uuid not null,
  document_id     uuid not null,
  entity_id       uuid not null,
  party_id        uuid,
  kind            text not null,
  direction       text not null check (direction in ('sales', 'purchase')),
  -- The approval it was judged at: the request key and hash its posting has once it posts.
  approval_key    text not null check (approval_key like 'doc:%:approve'),
  approval_hash   char(64) not null,
  event_count     integer not null check (event_count >= 0),
  version         integer not null check (version >= 1),
  line_no         integer not null check (line_no >= 1),
  field           text not null check (field in ('accountId', 'description', 'unitPrice', 'taxCode') or field like 'dimensions.%'),
  source          text not null check (source in ('item', 'party', 'account', 'user', 'history', 'ai', 'rule', 'template')),
  rule_id         text,
  template_id     text,
  model_version   text,
  suggested       text not null,
  approved        text,
  outcome         text not null check (outcome in ('kept', 'changed')),
  recorded_at     timestamptz not null,
  primary key (org_id, suggestion_id, approval_key, approval_hash),
  constraint suggestion_outcome_judged check ((outcome = 'kept') = (approved is not distinct from suggested)),
  -- An AI suggestion names its model; a rule's or template's names it.
  constraint suggestion_outcome_named check (
    (source <> 'ai' or model_version is not null) and (source <> 'rule' or rule_id is not null) and (source <> 'template' or template_id is not null)),
  constraint suggestion_outcome_document_fk foreign key (org_id, document_id) references document (org_id, id),
  constraint suggestion_outcome_entity_fk   foreign key (org_id, entity_id)   references entity (org_id, id),
  constraint suggestion_outcome_party_fk    foreign key (org_id, party_id)    references party (org_id, id)
);

-- A save reads its party's history, and a captured bill's check its party's bills: through
-- this, by the version's party, rather than through every document of the type (#131).
create index document_version_party on document_version (org_id, (header->>'partyId'));

create trigger suggestion_outcome_append_only before update or delete on suggestion_outcome
  for each row execute function refuse_change();
create trigger suggestion_outcome_no_truncate before truncate on suggestion_outcome
  for each statement execute function refuse_change();

grant select, insert, delete on dimension_default to flexy_app;
grant select, insert on suggestion_outcome to flexy_app;

alter table dimension_default enable row level security;
create policy org_isolation on dimension_default to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
alter table suggestion_outcome enable row level security;
create policy org_isolation on suggestion_outcome to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
