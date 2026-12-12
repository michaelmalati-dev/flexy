-- B4 slice 12 (Workload): each team login's skills (decision 41), shown under
-- the person's name on the Workload grid ("Billing, ledger") and used by the
-- "Ways to fix" card to prefer someone whose skills match the work it moves.
--
--   desk_person_skills  one row per team login: up to six short skills, in
--                       the order they were typed. Partners and owners set
--                       them; everyone on the team reads them. A login with no
--                       row has no skills set, and the grid shows its role.
--
-- Plain words, not a fixed list: a skill matches a work item when the item's
-- title or its project's name contains it. Team only: the restrictive
-- app.desk_scope policy shows a client session nothing.

begin;

create table desk_person_skills (
  org_id     uuid not null references organization(id),
  user_id    uuid not null,
  skills     text[] not null check (cardinality(skills) between 1 and 6),
  set_by     uuid not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, user_id),
  foreign key (user_id, org_id) references desk_user (id, org_id),
  foreign key (set_by, org_id) references desk_user (id, org_id)
);

-- Each skill is 1 to 30 characters with no surrounding spaces (the API trims
-- and checks too; this keeps a direct write honest).
create function desk_person_skills_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  s text;
begin
  if not exists (select 1 from public.desk_user where id = new.user_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login has skills' using errcode = 'P0001';
  end if;
  foreach s in array new.skills loop
    if s is null or char_length(s) not between 1 and 30 or s <> btrim(s) then
      raise exception 'DESK_INPUT: a skill is 1 to 30 characters' using errcode = 'P0001';
    end if;
  end loop;
  return new;
end;
$$;
create trigger desk_person_skills_check before insert or update on desk_person_skills
  for each row execute function desk_person_skills_check();

grant select, insert on desk_person_skills to flexy_app;
grant update (skills, set_by, updated_at) on desk_person_skills to flexy_app;
grant delete on desk_person_skills to flexy_app;

alter table desk_person_skills enable row level security;
create policy org_isolation on desk_person_skills to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_person_skills as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
