-- The balance cache keeps a unit's quantities apart by scale (issue #28 L5;
-- LED-14, engine invariant 11).
--
-- A quantity is a whole number of minor units at its own scale: 1.5 bbl is
-- 15 at scale 1. The cache keyed its rows on the unit alone, so 1,250 bbl at
-- scale 0 and 1.5 bbl at scale 1 were added into one row as 1,265. The scale
-- joins the key: a row holds quantities of one scale, so its total is exact.
-- A reader adding one unit's rows brings them to one scale first. Lines with
-- no quantity are at scale 0, so money totals are where they were.
--
-- Rows written before this migration may have added scales together. The
-- cache is worked out from the journal lines alone, and lines never change,
-- so every row is rebuilt from them here, in this transaction, exactly as the
-- store writes it: gross debits and credits for each amount, the quantity at
-- the row's scale, and the line count. Only the 'actual' ledger is cached.
--
-- Negative amounts are summed before they are negated: summing gives numeric,
-- so no bigint is negated, and a total past bigint fails here as it would
-- have failed in the store.
--
-- Cost: the rebuild reads every journal line while the cache's exclusive
-- lock is held. Until this commits, every posting AND every read of the
-- balance cache waits, in every organization (reports, trial balances, the
-- checker). Measured in review: about 1.7 s per 400,000 lines, so roughly
-- 40 s per 10 million. On a large ledger, run it at a quiet time. The lock
-- timeout makes a busy deploy fail fast instead; nothing is applied then, and
-- the migration can simply be run again.

begin;

set local lock_timeout = '5s';

alter table balance_cache add column quantity_scale smallint not null default 0;

alter table balance_cache drop constraint balance_cache_pkey;
alter table balance_cache add constraint balance_cache_pkey primary key
  (org_id, ledger_version, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit, quantity_scale, period_id);

delete from balance_cache where ledger_version = 'actual';

insert into balance_cache (org_id, ledger_version, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, unit,
                           quantity_scale, period_id, tx_debit, tx_credit, functional_debit, functional_credit,
                           reporting_debit, reporting_credit, quantity, line_count)
select org_id, 'actual', entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, coalesce(unit, ''),
       coalesce(quantity_scale, 0), period_id,
       sum(greatest(tx_amount, 0)), -sum(least(tx_amount, 0)),
       sum(greatest(functional_amount, 0)), -sum(least(functional_amount, 0)),
       sum(greatest(reporting_amount, 0)), -sum(least(reporting_amount, 0)),
       coalesce(sum(quantity), 0), count(*)
  from journal_line
 group by org_id, entity_id, book_layer_id, account_id, dimension_set_id, tx_currency, coalesce(unit, ''),
          coalesce(quantity_scale, 0), period_id;

commit;
