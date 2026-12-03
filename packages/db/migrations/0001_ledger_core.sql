-- 0001_ledger_core.sql
-- Milestone 1: the ledger core.
-- Spec: claude/gl-erp-data-model-posting-engine.md (GL ERP project).
-- Requirements: LED-1 to LED-5, LED-9 to LED-14, ENT-1, ENT-2, ENT-4,
-- DIM-1, DIM-2, DIM-7, CLS-1, CLS-8, CTL-6, AI-4.
--
-- Rules this schema enforces on its own, whatever the application does:
--   * Money is bigint minor units with a scale. No float or real column exists (LED-9).
--   * Journals, lines, postings, dimension sets, text and audit entries are
--     append-only: a trigger refuses UPDATE and DELETE (LED-2).
--   * One reversal per journal (unique reverses_journal_id).
--   * Sequence numbers are unique per entity (LED-2).
--   * Request keys are unique per organization and scope (LED-12).
--   * Account codes are never reused within an organization (LED-13).
--   * Every row carries org_id, and row-level security limits the app role
--     to the organization named in app.org_id.

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Reference data
-- ---------------------------------------------------------------------------

create table currency (
  code         char(3) primary key,
  name         text not null,
  minor_scale  smallint not null check (minor_scale between 0 and 4)
);

insert into currency (code, name, minor_scale) values
  ('USD', 'US dollar', 2), ('EUR', 'Euro', 2), ('GBP', 'Pound sterling', 2),
  ('CAD', 'Canadian dollar', 2), ('AUD', 'Australian dollar', 2), ('MXN', 'Mexican peso', 2),
  ('JPY', 'Japanese yen', 0), ('KWD', 'Kuwaiti dinar', 3), ('CHF', 'Swiss franc', 2),
  ('NZD', 'New Zealand dollar', 2);

-- Account types place an account on the statements (LED-4).
create table account_type (
  code            text primary key,
  name            text not null,
  statement       text not null check (statement in ('balance_sheet', 'profit_and_loss')),
  normal_balance  text not null check (normal_balance in ('debit', 'credit')),
  sort_order      smallint not null
);

insert into account_type (code, name, statement, normal_balance, sort_order) values
  ('asset',     'Asset',     'balance_sheet',   'debit',  10),
  ('liability', 'Liability', 'balance_sheet',   'credit', 20),
  ('equity',    'Equity',    'balance_sheet',   'credit', 30),
  ('revenue',   'Revenue',   'profit_and_loss', 'credit', 40),
  ('expense',   'Expense',   'profit_and_loss', 'debit',  50);

-- ---------------------------------------------------------------------------
-- Organization, entities, books
-- ---------------------------------------------------------------------------

create table organization (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null,
  reporting_currency  char(3) not null references currency(code),
  created_at          timestamptz not null default now()
);

-- Every caller is a named principal (CTL-6, AI-6). No generic system user.
create table principal (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references organization(id),
  kind                text not null check (kind in ('person', 'app', 'api_client', 'rule', 'ai_agent', 'system_job')),
  name                text not null,
  owner_principal_id  uuid references principal(id),
  roles               text[] not null default '{}',
  created_at          timestamptz not null default now(),
  check (kind <> 'ai_agent' or owner_principal_id is not null)
);

create table fiscal_calendar (
  id      uuid primary key default gen_random_uuid(),
  org_id  uuid not null references organization(id),
  name    text not null,
  kind    text not null check (kind in ('monthly', '4-4-5', '4-5-4', '5-4-4', '13x4'))
);

-- An adjustment period shares the year-end date and takes audit entries (CLS-1).
create table fiscal_period (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organization(id),
  calendar_id    uuid not null references fiscal_calendar(id),
  fiscal_year    integer not null,
  period_number  smallint not null,
  kind           text not null check (kind in ('normal', 'adjustment')),
  start_date     date not null,
  end_date       date not null,
  check (end_date >= start_date),
  unique (calendar_id, fiscal_year, period_number)
);

create table entity (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null references organization(id),
  code                  text not null,
  name                  text not null,
  kind                  text not null default 'legal' check (kind in ('legal', 'elimination')),
  functional_currency   char(3) not null references currency(code),
  fiscal_calendar_id    uuid not null references fiscal_calendar(id),
  time_zone             text not null default 'UTC',
  country               char(2),
  open_future_periods   smallint not null default 1 check (open_future_periods >= 1),
  unique (org_id, code)
);

