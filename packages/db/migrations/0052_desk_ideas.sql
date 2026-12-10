-- Taper Desk Ideas: product ideas scored by reach x impact x how sure we are,
-- divided by weeks of work, with the client tickets that ask for them. A partner
-- or owner (never the person who submitted it) approves, parks or declines.
-- Approved and declined are final. Team only, same app.desk_scope policy as Work.

begin;

create table desk_idea (
  id             uuid primary key,
  org_id         uuid not null references organization(id),
  title          text not null check (btrim(title) <> '' and char_length(title) <= 200),
  problem        text not null check (btrim(problem) <> '' and char_length(problem) <= 4000),
  build          text check (build is null or char_length(build) <= 4000),
  done_when      text check (done_when is null or char_length(done_when) <= 2000),
  reach          integer not null check (reach between 1 and 5),
  impact         integer not null check (impact between 1 and 5),
  sure           integer not null check (sure between 1 and 5),
  weeks          numeric(3,1) not null check (weeks > 0 and weeks <= 25),
  status         text not null default 'needs_decision' check (status in ('needs_decision', 'approved', 'parked', 'declined')),
  submitted_by   uuid not null,
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text check (decision_note is null or char_length(decision_note) <= 2000),
  work_item_id   uuid,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1,
  foreign key (submitted_by, org_id) references desk_user (id, org_id),
  foreign key (decided_by, org_id) references desk_user (id, org_id),
  foreign key (work_item_id, org_id) references desk_work_item (id, org_id),
  check ((status = 'needs_decision') = (decided_by is null and decided_at is null)),
  check (decided_by is distinct from submitted_by),
  check ((status = 'approved') = (work_item_id is not null))
);
create unique index desk_idea_id_org_key on desk_idea (id, org_id);
create index desk_idea_status on desk_idea (org_id, status);

create table desk_idea_ticket (
  idea_id    uuid not null,
  ticket_id  uuid not null,
  org_id     uuid not null references organization(id),
  added_by   uuid not null,
  added_at   timestamptz not null default now(),
  primary key (idea_id, ticket_id),
  foreign key (idea_id, org_id) references desk_idea (id, org_id),
  foreign key (ticket_id, org_id) references desk_ticket (id, org_id),
  foreign key (added_by, org_id) references desk_user (id, org_id)
);

create function desk_idea_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.desk_user where id = new.submitted_by and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login submits ideas' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if old.status in ('approved', 'declined') then
    raise exception 'IDEA_DECIDED: an approved or declined idea does not change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_idea_guard before insert or update on desk_idea for each row execute function desk_idea_guard();

grant select, insert on desk_idea to flexy_app;
grant update (title, problem, build, done_when, reach, impact, sure, weeks, status, decided_by, decided_at, decision_note, work_item_id, updated_at, version)
  on desk_idea to flexy_app;
grant select, insert, delete on desk_idea_ticket to flexy_app;

alter table desk_idea enable row level security;
alter table desk_idea_ticket enable row level security;
create policy org_isolation on desk_idea to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_idea as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');
create policy org_isolation on desk_idea_ticket to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_idea_ticket as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
