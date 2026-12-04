-- Posted journals are sealed (issue #20, review finding Database C1; LED-2).
--
-- The append-only triggers in 0001 stop UPDATE and DELETE, but an INSERT
-- could still add a line to a journal committed long ago. Each journal now
-- records the transaction that created it, and a line may only be added in
-- that same transaction. pg_current_xact_id() is the top-level transaction ID, so
-- savepoints don't change it.
--
-- The same trigger checks that a line agrees with its header and is well
-- formed (review finding Database M2): the header fields copied onto the
-- line, the currency scales, the tax code, and that the account, party and
-- counterparty entity belong to the line's organization. A journal header
-- must name its own organization's entity, period and book layer.
--
-- The stamp pairs the transaction ID with the server's start time. A
-- transaction can't span a restart, and a logical dump restored to another
-- server (the planned move to Supabase) restarts transaction IDs at a new
-- start time, so an old stamp can never match a new transaction.

begin;

alter table journal add column created_xact xid8, add column created_server timestamptz;
comment on column journal.created_xact is
  'Transaction that created the journal; with created_server, seals it at commit. Meaningless once restored elsewhere.';

create function journal_stamp_txid() returns trigger language plpgsql
  -- A fixed search path, temp schema last: a temp table can't stand in for a real one.
  set search_path = pg_catalog, public, pg_temp as $$
begin
  -- Ignore any value the caller supplies.
  new.created_xact := pg_current_xact_id();
  new.created_server := pg_postmaster_start_time();
  if not exists (select 1 from entity e where e.id = new.entity_id and e.org_id = new.org_id)
     or not exists (select 1 from fiscal_period p where p.id = new.period_id and p.org_id = new.org_id)
     or not exists (select 1 from book_layer b where b.id = new.book_layer_id and b.org_id = new.org_id) then
    raise exception 'JOURNAL_FOREIGN_REFERENCE: journal % names another organization''s entity, period or layer', new.id
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger journal_stamp_txid before insert on journal
  for each row execute function journal_stamp_txid();

create function journal_line_sealed() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  j record;
begin
  select org_id, entity_id, book_layer_id, period_id, effective_date,
         functional_currency, reporting_currency, created_xact, created_server
    into j from journal where id = new.journal_id;
  if not found then
    raise exception 'JOURNAL_SEALED: journal % not found', new.journal_id using errcode = 'P0001';
  end if;
  if j.created_xact is distinct from pg_current_xact_id()
     or j.created_server is distinct from pg_postmaster_start_time() then
    raise exception 'JOURNAL_SEALED: journal % is posted; lines can''t be added to it', new.journal_id
      using errcode = 'P0001';
  end if;
  if new.org_id <> j.org_id or new.entity_id <> j.entity_id or new.book_layer_id <> j.book_layer_id
     or new.period_id <> j.period_id or new.effective_date <> j.effective_date then
    raise exception 'LINE_HEADER_MISMATCH: line % of journal % disagrees with its header', new.line_no, new.journal_id
      using errcode = 'P0001';
  end if;
  if new.tx_scale <> (select minor_scale from currency where code = new.tx_currency)
     or new.functional_scale <> (select minor_scale from currency where code = j.functional_currency)
     or new.reporting_scale <> (select minor_scale from currency where code = j.reporting_currency) then
    raise exception 'LINE_SCALE_MISMATCH: line % of journal % has a scale its currency doesn''t use', new.line_no, new.journal_id
      using errcode = 'P0001';
  end if;
  -- OUT_OF_SCOPE is the engine's default code and needs no setup row.
  if new.tax_code <> 'OUT_OF_SCOPE'
     and not exists (select 1 from tax_code t where t.org_id = new.org_id and t.code = new.tax_code) then
    raise exception 'LINE_TAX_CODE_UNKNOWN: tax code % is not set up', new.tax_code using errcode = 'P0001';
  end if;
  if not exists (select 1 from account a where a.id = new.account_id and a.org_id = new.org_id)
     or (new.party_id is not null
         and not exists (select 1 from party p where p.id = new.party_id and p.org_id = new.org_id))
     or (new.counterparty_entity_id is not null
         and not exists (select 1 from entity e where e.id = new.counterparty_entity_id and e.org_id = new.org_id)) then
    raise exception 'LINE_FOREIGN_REFERENCE: line % of journal % names another organization''s record', new.line_no, new.journal_id
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger journal_line_sealed before insert on journal_line
  for each row execute function journal_line_sealed();

commit;
