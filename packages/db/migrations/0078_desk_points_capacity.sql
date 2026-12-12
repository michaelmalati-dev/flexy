-- B4 slice 8 (Backlog): the points each team login can take in a sprint
-- (decision 41), shown on the Backlog's "Capacity for Sprint N" card as points
-- assigned against points each person can take.
--
--   desk_points_capacity  one row per team login: sprint points they can take.
--                         Partners and owners set it; a login with no row has
--                         no capacity set, and the card says so rather than
--                         guessing from weekly hours.
--
-- Kept apart from desk_capacity (weekly hours, 0050): hours drive the Workload
-- screen, points drive sprint planning, and a person's hours are no promise
-- about their points. Team only: the restrictive app.desk_scope policy shows a
-- client session nothing.

begin;

create table desk_points_capacity (
  org_id     uuid not null references organization(id),
  user_id    uuid not null,
  points     integer not null check (points between 0 and 500),
  set_by     uuid not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, user_id),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (set_by, org_id) references desk_user (id, org_id)
);

-- Only team logins plan sprints.
create function desk_points_capacity_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.user_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login has points capacity' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_points_capacity_check before insert on desk_points_capacity
  for each row execute function desk_points_capacity_check();

grant select, insert on desk_points_capacity to flexy_app;
grant update (points, set_by, updated_at) on desk_points_capacity to flexy_app;
grant delete on desk_points_capacity to flexy_app;

alter table desk_points_capacity enable row level security;
create policy org_isolation on desk_points_capacity to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_points_capacity as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
