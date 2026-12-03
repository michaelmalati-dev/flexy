-- 0012_cash_documents.sql
-- Spend money, receive money and transfers are documents too (DOC-13). They
-- post straight to the bank and open no item.

begin;

alter table document drop constraint document_kind_check;
alter table document add constraint document_kind_check
  check (kind in ('invoice', 'credit_note', 'quote', 'order', 'expense_claim', 'cash', 'transfer'));

commit;
