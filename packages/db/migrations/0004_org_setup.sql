-- 0004_org_setup.sql
-- Calendars, entities, books and principals are created by audited commands
-- (CTL-6). A monthly calendar records the month its fiscal year starts in.

begin;

alter table fiscal_calendar
  add column start_month smallint not null default 1 check (start_month between 1 and 12);

-- An organization has exactly one base layer.
create unique index book_layer_one_base on book_layer (org_id) where kind = 'base';

commit;
