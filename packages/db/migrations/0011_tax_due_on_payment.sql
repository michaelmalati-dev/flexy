-- 0011_tax_due_on_payment.sql
-- Tax due on payment (LED-15). A tax entry can wait in tax-not-yet-due until
-- a settlement makes it due; the settlement records the journal that moved
-- it, so releasing the settlement can reverse exactly that.

begin;

alter table tax_entry add column not_yet_due boolean not null default false;
alter table settlement add column tax_journal_id uuid references journal(id);

commit;
