-- Every journal balances, checked by the database at commit (issue #21,
-- review finding Database H1; LED-1 defence in depth).
--
-- The engine already balances each journal. This deferred check refuses a
-- transaction that commits a journal which:
--   * has no lines (a one-line journal is fine if it sums to zero: a
--     statistical journal carries only a quantity, REP-4);
--   * doesn't sum to zero in functional or in reporting amounts; or
--   * uses a single transaction currency and doesn't sum to zero in it.
-- A journal mixing currencies balances in functional and reporting terms;
-- its transaction amounts are in different units, so they aren't summed.
-- As in the engine, the rounding line doesn't count as a currency.
--
-- The check runs at commit for each new journal and again for each new line,
-- so lines added after SET CONSTRAINTS forced an early check are checked
-- too. That repeats the sum once per line: fine for ordinary journals, about
-- a second at commit for a 2,000-line journal.

begin;

create function journal_balances() returns trigger language plpgsql
  -- A fixed search path, temp schema last: a temp table can't stand in for a real one.
  set search_path = pg_catalog, public, pg_temp as $$
declare
  jid uuid;
  n bigint;
  f numeric;
  r numeric;
  currencies bigint;
  tx numeric;
begin
  if tg_table_name = 'journal' then
    jid := new.id;
  else
    jid := new.journal_id;
  end if;
  select count(*), coalesce(sum(functional_amount), 0), coalesce(sum(reporting_amount), 0),
         count(distinct tx_currency) filter (where engine_line is distinct from 'rounding'),
         coalesce(sum(tx_amount) filter (where engine_line is distinct from 'rounding'), 0)
    into n, f, r, currencies, tx
    from public.journal_line where journal_id = jid;
  if n < 1 then
    raise exception 'JOURNAL_UNBALANCED: journal % has no lines', jid
      using errcode = '23514';
  end if;
  if f <> 0 or r <> 0 then
    raise exception 'JOURNAL_UNBALANCED: journal % is out by % functional and % reporting', jid, f, r
      using errcode = '23514';
  end if;
  if currencies = 1 and tx <> 0 then
    raise exception 'JOURNAL_UNBALANCED: journal % is out by % in its transaction currency', jid, tx
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create constraint trigger journal_balances after insert on journal
  deferrable initially deferred
  for each row execute function journal_balances();

create constraint trigger journal_line_balances after insert on journal_line
  deferrable initially deferred
  for each row execute function journal_balances();

commit;
