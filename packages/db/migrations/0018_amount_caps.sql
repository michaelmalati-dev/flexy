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

begin;

alter table journal_line
  add constraint journal_line_amount_cap check (
    tx_amount between -1000000000000000 and 1000000000000000
    and functional_amount between -1000000000000000 and 1000000000000000
    and reporting_amount between -1000000000000000 and 1000000000000000
    and (quantity is null or quantity between -1000000000000000 and 1000000000000000)
  );

commit;
