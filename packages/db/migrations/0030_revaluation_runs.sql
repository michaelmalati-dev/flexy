-- 0030_revaluation_runs.sql
-- Period-end revaluation of foreign-currency balances (LED-9).
--
-- * Each entity names the account its unrealized currency gains and losses
--   post to, as with the realized one (0019). Entities that exist keep none
--   until entity.update sets one; until then they can't revalue.
-- * account.monetary (0001) is now read and written. Nothing wrote it before,
--   so every row holds the default, true. Advances and non-refundable
--   deposits are not monetary: those rows are set to false here, which is
--   what account.create now sets for them.
-- * A revaluation run is written once, by the posting that starts it, with
--   the positions it read. The engine numbers runs per job, entity and period
--   under the entity's lock; the unique key backs that up. Its parts post
--   under natural request keys, and their journals name the run as source.
-- * Journals are looked up by source: the runs' own journals are left out of
--   what a run reads, and a rerun finds the journals of the runs before it.
-- * Every reference carries the organization, as 0021 made the rule: a run
--   can't name another organization's entity, period, posting, item or account.

begin;

alter table entity
  add column unrealized_fx_account_id uuid,
  add constraint entity_unrealized_fx_account_fk foreign key (org_id, unrealized_fx_account_id) references account (org_id, id);

update account set monetary = false where control_subledger in ('customer_deposits', 'supplier_advances');

create table revaluation_run (
  id            uuid primary key,
  org_id        uuid not null references organization(id),
  job           text not null check (job in ('revaluation.open_items', 'revaluation.balances')),
  entity_id     uuid not null,
  period_id     uuid not null,
  run_number    integer not null check (run_number > 0),
  -- The posting that started it, under the caller's request key.
  posting_id    uuid not null unique,
  principal_id  uuid not null,
  -- The entity's last journal sequence number when the run read the ledger.
  read_through  bigint not null check (read_through >= 0),
  parts         integer not null check (parts >= 0),
  -- The closing rate used per currency: {"EUR": {"from", "to", "date", "type", "rate", "source"}}.
  rates         jsonb not null,
  started_at    timestamptz not null,
  unique (org_id, job, entity_id, period_id, run_number),
  constraint revaluation_run_org_id_id_uq unique (org_id, id),
  constraint revaluation_run_entity_fk    foreign key (org_id, entity_id)    references entity (org_id, id),
  constraint revaluation_run_period_fk    foreign key (org_id, period_id)    references fiscal_period (org_id, id),
  constraint revaluation_run_posting_fk   foreign key (org_id, posting_id)   references posting (org_id, id),
  constraint revaluation_run_principal_fk foreign key (org_id, principal_id) references principal (org_id, id)
);

-- What each run read, as of its period end: one row per item (or account) and set of dimension values.
create table revaluation_position (
  run_id             uuid not null,
  position_no        integer not null check (position_no > 0),
  org_id             uuid not null references organization(id),
  item_id            uuid,
  account_id         uuid not null,
  party_id           uuid,
  dimensions         jsonb not null,
  currency           char(3) not null references currency(code),
  tx_amount          bigint not null,
  functional_amount  bigint not null,
  -- The part that posts it; 0 when the closing rate leaves nothing to post.
  part               integer not null check (part >= 0),
  primary key (run_id, position_no),
  constraint revaluation_position_run_fk     foreign key (org_id, run_id)     references revaluation_run (org_id, id),
  constraint revaluation_position_item_fk    foreign key (org_id, item_id)    references open_item (org_id, id),
  constraint revaluation_position_account_fk foreign key (org_id, account_id) references account (org_id, id),
  constraint revaluation_position_party_fk   foreign key (org_id, party_id)   references party (org_id, id)
);

create index journal_source on journal (org_id, source_type, source_id);

create trigger revaluation_run_append_only before update or delete on revaluation_run
  for each row execute function refuse_change();
create trigger revaluation_run_no_truncate before truncate on revaluation_run
  for each statement execute function refuse_change();
create trigger revaluation_position_append_only before update or delete on revaluation_position
  for each row execute function refuse_change();
create trigger revaluation_position_no_truncate before truncate on revaluation_position
  for each statement execute function refuse_change();

grant select, insert on revaluation_run, revaluation_position to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['revaluation_run', 'revaluation_position'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
