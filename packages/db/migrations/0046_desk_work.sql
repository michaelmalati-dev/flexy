-- 0046_desk_work.sql
-- Taper Desk Work: the board and backlog. Work items (tasks, bugs, stories)
-- grouped into sprints, with a history of changes. Team only: the same
-- app.desk_scope policy as the tickets (0045) shows a client session nothing.
--
-- An item with no sprint is in the backlog. The board shows the active
-- sprint's items by status: todo, in_progress, review, done. One sprint is
-- active at a time. An item may link to the help ticket it came from.

begin;

create table desk_sprint (
  id            uuid primary key,
  org_id        uuid not null references organization(id),
  name          text not null check (btrim(name) <> '' and char_length(name) <= 100),
  goal          text check (goal is null or char_length(goal) <= 500),
  starts_on     date not null,
  ends_on       date not null,
  status        text not null default 'planned' check (status in ('planned', 'active', 'completed')),
  started_at    timestamptz,
  completed_at  timestamptz,
  created_at    timestamptz not null default now(),
  version       integer not null default 1,
  check (ends_on >= starts_on),
  check ((status = 'planned') = (started_at is null)),
  check ((status = 'completed') = (completed_at is not null))
);
create unique index desk_sprint_id_org_key on desk_sprint (id, org_id);
-- One active sprint per organization.
create unique index desk_sprint_one_active on desk_sprint (org_id) where status = 'active';

create table desk_work_counter (
  org_id       uuid primary key references organization(id),
  last_number  integer not null check (last_number >= 0)
);

create table desk_work_item (
  id           uuid primary key,
  org_id       uuid not null references organization(id),
  number       integer not null check (number > 0),
  kind         text not null default 'task' check (kind in ('task', 'bug', 'story')),
  title        text not null check (btrim(title) <> '' and char_length(title) <= 200),
  description  text check (description is null or char_length(description) <= 10000),
  status       text not null default 'todo' check (status in ('todo', 'in_progress', 'review', 'done')),
  priority     text not null default 'medium' check (priority in ('highest', 'high', 'medium', 'low')),
  assignee_id  uuid,
  sprint_id    uuid,
  points       integer check (points is null or points between 0 and 100),
  ticket_id    uuid,
  created_by   uuid not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  done_at      timestamptz,
  version      integer not null default 1,
  foreign key (assignee_id, org_id) references desk_user (id, org_id),
  foreign key (sprint_id, org_id) references desk_sprint (id, org_id),
  foreign key (ticket_id, org_id) references desk_ticket (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check ((status = 'done') = (done_at is not null))
);
create unique index desk_work_item_number_key on desk_work_item (org_id, number);
create unique index desk_work_item_id_org_key on desk_work_item (id, org_id);
create index desk_work_item_sprint on desk_work_item (org_id, sprint_id);
create index desk_work_item_assignee on desk_work_item (assignee_id) where assignee_id is not null;
create index desk_work_item_ticket on desk_work_item (ticket_id) where ticket_id is not null;

create table desk_work_event (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references organization(id),
  item_id     uuid not null,
  actor_id    uuid not null,
  kind        text not null check (kind in ('status', 'priority', 'assignee', 'sprint')),
  from_value  text,
  to_value    text,
  created_at  timestamptz not null default now(),
  foreign key (item_id, org_id) references desk_work_item (id, org_id),
  foreign key (actor_id, org_id) references desk_user (id, org_id)
);
create index desk_work_event_item on desk_work_event (item_id, id);

-- Only a team login owns work, and only a team login makes it.
create function desk_work_item_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.assignee_id is not null and (tg_op = 'INSERT' or new.assignee_id is distinct from old.assignee_id) then
    if not exists (select 1 from public.desk_user where id = new.assignee_id and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login can be assigned work' using errcode = 'P0001';
    end if;
  end if;
  if tg_op = 'INSERT' and not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login can create work' using errcode = 'P0001';
  end if;
  -- A finished sprint takes no new items.
  if new.sprint_id is not null and (tg_op = 'INSERT' or new.sprint_id is distinct from old.sprint_id) then
    if exists (select 1 from public.desk_sprint where id = new.sprint_id and org_id = new.org_id and status = 'completed') then
      raise exception 'SPRINT_COMPLETED: a completed sprint takes no new items' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger desk_work_item_check before insert or update on desk_work_item
  for each row execute function desk_work_item_check();

-- The history is append-only, truncate included.
create trigger desk_work_event_append_only before update or delete on desk_work_event
  for each row execute function refuse_change();
create trigger desk_work_event_no_truncate before truncate on desk_work_event
  for each statement execute function refuse_change();

grant select, insert on desk_sprint, desk_work_counter, desk_work_item, desk_work_event to flexy_app;
grant update (name, goal, starts_on, ends_on, status, started_at, completed_at, version) on desk_sprint to flexy_app;
grant update (last_number) on desk_work_counter to flexy_app;
grant update (kind, title, description, status, priority, assignee_id, sprint_id, points, ticket_id,
              updated_at, done_at, version) on desk_work_item to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['desk_sprint', 'desk_work_counter', 'desk_work_item', 'desk_work_event'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
    -- Team only. A client session, or one with no scope set, sees nothing.
    execute format(
      'create policy desk_scope on %I as restrictive to flexy_app
         using (current_setting(''app.desk_scope'', true) = ''staff'')
         with check (current_setting(''app.desk_scope'', true) = ''staff'')', t);
  end loop;
end;
$$;

commit;