-- A book layer is a slice of the ledger; every journal sits in exactly one (CLS-8).
create table book_layer (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null references organization(id),
  code                   text not null,
  kind                   text not null check (kind in ('base', 'adjustment', 'translation')),
  translation_currency   char(3) references currency(code),
  unique (org_id, code),
  check ((kind = 'translation') = (translation_currency is not null))
);

-- A book is the base layer plus the adjustment layers reports read together.
create table book (
  id      uuid primary key default gen_random_uuid(),
  org_id  uuid not null references organization(id),
  code    text not null,
  name    text not null,
  unique (org_id, code)
);

create table book_layer_member (
  book_id   uuid not null references book(id),
  layer_id  uuid not null references book_layer(id),
  primary key (book_id, layer_id)
);

-- ---------------------------------------------------------------------------
-- Chart of accounts (LED-3, LED-4, LED-5, LED-13)
-- ---------------------------------------------------------------------------

create table account (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references organization(id),
  code                text not null,
  name                text not null,
  account_type        text not null references account_type(code),
  detail_type         text,
  parent_id           uuid references account(id),
  -- Names the subledger that owns the account; manual journals are refused (CLS-11).
  control_subledger   text,
  -- null = any currency; otherwise the one currency this account takes.
  fixed_currency      char(3) references currency(code),
  monetary            boolean not null default true,
  translation_class   text not null default 'closing'
                      check (translation_class in ('closing', 'average', 'historical', 'transaction_date')),
  statistical         boolean not null default false,
  active_from         date not null default '1900-01-01',
  active_to           date,
  -- A dated lock stops posting on or after this date on every path (LED-3).
  locked_from         date,
  version             integer not null default 1,
  unique (org_id, code)
);

-- Codes are never reused: every code an account has ever had is kept here,
-- unique per organization, so an old code stays reserved as an alias (LED-13).
create table account_code_history (
  org_id      uuid not null references organization(id),
  code        text not null,
  account_id  uuid not null references account(id),
  valid_from  date not null,
  valid_to    date,
  primary key (org_id, code)
);

-- The entities allowed to post to an account. No rows = every entity.
create table account_entity (
  account_id  uuid not null references account(id),
  entity_id   uuid not null references entity(id),
  primary key (account_id, entity_id)
);

-- ---------------------------------------------------------------------------
-- Dimensions (DIM-1, DIM-2, DIM-3, DIM-7, ENT-4)
-- ---------------------------------------------------------------------------

create table dimension (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organization(id),
  code             text not null,
  name             text not null,
  value_type       text not null default 'text' check (value_type in ('text', 'date', 'month')),
  balancing        boolean not null default false,
  balancing_from   date,
  version          integer not null default 1,
  unique (org_id, code),
  check (not balancing or balancing_from is not null)
);

create table dimension_value (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references organization(id),
  dimension_id      uuid not null references dimension(id),
  code              text not null,
  name              text not null,
  active_from       date not null default '1900-01-01',
  active_to         date,
  accepts_postings  boolean not null default true,
  attributes        jsonb not null default '{}',
  version           integer not null default 1,
  unique (dimension_id, code)
);

-- Dated parent links, so a restructure never rewrites history (DIM-2, DIM-7).
create table dimension_value_parent (
  value_id         uuid not null references dimension_value(id),
  parent_value_id  uuid not null references dimension_value(id),
  valid_from       date not null,
  valid_to         date,
  primary key (value_id, valid_from)
);

-- A dated instruction to report value A as value B (DIM-7).
create table dimension_value_remap (
  org_id         uuid not null references organization(id),
  from_value_id  uuid not null references dimension_value(id),
  to_value_id    uuid not null references dimension_value(id),
  valid_from     date not null,
  primary key (from_value_id, valid_from)
);

-- Required, optional or not allowed per account; entity_id null = default (DIM-3).
create table account_dimension_rule (
  account_id    uuid not null references account(id),
  dimension_id  uuid not null references dimension(id),
  entity_id     uuid references entity(id),
  rule          text not null check (rule in ('required', 'optional', 'not_allowed')),
  unique nulls not distinct (account_id, dimension_id, entity_id)
);

