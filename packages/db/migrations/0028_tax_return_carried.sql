-- 0028_tax_return_carried.sql
-- Credit carried between tax returns (LED-16; #36 M3). "Tax owed back is a
-- receivable from the authority. A refund is received against it, or the
-- credit carries into the next return."
--
-- A return filed with a negative amount due used to stay filed for ever.
-- The next return for the same authorities now carries its credit: one row
-- here per credit return, naming the return that carried it. A credit is
-- carried once (primary key). Only a return of the same entity that was
-- owed back can be carried. When the carrying return is settled, the
-- returns it carried are marked paid with it, by the same posting.

begin;

create table tax_return_carried (
  carried_return_id  uuid primary key references tax_return(id),
  return_id          uuid not null references tax_return(id),
  org_id             uuid not null references organization(id),
  check (carried_return_id <> return_id)
);
create index tax_return_carried_return on tax_return_carried (return_id);

-- The search path is pinned so a temp table named "tax_return" can't stand in for the real one.
create function tax_return_carried_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  credit tax_return%rowtype;
  carrier tax_return%rowtype;
begin
  select * into credit from tax_return where id = new.carried_return_id;
  select * into carrier from tax_return where id = new.return_id;
  if credit.id is null or carrier.id is null then
    raise exception 'TAX_RETURN_INVALID: a credit carries between returns of this organization';
  end if;
  if credit.amount_due >= 0 then
    raise exception 'TAX_RETURN_INVALID: only a return that was owed back has a credit to carry';
  end if;
  if credit.status <> 'filed' then
    raise exception 'TAX_RETURN_INVALID: that return is already settled; it has no credit left to carry';
  end if;
  if credit.org_id <> new.org_id or carrier.org_id <> new.org_id or credit.entity_id <> carrier.entity_id
     or not (credit.authorities <@ carrier.authorities and carrier.authorities <@ credit.authorities) then
    raise exception 'TAX_RETURN_INVALID: a credit carries into a return of the same entity and authorities';
  end if;
  return new;
end;
$$;
create trigger tax_return_carried_guard before insert on tax_return_carried
  for each row execute function tax_return_carried_guard();
create trigger tax_return_carried_append_only before update or delete on tax_return_carried
  for each row execute function refuse_change();
create trigger tax_return_carried_no_truncate before truncate on tax_return_carried
  for each statement execute function refuse_change();

grant select, insert on tax_return_carried to flexy_app;

alter table tax_return_carried enable row level security;
create policy org_isolation on tax_return_carried to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
