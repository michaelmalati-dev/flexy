-- Amount caps (issue #28 M4; LED-9, LED-14).
--
-- The engine refuses any line amount or quantity above 10^15 minor units,
-- either way. This is the database's own copy of that rule. With every line
-- inside the cap, sums of lines stay far inside bigint: it takes more than
-- 9,000 full-size lines in one account, period, dimension set and currency
-- to reach the balance cache's limit, and the engine refuses that posting
-- with BALANCE_TOO_LARGE rather than let the cache overflow.
--
-- "between" rather than abs(): abs() of the smallest bigint overflows.
--
-- Added NOT VALID, on purpose. Postgres checks every line written from here
-- on, and journal lines are never updated, so each new line is held to the
-- cap at once. Lines written before this migration aren't checked here.
-- Checking them would hold journal_line's exclusive lock while every row is
-- read, and a single old line above the cap would stop this migration, and
-- every one after it, for good: the application can't change or delete a
-- journal line.
--
-- How and when to validate (optional; nothing in the application needs it).
-- Run both steps as the owner of journal_line, the role that runs the
-- migrations. Through flexy_app, row-level security makes the query return
-- no rows, with no error, and validating fails: "must be owner of table".
--   1. Look for old lines above the cap. There should be none.
--        select journal_id, line_no from journal_line
--         where not (tx_amount between -1000000000000000 and 1000000000000000
--                and functional_amount between -1000000000000000 and 1000000000000000
--                and reporting_amount between -1000000000000000 and 1000000000000000
--                and (quantity is null or quantity between -1000000000000000 and 1000000000000000));
--   2. If there are none, validate at any time:
--        alter table journal_line validate constraint journal_line_amount_cap;
--      It takes a SHARE UPDATE EXCLUSIVE lock, so reads and postings go on
--      while it scans.
--   If there are some, leave the constraint NOT VALID. Those journals still
--   read and verify, but they can't be reversed, because their mirror lines
--   would be above the cap: correct one with a new journal whose lines stay
--   within it.
-- A dump and restore keeps the constraint NOT VALID: pg_dump adds it after
-- the data, so an old line can't stop the restore either.
--
-- Adding the constraint reads no rows, but it takes journal_line's exclusive
-- lock for a moment: it waits behind any open transaction on the table, and
-- every query after it waits too. The lock timeout makes a busy deploy fail
-- fast instead. Nothing is applied then, and the migration can simply be run
-- again. It lasts only for this transaction.

begin;

set local lock_timeout = '5s';

alter table journal_line
  add constraint journal_line_amount_cap check (
    tx_amount between -1000000000000000 and 1000000000000000
    and functional_amount between -1000000000000000 and 1000000000000000
    and reporting_amount between -1000000000000000 and 1000000000000000
    and (quantity is null or quantity between -1000000000000000 and 1000000000000000)
  ) not valid;

commit;
