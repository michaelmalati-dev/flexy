-- 0031_account_monetary_chosen.sql
-- Whether an account's monetary flag was set on purpose (LED-9; review of #103 and #104, B1).
--
-- * An account's foreign-currency balances revalue at period end when the
--   account is monetary. Someone may say so on the account; if nobody has,
--   the account's kind decides, as ASC 830 and IAS 21 define monetary items:
--   cash and bank, receivables, payables, loans and notes, accrued
--   liabilities, money in transit and refundable deposits are monetary;
--   fixed assets and their depreciation, inventory, prepaid expenses,
--   deferred revenue, intangibles, equity, advances and non-refundable
--   deposits are not. An account its kind doesn't decide is not monetary, and
--   a run reports its foreign balances so a person can mark it.
-- * monetary_chosen says whether someone set account.monetary on purpose.
--   Only then does the application read monetary as the account's answer;
--   otherwise monetary holds the default in force when the row was last
--   written, for readers of the table, and the application works it out
--   again from the kind, so a later change of the defaults never overrides
--   a deliberate setting.
-- * Every row that exists counts as defaulted: until now nothing let anyone
--   choose (0030 wrote the default for advances and non-refundable deposits).
--   Adding a column with a constant default rewrites nothing and keeps every
--   row, so this is safe on a database with data.

begin;

alter table account add column monetary_chosen boolean not null default false;

comment on column account.monetary is
  'Whether foreign-currency balances revalue at period end (LED-9). The answer someone chose when monetary_chosen; otherwise the default for the account''s kind when the row was last written.';
comment on column account.monetary_chosen is
  'Whether someone set monetary on purpose. When false, the application decides from the account''s kind.';

commit;
