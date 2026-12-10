-- Taper Desk milestones (decision 37): a named, dated goal inside a project,
-- such as "Beta to Acme" or "Wave 1 complete". A milestone can hold some of
-- the project's work items; it is reached when they are all done, and its
-- forecast is when the Schedule says the last of them finishes. A milestone
-- with no work items is marked reached by hand. Team only.
--
-- A work item belongs to at most one milestone, in its own project. When an
-- item leaves its project, it leaves the milestone too (the trigger below).

begin;

create table desk_milestone (
  id          uuid primary key,
  org_id      uuid not null references organization(id),
  project_id  uuid not null,
  name        text not null check (btrim(name) <> '' and char_length(name) <= 100),
  due_on      date not null,
  -- Set by hand, and only for a milestone with no work items.
  reached_on  date,
  created_by  uuid not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  version     integer not null default 1,
  foreign key (project_id, org_id) references desk_project (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id)
);
create unique index desk_milestone_id_org_key on desk_milestone (id, org_id);
create index desk_milestone_project on desk_milestone (project_id, due_on);

alter table desk_work_item add column milestone_id uuid;
alter table desk_work_item add foreign key (milestone_id, org_id) references desk_milestone (id, org_id);
create index desk_work_item_milestone on desk_work_item (milestone_id) where milestone_id is not null;

create function desk_work_item_milestone_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  -- Leaving the project leaves the milestone, unless the same change names a milestone in the new project.
  if tg_op = 'UPDATE' and new.project_id is distinct from old.project_id and new.milestone_id is not distinct from old.milestone_id then
    new.milestone_id := null;
  end if;
  if new.milestone_id is not null and not exists (
      select 1 from public.desk_milestone m where m.id = new.milestone_id and m.org_id = new.org_id and m.project_id = new.project_id) then
    raise exception 'DESK_SCOPE: a work item can only be in a milestone of its own project' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_work_item_milestone_check before insert or update of project_id, milestone_id on desk_work_item
  for each row execute function desk_work_item_milestone_check();

create function desk_milestone_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' and not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login can add a milestone' using errcode = 'P0001';
  end if;
  if new.reached_on is not null and (tg_op = 'INSERT' or old.reached_on is null)
     and exists (select 1 from public.desk_work_item where milestone_id = new.id and org_id = new.org_id) then
    raise exception 'DOCUMENT_STATE: a milestone with work items is reached when they are done' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_milestone_check before insert or update on desk_milestone
  for each row execute function desk_milestone_check();

grant select, insert, delete on desk_milestone to flexy_app;
grant update (name, due_on, reached_on, updated_at, version) on desk_milestone to flexy_app;
grant update (milestone_id) on desk_work_item to flexy_app;

alter table desk_milestone enable row level security;
create policy org_isolation on desk_milestone to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_milestone as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
