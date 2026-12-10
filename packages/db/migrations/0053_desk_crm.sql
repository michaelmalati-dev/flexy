-- Taper Desk CRM: Taper's own sales pipeline. One row per prospect/deal moving
-- lead -> demo -> trial -> proposal -> won or lost. Leads and Pipeline are two
-- views of the same rows. Stage history is append-only; won and lost are final.
-- Team only, same app.desk_scope policy as Work. Money is integer minor units.

begin;

create table desk_deal (
  id               uuid primary key,
  org_id           uuid not null references organization(id),
  company          text not null check (btrim(company) <> '' and char_length(company) <= 200),
  contact_name     text check (contact_name is null or char_length(contact_name) <= 200),
  contact_email    text check (contact_email is null or char_length(contact_email) <= 320),
  source           text check (source is null or char_length(source) <= 100),
  industry         text check (industry is null or char_length(industry) <= 100),
  users            integer check (users is null or users between 1 and 100000),
  plan             text check (plan is null or char_length(plan) <= 60),
  monthly_cents    bigint not null default 0 check (monthly_cents >= 0 and monthly_cents <= 100000000),
  currency         text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  stage            text not null default 'lead' check (stage in ('lead', 'demo', 'trial', 'proposal', 'won', 'lost')),
  score            integer check (score is null or score between 0 and 100),
  score_note       text check (score_note is null or char_length(score_note) <= 300),
  owner_id         uuid,
  last_contact_on  date,
  lost_reason      text check (lost_reason is null or char_length(lost_reason) <= 1000),
  created_by       uuid not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  closed_at        timestamptz,
  version          integer not null default 1,
  foreign key (owner_id, org_id) references desk_user (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check ((stage in ('won', 'lost')) = (closed_at is not null)),
  check ((stage = 'lost') = (lost_reason is not null))
);
create unique index desk_deal_id_org_key on desk_deal (id, org_id);
create index desk_deal_stage on desk_deal (org_id, stage);

create table desk_deal_event (
  id          uuid primary key default gen_random_uuid(),
  seq         bigint generated always as identity unique,
  org_id      uuid not null references organization(id),
  deal_id     uuid not null,
  kind        text not null check (kind in ('created', 'stage', 'contact')),
  from_stage  text,
  to_stage    text,
  note        text check (note is null or char_length(note) <= 2000),
  actor_id    uuid not null,
  created_at  timestamptz not null default now(),
  foreign key (deal_id, org_id) references desk_deal (id, org_id),
  foreign key (actor_id, org_id) references desk_user (id, org_id)
);
create index desk_deal_event_deal on desk_deal_event (deal_id, seq);

create function desk_deal_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login adds deals' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if old.stage in ('won', 'lost') then
    raise exception 'DEAL_CLOSED: a won or lost deal does not change' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_deal_guard before insert or update on desk_deal for each row execute function desk_deal_guard();
create trigger desk_deal_event_final before update or delete on desk_deal_event for each row execute function refuse_change();
create trigger desk_deal_event_no_truncate before truncate on desk_deal_event for each statement execute function refuse_change();

grant select, insert on desk_deal to flexy_app;
grant update (company, contact_name, contact_email, source, industry, users, plan, monthly_cents, stage, score, score_note, owner_id,
              last_contact_on, lost_reason, updated_at, closed_at, version) on desk_deal to flexy_app;
grant select, insert on desk_deal_event to flexy_app;

alter table desk_deal enable row level security;
alter table desk_deal_event enable row level security;
create policy org_isolation on desk_deal to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_deal as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');
create policy org_isolation on desk_deal_event to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_deal_event as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
