-- Every journal balances, checked by the database at commit (issue #21,
-- review finding Database H1; LED-1 defence in depth).
--
-- The engine already balances each journal. This deferred check refuses a
-- transaction that commits a journal which:
--   * has fewer than two lines;
--   * doesn't sum to zero in functional or in reporting amounts; or
--   * uses a single transaction currency and doesn't sum to zero in it.
-- A journal mixing currencies balances in functional and reporting terms;
-- its transaction amounts are in different units, so they aren't summed.
-- That is the same rule the engine applies.

create function journal_balances() returns trigger language plpgsql as $$
declare
  n bigint;
  f numeric;
  r numeric;
  currencies bigint;
  tx numeric;
begin
  select count(*), coalesce(sum(functional_amount), 0), coalesce(sum(reporting_amount), 0),
         count(distinct tx_currency), coalesce(sum(tx_amount), 0)
    into n, f, r, currencies, tx
    from journal_line where journal_id = new.id;
  if n < 2 then
    raise exception 'JOURNAL_UNBALANCED: journal % has % line(s); a journal needs at least two', new.id, n
      using errcode = 'P0001';
  end if;
  if f <> 0 or r <> 0 then
    raise exception 'JOURNAL_UNBALANCED: journal % is out by % functional and % reporting', new.id, f, r
      using errcode = 'P0001';
  end if;
  if currencies = 1 and tx <> 0 then
    raise exception 'JOURNAL_UNBALANCED: journal % is out by % in its transaction currency', new.id, tx
      using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create constraint trigger journal_balances after insert on journal
  deferrable initially deferred
  for each row execute function journal_balances();
