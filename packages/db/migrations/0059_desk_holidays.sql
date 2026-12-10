-- Taper Desk company holidays (decision 29 in the status doc). A holiday is a
-- day nobody works: Schedule skips it like a weekend, and Workload takes it out
-- of everyone's available hours. One row per day; partners and owners add and
-- remove them in Settings. Team only, same app.desk_scope policy as the rest.

begin;

create table desk_holiday (
  org_id      uuid not null references organization(id),
  day         date not null,
  name        text not null check (btrim(name) <> '' and char_length(name) <= 100),
  created_by  uuid not null,
  created_at  timestamptz not null default now(),
  primary key (org_id, day),
  foreign key (created_by, org_id) references desk_user (id, org_id)
);

create function desk_holiday_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login sets holidays' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_holiday_check before insert on desk_holiday for each row execute function desk_holiday_check();

grant select, insert, delete on desk_holiday to flexy_app;

alter table desk_holiday enable row level security;
create policy org_isolation on desk_holiday to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_holiday as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
