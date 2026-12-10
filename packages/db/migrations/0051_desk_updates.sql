-- Taper Desk Updates: the weekly update for the partners. One per week. A draft
-- is written (drafted from live data, then edited) and, once published, never
-- changes. Team only, same app.desk_scope policy as Work. Nothing is emailed:
-- publishing makes the update visible on the Updates screen.

begin;

create table desk_update (
  id            uuid primary key,
  org_id        uuid not null references organization(id),
  week_start    date not null check (extract(isodow from week_start) = 1),
  status        text not null default 'draft' check (status in ('draft', 'published')),
  health        text not null check (health in ('on_track', 'at_risk', 'late')),
  summary       text not null check (char_length(summary) <= 2000),
  done_items    text[] not null default '{}' check (cardinality(done_items) <= 20),
  next_items    text[] not null default '{}' check (cardinality(next_items) <= 20),
  risks         text[] not null default '{}' check (cardinality(risks) <= 20),
  decisions     text[] not null default '{}' check (cardinality(decisions) <= 20),
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  published_at  timestamptz,
  published_by  uuid,
  version       integer not null default 1,
  foreign key (created_by, org_id) references desk_user (id, org_id),
  foreign key (published_by, org_id) references desk_user (id, org_id),
  check ((status = 'published') = (published_at is not null and published_by is not null))
);
create unique index desk_update_week_key on desk_update (org_id, week_start);

-- A published update is final.
create function desk_update_final() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.status = 'published' then
    raise exception 'UPDATE_PUBLISHED: a published update does not change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create function desk_update_author() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login writes updates' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_update_author before insert on desk_update for each row execute function desk_update_author();
create trigger desk_update_final before update on desk_update for each row execute function desk_update_final();

grant select, insert on desk_update to flexy_app;
grant update (health, summary, done_items, next_items, risks, decisions, status, published_at, published_by, updated_at, version)
  on desk_update to flexy_app;

alter table desk_update enable row level security;
create policy org_isolation on desk_update to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_update as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