-- One row per unique combination. The ID is the SHA-256 of the sorted
-- "dimensionId=valueId" pairs, so the same combination always gets the same
-- ID. The empty set has the hash of the empty string.
create table dimension_set (
  id      char(64) primary key,
  org_id  uuid not null references organization(id)
);

create table dimension_set_member (
  set_id        char(64) not null references dimension_set(id),
  dimension_id  uuid not null references dimension(id),
  value_id      uuid not null references dimension_value(id),
  primary key (set_id, dimension_id)
);

-- ---------------------------------------------------------------------------
-- Periods and close status (CLS-1)
-- ---------------------------------------------------------------------------

create table period_status (
  org_id          uuid not null references organization(id),
  entity_id       uuid not null references entity(id),
  period_id       uuid not null references fiscal_period(id),
  module          text not null,
  book_layer_id   uuid not null references book_layer(id),
  status          text not null check (status in ('not_yet_open', 'open', 'soft_closed', 'closed')),
  lock_holder     uuid references principal(id),
  updated_at      timestamptz not null default now(),
  primary key (entity_id, period_id, module, book_layer_id)
);

-- ---------------------------------------------------------------------------
-- Currency rates and tax codes (LED-9, LED-10)
-- ---------------------------------------------------------------------------

-- Rates are exact decimals (numeric), never float.
create table currency_rate (
  org_id         uuid not null references organization(id),
  from_currency  char(3) not null references currency(code),
  to_currency    char(3) not null references currency(code),
  rate_date      date not null,
  rate_type      text not null check (rate_type in ('spot', 'daily', 'monthly_average', 'contract', 'manual')),
  rate           numeric(30, 12) not null check (rate > 0),
  source         text not null,
  primary key (org_id, from_currency, to_currency, rate_date, rate_type)
);

-- Minimal in M1: every line carries a tax code, and "OUT_OF_SCOPE" is the
-- stored default. Component rates and roles arrive with M2 (LED-15).
create table tax_code (
  org_id  uuid not null references organization(id),
  code    text not null,
  name    text not null,
  primary key (org_id, code)
);

-- Parties are owned by M2 (DOC-1). M1 creates the key so lines can carry it
-- and the CRM module can share it later.
create table party (
  id       uuid primary key default gen_random_uuid(),
  org_id   uuid not null references organization(id),
  kind     text not null check (kind in ('customer', 'supplier', 'employee', 'other')),
  name     text not null,
  version  integer not null default 1
);

-- ---------------------------------------------------------------------------
-- Postings, journals and lines (LED-1, LED-2, LED-9 to LED-12, ENT-1)
-- ---------------------------------------------------------------------------

-- A posting is the unit that commits. It holds the request key, so one
-- request can write several journals (LED-12). key_scope is the principal's
-- ID for caller-supplied keys and 'natural' for system keys.
create table posting (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organization(id),
  key_scope       text not null,
  request_key     text not null,
  request_hash    char(64) not null,
  principal_id    uuid not null references principal(id),
  committed_at    timestamptz not null default now(),
  result          jsonb not null,
  unique (org_id, key_scope, request_key)
);

-- The chain head per entity: an unpartitioned table, locked for the length
-- of a commit, so sequence numbers are gapless and hashes chain (LED-2).
create table entity_chain (
  entity_id        uuid primary key references entity(id),
  org_id           uuid not null references organization(id),
  last_sequence_no bigint not null default 0,
  last_hash        char(64) not null default repeat('0', 64)
);

-- No status column: every row is posted (invariant 4).
create table journal (
  id                    uuid primary key,
  org_id                uuid not null references organization(id),
  posting_id            uuid not null references posting(id),
  entity_id             uuid not null references entity(id),
  book_layer_id         uuid not null references book_layer(id),
  sequence_no           bigint not null check (sequence_no > 0),
  effective_date        date not null,
  period_id             uuid not null references fiscal_period(id),
  recorded_at           timestamptz not null,
  journal_type          text not null check (journal_type in (
                          'standard', 'reversal', 'opening', 'revaluation', 'translation',
                          'elimination', 'allocation', 'migration', 'repair', 'restore_marker', 'closing')),
  module                text not null,
  source_type           text not null,
  source_id             text,
  source_version        integer,
  rule_code             text,
  rule_version          integer,
  posting_group_id      uuid,
  reverses_journal_id   uuid unique references journal(id),
  correction_id         uuid,
  batch_id              uuid,
  posted_by             uuid not null references principal(id),
  approved_by           uuid[] not null default '{}',
  ai_action_id          uuid,
  functional_currency   char(3) not null references currency(code),
  reporting_currency    char(3) not null references currency(code),
  hash_version          smallint not null default 1,
  prev_hash             char(64) not null,
  hash                  char(64) not null unique,
  unique (entity_id, sequence_no)
);

