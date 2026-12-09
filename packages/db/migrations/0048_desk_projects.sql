-- Taper Desk Projects: a project groups work items, has an owner, a target
-- date and an hours budget. Team only (same app.desk_scope policy as Work).
--
-- Progress, hours used and health are worked out when read, never stored:
-- progress is finished items over all items, hours used is the time logged on
-- the project's items, health compares the two against the target date.

begin;

create table desk_project (
  id            uuid primary key,
  org_id        uuid not null references organization(id),
  name          text not null check (btrim(name) <> '' and char_length(name) <= 100),
  description   text check (description is null or char_length(description) <= 2000),
  status        text not null default 'planned' check (status in ('planned', 'active', 'done')),
  owner_id      uuid,
  party_id      uuid,
  starts_on     date,
  target_on     date,
  budget_hours  integer check (budget_hours is null or budget_hours between 1 and 100000),
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  foreign key (owner_id, org_id) references desk_user (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check (target_on is null or starts_on is null or target_on >= starts_on)
);
create unique index desk_project_id_org_key on desk_project (id, org_id);
create index desk_project_status on desk_project (org_id, status);

alter table desk_work_item add column project_id uuid;
alter table desk_work_item add foreign key (project_id, org_id) references desk_project (id, org_id);
create index desk_work_item_project on desk_work_item (project_id) where project_id is not null;

create function desk_project_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.owner_id is not null and (tg_op = 'INSERT' or new.owner_id is distinct from old.owner_id) then
    if not exists (select 1 from public.desk_user where id = new.owner_id and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login can own a project' using errcode = 'P0001';
    end if;
  end if;
  if tg_op = 'INSERT' and not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login can create a project' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_project_check before insert or update on desk_project
  for each row execute function desk_project_check();

grant select, insert on desk_project to flexy_app;
grant update (name, description, status, owner_id, party_id, starts_on, target_on, budget_hours, updated_at, version)
  on desk_project to flexy_app;
grant update (project_id) on desk_work_item to flexy_app;

alter table desk_project enable row level security;
create policy org_isolation on desk_project to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_project as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
