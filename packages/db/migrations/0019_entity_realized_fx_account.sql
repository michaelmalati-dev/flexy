-- 0019_entity_realized_fx_account.sql
-- Each entity names the account its realized currency differences post to
-- (LED-9; #62). The engine requires it for a settlement's currency
-- difference, so the caller no longer chooses the account. Entities that
-- exist keep none until entity.update sets one; until then they settle only
-- where no currency difference arises.
--
-- Also the indexes for the lookup every commit that reverses a journal runs
-- under the entity's lock: which settlements own that journal, as their
-- currency difference or as the tax they made due (#64; review of #72).

begin;

alter table entity add column realized_fx_account_id uuid references account(id);

create index settlement_difference_journal on settlement (org_id, difference_journal_id) where difference_journal_id is not null;
create index settlement_tax_journal on settlement (org_id, tax_journal_id) where tax_journal_id is not null;

commit;
