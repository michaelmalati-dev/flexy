-- 0042_subledger_line_party.sql
-- A line on a control account carries the party of the open item it names,
-- and no function can be fooled by a temp table (engine invariant 10; CLS-11,
-- DOC-15; review of #107).
--
-- 1. check_subledger_line (0007) read account and open_item with no pinned
--    search path. flexy_app may create temp tables, and Postgres searches the
--    temp schema first unless the path lists it last. So a temp table named
--    account or open_item stood in for the real one inside the trigger, and a
--    line could post to a control account without naming its item, or name an
--    item of another account or entity (test 042b shows both). The function
--    now names public.account and public.open_item, and its search path is
--    pinned as in 0013, temp schema last.
-- 2. The same function now checks the party too: a line on a control account
--    names an open item and carries that item's party. Another party, or none,
--    is refused. #107 adds the same check to the engine's commit; this is
--    the database's backstop for any other writer. A reversal copies its
--    original's lines, so it passes when the original did.
-- 3. The other functions with no pinned search path, all from before 0013:
--    refuse_change (0001), journal_text_redact_only (0001),
--    document_number_fixed (0006) and tax_return_guard (0010). None of them
--    reads a table, so a temp table can't change what they do. They are
--    pinned anyway, so every function in the schema follows one rule; test
--    042 (C1) checks that rule for every function, later ones included.
--
-- Lines already posted are checked once, here. If a line names an open item
-- but carries another party, this migration stops and changes nothing: that
-- line needs a person to look at it. The services have always copied the
-- item's party (review of #107), but until #107 the engine let a direct
-- posting through with any party. Such a journal could no longer be reversed
-- after this migration, because its reversal copies the party.

begin;

do $$
declare
  bad text;
begin
  select string_agg(distinct l.journal_id::text, ', ') into bad
    from public.journal_line l
    join public.open_item i on i.id = l.subledger_record_id
   where l.party_id is distinct from i.party_id;
  if bad is not null then
    raise exception 'Lines that name an open item carry another party than the item''s, in journals: %', bad;
  end if;
end;
$$;

create or replace function check_subledger_line() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  control text;
  item record;
begin
  select a.control_subledger into control from public.account a where a.id = new.account_id;
  if control is null then
    if new.subledger_record_id is not null then
      raise exception 'Line % names an open item on a non-control account', new.line_no;
    end if;
    return new;
  end if;
  if new.subledger_record_id is null or new.subledger_kind is distinct from control then
    raise exception 'Line % posts to a % control account without naming its item', new.line_no, control;
  end if;
  select i.control_account_id, i.entity_id, i.party_id into item from public.open_item i where i.id = new.subledger_record_id;
  if item.control_account_id is distinct from new.account_id or item.entity_id is distinct from new.entity_id then
    raise exception 'Line % names an open item of another account or entity', new.line_no;
  end if;
  if new.party_id is distinct from item.party_id then
    raise exception 'Line % must carry the party of the open item it names', new.line_no;
  end if;
  return new;
end;
$$;

alter function refuse_change() set search_path = pg_catalog, public, pg_temp;
alter function journal_text_redact_only() set search_path = pg_catalog, public, pg_temp;
alter function document_number_fixed() set search_path = pg_catalog, public, pg_temp;
alter function tax_return_guard() set search_path = pg_catalog, public, pg_temp;

commit;
