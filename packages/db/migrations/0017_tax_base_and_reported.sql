-- 0017_tax_base_and_reported.sql
-- Return figures (LED-16; review of #40).
--
-- 1. Every component of a tax code carries the same base, so a return counted
--    it once per component. The entries that share a base now carry the same
--    group when they are written, and a return counts each group's base once.
--    Rows written before this migration have no group and count one by one.
-- 2. Zero-rated and exempt entries name no authority and carry no tax, so no
--    return locks them. A filed return records, per authority, the ones it
--    reported to an authority that hadn't had them; an entry is reported to an
--    authority once (unique key), and a later return for that authority leaves
--    it out while one for another authority still reports it.

begin;

alter table tax_entry add column base_group text;

create table tax_return_reported (
  return_id  uuid not null references tax_return(id),
  entry_id   uuid not null references tax_entry(id),
  authority  text not null,
  org_id     uuid not null references organization(id),
  primary key (return_id, entry_id, authority),
  unique (org_id, entry_id, authority)
);

create trigger tax_return_reported_append_only before update or delete on tax_return_reported
  for each row execute function refuse_change();
create trigger tax_return_reported_no_truncate before truncate on tax_return_reported
  for each statement execute function refuse_change();

grant select, insert on tax_return_reported to flexy_app;

alter table tax_return_reported enable row level security;
create policy org_isolation on tax_return_reported to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
