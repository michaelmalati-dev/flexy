-- 0024_tax_entry_functional_base.sql
-- Return bases in the entity's own currency (LED-16; #36 M5). A tax entry's
-- base is in the document's currency, so a return for a GBP entity added
-- EUR 1,000.00 to GBP 1,000.00 as if they were the same money. The engine now
-- stores the base in the entity's currency when it writes the entry, at the
-- rate the entry's journal posted at, and returns add that up.
--
-- Rows written before this migration keep a null functional base: a return
-- works it out from the tax line's rate, or the day's rate when there is no
-- tax line. tax_entry is append-only, so they are not rewritten here.
-- Every new row must state it (the check is NOT VALID, so it binds new rows
-- only), and in the entity's own currency it is the base itself.

begin;

alter table tax_entry add column functional_base bigint;
alter table tax_entry add constraint tax_entry_functional_base_stated
  check (functional_base is not null) not valid;

-- The search path is pinned so a temp table named "entity" can't stand in for the real one.
create function tax_entry_functional_base_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.functional_base is distinct from new.base and new.currency = (select e.functional_currency from entity e where e.id = new.entity_id) then
    raise exception 'TAX_ENTRY_MISMATCH: in the entity''s own currency a tax entry''s functional base is its base';
  end if;
  return new;
end;
$$;
create trigger tax_entry_functional_base_guard before insert on tax_entry
  for each row execute function tax_entry_functional_base_guard();

commit;
