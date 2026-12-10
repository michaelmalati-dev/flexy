-- Taper Desk Schedule: an hours estimate on each work item and "waits for"
-- links between work items in the same project. The schedule itself (dates,
-- slack, the path that sets the release date) is worked out on read, never
-- stored. Team only, same app.desk_scope policy as Work and Projects.

begin;

alter table desk_work_item add column estimate_hours integer
  check (estimate_hours is null or estimate_hours between 1 and 1000);

create table desk_work_dependency (
  org_id        uuid not null references organization(id),
  item_id       uuid not null,
  depends_on_id uuid not null,
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  primary key (item_id, depends_on_id),
  foreign key (item_id, org_id) references desk_work_item (id, org_id),
  foreign key (depends_on_id, org_id) references desk_work_item (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check (item_id <> depends_on_id)
);
create index desk_work_dependency_on on desk_work_dependency (depends_on_id);

-- Both items must be in the same project.
create function desk_work_dependency_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a uuid; b uuid;
begin
  select project_id into a from public.desk_work_item where id = new.item_id and org_id = new.org_id;
  select project_id into b from public.desk_work_item where id = new.depends_on_id and org_id = new.org_id;
  if a is null or b is null or a <> b then
    raise exception 'BAD_LINK: both work items must be in the same project' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_work_dependency_check before insert on desk_work_dependency
  for each row execute function desk_work_dependency_check();

grant select, insert, delete on desk_work_dependency to flexy_app;
grant update (estimate_hours) on desk_work_item to flexy_app;

alter table desk_work_dependency enable row level security;
create policy org_isolation on desk_work_dependency to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_work_dependency as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