-- Free text lives here, salted, with only its digest on the line, so a court
-- order can delete the words and the salt without touching a journal row.
create table journal_text (
  digest   char(64) primary key,
  org_id   uuid not null references organization(id),
  salt     text,
  body     text
);

create table journal_line (
  id                      uuid primary key,
  journal_id              uuid not null references journal(id),
  line_no                 integer not null check (line_no > 0),
  org_id                  uuid not null references organization(id),
  -- Copied from the header so balances key on the line alone.
  entity_id               uuid not null references entity(id),
  book_layer_id           uuid not null references book_layer(id),
  period_id               uuid not null references fiscal_period(id),
  effective_date          date not null,
  account_id              uuid not null references account(id),
  dimension_set_id        char(64) not null references dimension_set(id),
  party_id                uuid references party(id),
  counterparty_entity_id  uuid references entity(id),
  -- Signed amounts: debit positive, credit negative. bigint minor units.
  tx_currency             char(3) not null references currency(code),
  tx_scale                smallint not null,
  tx_amount               bigint not null,
  functional_rate         numeric(30, 12),
  functional_rate_type    text,
  functional_rate_source  text,
  functional_rate_date    date,
  functional_scale        smallint not null,
  functional_amount       bigint not null,
  reporting_rate          numeric(30, 12),
  reporting_rate_type     text,
  reporting_rate_source   text,
  reporting_rate_date     date,
  reporting_scale         smallint not null,
  reporting_amount        bigint not null,
  tax_code                text not null,
  tax_jurisdiction        text,
  tax_rate                numeric(12, 8),
  tax_amount              bigint,
  tax_date                date,
  tax_role                text check (tax_role in ('base', 'tax', 'non_recoverable', 'self_assessed')),
  quantity                bigint,
  quantity_scale          smallint,
  unit                    text,
  subledger_kind          text,
  subledger_record_id     uuid,
  source_line_ref         text,
  description_digest      char(64) references journal_text(digest),
  -- Written by the engine (rounding, balancing) rather than the caller.
  engine_line             text check (engine_line in ('rounding', 'balancing', 'intercompany')),
  unique (journal_id, line_no),
  check ((quantity is null) = (unit is null))
);

create index journal_line_account_idx on journal_line (org_id, entity_id, account_id, period_id);
create index journal_line_dimset_idx on journal_line (dimension_set_id);
create index journal_effective_idx on journal (org_id, entity_id, effective_date);

-- ---------------------------------------------------------------------------
-- Audit log with its own hash chain (CTL-6, LED-2)
-- ---------------------------------------------------------------------------

-- One chain per entity for entity-level settings, approvals and period status,
-- and one organization-level chain (scope_entity_id null) for the chart,
-- dimensions, parties and permissions.
create table audit_chain (
  org_id            uuid not null references organization(id),
  scope_entity_id   uuid references entity(id),
  last_sequence_no  bigint not null default 0,
  last_hash         char(64) not null default repeat('0', 64),
  unique nulls not distinct (org_id, scope_entity_id)
);

create table audit_log (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references organization(id),
  scope_entity_id   uuid references entity(id),
  sequence_no       bigint not null,
  principal_id      uuid not null references principal(id),
  command           text not null,
  target_type       text not null,
  target_id         text not null,
  old_value         jsonb,
  new_value         jsonb,
  recorded_at       timestamptz not null,
  prev_hash         char(64) not null,
  hash              char(64) not null unique,
  unique nulls not distinct (org_id, scope_entity_id, sequence_no)
);

-- ---------------------------------------------------------------------------
-- Balance cache (LED-14). Period activity only; no opening balances stored.
-- ---------------------------------------------------------------------------

