-- 0013_bank_lines.sql
-- Bank statement lines and matches (BNK-1, BNK-2). A bank line is evidence:
-- it never posts and never changes. A match links lines to posted lines on
-- the same bank account; unmatching writes a second record naming it. A
-- line is matched at most once at a time: the posting engine checks that
-- under the entity's lock.

begin;

create table bank_line (
  id             uuid primary key,
  org_id         uuid not null references organization(id),
  entity_id      uuid not null references entity(id),
  bank_account_id uuid not null references account(id),
  line_date      date not null,
  amount         bigint not null check (amount <> 0),
  currency       char(3) not null references currency(code),
  payee          text,
  reference      text,
  external_id    text,
  import_batch   uuid
);
create index bank_line_account on bank_line (bank_account_id, line_date);
create unique index bank_line_external on bank_line (bank_account_id, external_id) where external_id is not null;

create table bank_match (
  id               uuid primary key,
  org_id           uuid not null references organization(id),
  entity_id        uuid not null references entity(id),
  bank_account_id  uuid not null references account(id),
  bank_line_ids    uuid[] not null,
  -- [{ "journalId": ..., "lineNo": ... }]
  targets          jsonb not null,
  journal_ids      uuid[] not null default '{}',
  unmatches        uuid unique references bank_match(id),
  posting_id       uuid not null references posting(id),
  matched_by       uuid not null references principal(id),
  recorded_at      timestamptz not null
);
create index bank_match_lines on bank_match using gin (bank_line_ids);
create index bank_match_targets on bank_match using gin (targets jsonb_path_ops);

create trigger bank_line_append_only before update or delete on bank_line for each row execute function refuse_change();
create trigger bank_match_append_only before update or delete on bank_match for each row execute function refuse_change();

grant select, insert on bank_line, bank_match to flexy_app;

do $$
declare t text;
begin
  foreach t in array array['bank_line', 'bank_match'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
