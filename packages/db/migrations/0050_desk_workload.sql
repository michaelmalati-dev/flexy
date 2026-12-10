-- Taper Desk Workload: each team login's weekly hours (default 40 when none is
-- set) and their time off. The load itself (assigned hours against available
-- hours, by week) is worked out on read from work items, estimates, projects
-- and sprints, never stored. Team only, same app.desk_scope policy as Work.

begin;

create table desk_capacity (
  org_id       uuid not null references organization(id),
  user_id      uuid not null,
  weekly_hours integer not null check (weekly_hours between 1 and 80),
  updated_at   timestamptz not null default now(),
  primary key (org_id, user_id),
  foreign key (user_id, org_id) references desk_user (id, org_id)
);

create table desk_time_off (
  id         uuid primary key,
  org_id     uuid not null references organization(id),
  user_id    uuid not null,
  starts_on  date not null,
  ends_on    date not null,
  note       text check (note is null or char_length(note) <= 200),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check (ends_on >= starts_on),
  check (ends_on - starts_on <= 366)
);
create index desk_time_off_user on desk_time_off (org_id, user_id, starts_on);

-- Only team logins have a workload.
create function desk_workload_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.user_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login has a workload' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_capacity_check before insert on desk_capacity for each row execute function desk_workload_check();
create trigger desk_time_off_check before insert on desk_time_off for each row execute function desk_workload_check();

grant select, insert on desk_capacity, desk_time_off to flexy_app;
grant update (weekly_hours, updated_at) on desk_capacity to flexy_app;
grant delete on desk_time_off to flexy_app;
-- `select ... for update` needs an update privilege on some column.
grant update (note) on desk_time_off to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['desk_capacity', 'desk_time_off'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
    execute format(
      'create policy desk_scope on %I as restrictive to flexy_app
         using (current_setting(''app.desk_scope'', true) = ''staff'')
         with check (current_setting(''app.desk_scope'', true) = ''staff'')', t);
  end loop;
end;
$$;

commit;
