-- 0047_desk_time.sql
-- Taper Desk time tracking: time entries, a running timer per person, weekly
-- timesheets and their approval. Time is internal (cost and capacity, not
-- client billing). Team only: the same app.desk_scope policy as 0045 and 0046
-- shows a client session nothing.
--
-- Money is integer minor units with a currency, never floats. Each entry keeps
-- the cost it was worth when logged (minutes at the loaded hourly cost then in
-- force), so a later rate change doesn't rewrite history.
--
-- A week (Monday to Sunday) is one timesheet per person. Once it is submitted
-- or approved its entries can't be added, changed or deleted, and nobody can
-- decide their own timesheet; the database checks both.

begin;

create table desk_time_setting (
  org_id                      uuid primary key references organization(id),
  loaded_cost_minor_per_hour  integer not null default 9000 check (loaded_cost_minor_per_hour >= 0),
  currency                    char(3) not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  updated_at                  timestamptz not null default now()
);

create table desk_time_entry (
  id           uuid primary key,
  org_id       uuid not null references organization(id),
  user_id      uuid not null,
  work_date    date not null,
  minutes      integer not null check (minutes between 1 and 1440),
  party_id     uuid,
  work_item_id uuid,
  ticket_id    uuid,
  description  text check (description is null or char_length(description) <= 500),
  cost_minor   bigint not null check (cost_minor >= 0),
  currency     char(3) not null check (currency ~ '^[A-Z]{3}$'),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (work_item_id, org_id) references desk_work_item (id, org_id),
  foreign key (ticket_id, org_id) references desk_ticket (id, org_id)
);
create index desk_time_entry_user_date on desk_time_entry (org_id, user_id, work_date);
create index desk_time_entry_party on desk_time_entry (party_id) where party_id is not null;
create index desk_time_entry_item on desk_time_entry (work_item_id) where work_item_id is not null;

-- At most one running timer per person.
create table desk_timer (
  user_id       uuid primary key,
  org_id        uuid not null references organization(id),
  started_at    timestamptz not null,
  party_id      uuid,
  work_item_id  uuid,
  ticket_id     uuid,
  description   text check (description is null or char_length(description) <= 500),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (work_item_id, org_id) references desk_work_item (id, org_id),
  foreign key (ticket_id, org_id) references desk_ticket (id, org_id)
);

create table desk_timesheet (
  org_id         uuid not null references organization(id),
  user_id        uuid not null,
  week_start     date not null check (extract(isodow from week_start) = 1),
  status         text not null default 'submitted' check (status in ('submitted', 'approved', 'rejected')),
  submitted_at   timestamptz not null,
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text check (decision_note is null or char_length(decision_note) <= 500),
  version        integer not null default 1,
  primary key (user_id, week_start),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (decided_by, org_id) references desk_user (id, org_id),
  check ((status = 'submitted') = (decided_at is null)),
  check ((status = 'submitted') = (decided_by is null)),
  -- Nobody approves or rejects their own timesheet.
  check (decided_by is null or decided_by <> user_id)
);
create index desk_timesheet_status on desk_timesheet (org_id, status, week_start);

-- Every submit and decision, append-only. A timesheet row is the current state.
create table desk_timesheet_event (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references organization(id),
  user_id     uuid not null,
  week_start  date not null,
  actor_id    uuid not null,
  event       text not null check (event in ('submitted', 'approved', 'rejected')),
  note        text,
  minutes     integer not null,
  created_at  timestamptz not null default now(),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (actor_id, org_id) references desk_user (id, org_id)
);
create index desk_timesheet_event_sheet on desk_timesheet_event (user_id, week_start, id);

-- Only a team login logs time, and a submitted or approved week is locked.
create function desk_time_entry_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  d date;
  u uuid;
  st text;
begin
  if tg_op <> 'DELETE' and (tg_op = 'INSERT' or new.user_id is distinct from old.user_id) then
    if not exists (select 1 from public.desk_user where id = new.user_id and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login logs time' using errcode = 'P0001';
    end if;
  end if;
  for d, u in
    select old.work_date, old.user_id where tg_op in ('UPDATE', 'DELETE')
    union
    select new.work_date, new.user_id where tg_op in ('INSERT', 'UPDATE')
  loop
    select s.status into st from public.desk_timesheet s
     where s.user_id = u and s.week_start = date_trunc('week', d)::date;
    if st in ('submitted', 'approved') then
      raise exception 'TIMESHEET_LOCKED: the week of % is % and takes no changes', date_trunc('week', d)::date, st using errcode = 'P0001';
    end if;
  end loop;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;
create trigger desk_time_entry_check before insert or update or delete on desk_time_entry
  for each row execute function desk_time_entry_check();

create trigger desk_timesheet_event_append_only before update or delete on desk_timesheet_event
  for each row execute function refuse_change();
create trigger desk_timesheet_event_no_truncate before truncate on desk_timesheet_event
  for each statement execute function refuse_change();

grant select, insert on desk_time_setting, desk_time_entry, desk_timer, desk_timesheet, desk_timesheet_event to flexy_app;
grant update (loaded_cost_minor_per_hour, currency, updated_at) on desk_time_setting to flexy_app;
grant update (work_date, minutes, party_id, work_item_id, ticket_id, description, cost_minor, currency, updated_at, version) on desk_time_entry to flexy_app;
grant delete on desk_time_entry, desk_timer to flexy_app;
grant update (started_at) on desk_timer to flexy_app; -- row locks (select ... for update) need an update privilege
grant update (status, submitted_at, decided_by, decided_at, decision_note, version) on desk_timesheet to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['desk_time_setting', 'desk_time_entry', 'desk_timer', 'desk_timesheet', 'desk_timesheet_event'] loop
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