create table balance_cache (
  org_id              uuid not null references organization(id),
  ledger_version      text not null default 'actual',
  entity_id           uuid not null references entity(id),
  book_layer_id       uuid not null references book_layer(id),
  account_id          uuid not null references account(id),
  dimension_set_id    char(64) not null references dimension_set(id),
  tx_currency         char(3) not null references currency(code),
  unit                text not null default '',
  period_id           uuid not null references fiscal_period(id),
  tx_debit            bigint not null default 0,
  tx_credit           bigint not null default 0,
  functional_debit    bigint not null default 0,
  functional_credit   bigint not null default 0,
  reporting_debit     bigint not null default 0,
  reporting_credit    bigint not null default 0,
  quantity            bigint not null default 0,
  line_count          bigint not null default 0,
  primary key (org_id, ledger_version, entity_id, book_layer_id, account_id,
               dimension_set_id, tx_currency, unit, period_id)
);

-- ---------------------------------------------------------------------------
-- Append-only enforcement (invariant 4)
-- ---------------------------------------------------------------------------

create function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception 'APPEND_ONLY: % on % is not allowed; post a reversal instead', tg_op, tg_table_name
    using errcode = 'P0001';
end;
$$;

create trigger journal_append_only before update or delete on journal
  for each row execute function refuse_change();
create trigger journal_line_append_only before update or delete on journal_line
  for each row execute function refuse_change();
create trigger posting_append_only before update or delete on posting
  for each row execute function refuse_change();
create trigger audit_log_append_only before update or delete on audit_log
  for each row execute function refuse_change();
create trigger dimension_set_append_only before update or delete on dimension_set
  for each row execute function refuse_change();
create trigger dimension_set_member_append_only before update or delete on dimension_set_member
  for each row execute function refuse_change();
create trigger account_code_history_no_delete before delete on account_code_history
  for each row execute function refuse_change();

-- TRUNCATE bypasses row triggers, so block it at statement level too.
create trigger journal_no_truncate before truncate on journal
  for each statement execute function refuse_change();
create trigger journal_line_no_truncate before truncate on journal_line
  for each statement execute function refuse_change();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function refuse_change();

-- Redaction is the one permitted change to journal_text: a logged command
-- that clears the words and the salt. The digest (on the line, in the hash)
-- never changes.
create function journal_text_redact_only() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or new.digest <> old.digest
     or new.body is not null or new.salt is not null then
    raise exception 'APPEND_ONLY: journal_text may only be redacted' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger journal_text_redact_only before update or delete on journal_text
  for each row execute function journal_text_redact_only();

-- ---------------------------------------------------------------------------
-- The application role: no UPDATE or DELETE on ledger rows (LED-2), and
-- row-level security by organization.
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'flexy_app') then
    create role flexy_app nologin;
  end if;
end;
$$;

grant usage on schema public to flexy_app;
grant select on all tables in schema public to flexy_app;
grant insert on posting, journal, journal_line, journal_text, audit_log,
  dimension_set, dimension_set_member to flexy_app;
grant insert, update on entity_chain, audit_chain, balance_cache, period_status,
  organization, principal, fiscal_calendar, fiscal_period, entity, book_layer, book,
  book_layer_member, account, account_entity, dimension, dimension_value,
  dimension_value_parent, dimension_value_remap, account_dimension_rule,
  currency_rate, tax_code, party to flexy_app;
grant insert on account_code_history to flexy_app;
grant update (valid_to) on account_code_history to flexy_app;
grant update (salt, body) on journal_text to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array[
    'principal', 'fiscal_calendar', 'fiscal_period', 'entity', 'book_layer', 'book',
    'account', 'account_code_history', 'dimension', 'dimension_value', 'dimension_value_remap',
    'dimension_set', 'period_status', 'currency_rate', 'tax_code', 'party', 'posting',
    'entity_chain', 'journal', 'journal_text', 'journal_line', 'audit_chain', 'audit_log',
    'balance_cache'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

alter table organization enable row level security;
create policy org_isolation on organization to flexy_app
  using (id = current_setting('app.org_id', true)::uuid)
  with check (id = current_setting('app.org_id', true)::uuid);

commit;
