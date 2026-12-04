-- 0019_entity_realized_fx_account.sql
-- Each entity names the account its realized currency differences post to
-- (LED-9; #62). The engine requires it for a settlement's currency
-- difference, so the caller no longer chooses the account. Entities that
-- exist keep none until entity.update sets one; until then they settle only
-- where no currency difference arises.

begin;

alter table entity add column realized_fx_account_id uuid references account(id);

commit;
