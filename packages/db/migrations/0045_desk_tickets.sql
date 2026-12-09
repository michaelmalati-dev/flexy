-- 0045_desk_tickets.sql
-- Taper Desk help tickets and the client chat.
--
-- A ticket belongs to one customer company (party). Its messages are the
-- chat: each is either visible to the client or an internal note the team
-- keeps to itself. Messages and the ticket's change history are append-only.
--
-- Two layers keep a client inside their own company:
--   1. The desk code reads and writes only the actor's company (packages/desk).
--   2. The database itself. Besides org_isolation, every ticket table has a
--      restrictive policy on app.desk_scope, which the desk code sets for each
--      transaction: 'staff' for a team login, or the client's company id. A
--      client scope sees only its company's tickets and, of their messages,
--      only the client-visible ones; it never sees the change history. An
--      unset scope sees nothing, so a forgotten setting fails closed.
-- Triggers also refuse an internal note written by a client login, a client
-- writing on another company's ticket, and an assignee who isn't on the team.

begin;

create table desk_ticket (
  id                  uuid primary key,
  org_id              uuid not null references organization(id),
  number              integer not null check (number > 0),
  party_id            uuid not null,
  subject             text not null check (btrim(subject) <> '' and char_length(subject) <= 200),
  priority            text not null check (priority in ('highest', 'high', 'medium', 'low')),
  status              text not null default 'new' check (status in ('new', 'open', 'waiting_on_client', 'resolved', 'closed')),
  assignee_id         uuid,
  created_by          uuid not null,
  created_at          timestamptz not null default now(),
  -- Response targets by priority, worked out from created_at by the desk code.
  reply_due_at        timestamptz not null,
  fix_due_at          timestamptz not null,
  first_response_at   timestamptz,
  resolved_at         timestamptz,
  -- Any activity, for the team; client-visible activity only, for the client,
  -- so an internal note doesn't move the ticket in the client's list.
  last_activity_at    timestamptz not null default now(),
  client_activity_at  timestamptz not null default now(),
  version             integer not null default 1,
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (assignee_id, org_id) references desk_user (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id),
  check (reply_due_at > created_at and fix_due_at >= reply_due_at),
  check ((status in ('resolved', 'closed')) = (resolved_at is not null))
);
create unique index desk_ticket_number_key on desk_ticket (org_id, number);
create unique index desk_ticket_id_org_key on desk_ticket (id, org_id);
create unique index desk_ticket_scope_key on desk_ticket (id, party_id, org_id);
create index desk_ticket_party on desk_ticket (party_id, client_activity_at desc);
create index desk_ticket_activity on desk_ticket (org_id, last_activity_at desc);

-- The next ticket number per organization. One row per org, locked by the
-- update that takes a number, so two new tickets never share one.
create table desk_ticket_counter (
  org_id       uuid primary key references organization(id),
  last_number  integer not null check (last_number >= 0)
);

create table desk_ticket_message (
  id          uuid primary key,
  -- Insertion order: the chat's order, even for two messages in one millisecond.
  seq         bigint generated always as identity unique,
  org_id      uuid not null references organization(id),
  ticket_id   uuid not null,
  -- The ticket's company, repeated so the scope policy needs no join; the
  -- foreign key keeps it equal to the ticket's.
  party_id    uuid not null,
  author_id   uuid not null,
  visibility  text not null check (visibility in ('client', 'internal')),
  body        text not null check (btrim(body) <> '' and char_length(body) <= 10000),
  created_at  timestamptz not null default now(),
  foreign key (ticket_id, party_id, org_id) references desk_ticket (id, party_id, org_id),
  foreign key (author_id, org_id) references desk_user (id, org_id)
);
create index desk_ticket_message_ticket on desk_ticket_message (ticket_id, seq);

create table desk_ticket_event (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references organization(id),
  ticket_id   uuid not null,
  party_id    uuid not null,
  actor_id    uuid not null,
  kind        text not null check (kind in ('status', 'priority', 'assignee')),
  from_value  text,
  to_value    text,
  created_at  timestamptz not null default now(),
  foreign key (ticket_id, party_id, org_id) references desk_ticket (id, party_id, org_id),
  foreign key (actor_id, org_id) references desk_user (id, org_id)
);
create index desk_ticket_event_ticket on desk_ticket_event (ticket_id, id);

-- Who may write what, checked in the database as well as in the desk code.
create function desk_ticket_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  k text;
  p uuid;
begin
  if tg_op = 'INSERT' then
    select kind, party_id into k, p from public.desk_user where id = new.created_by and org_id = new.org_id;
    if k = 'client' and p is distinct from new.party_id then
      raise exception 'DESK_SCOPE: a client login can open tickets only for its own company' using errcode = 'P0001';
    end if;
  end if;
  if new.assignee_id is not null and (tg_op = 'INSERT' or new.assignee_id is distinct from old.assignee_id) then
    if not exists (select 1 from public.desk_user where id = new.assignee_id and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login can be assigned a ticket' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
create trigger desk_ticket_check before insert or update on desk_ticket
  for each row execute function desk_ticket_check();

create function desk_ticket_message_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  k text;
  p uuid;
begin
  select kind, party_id into k, p from public.desk_user where id = new.author_id and org_id = new.org_id;
  if k is distinct from 'staff' and new.visibility = 'internal' then
    raise exception 'DESK_SCOPE: only the team writes internal notes' using errcode = 'P0001';
  end if;
  if k = 'client' and p is distinct from new.party_id then
    raise exception 'DESK_SCOPE: a client login can write only on its own company''s tickets' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_ticket_message_check before insert on desk_ticket_message
  for each row execute function desk_ticket_message_check();

-- The chat and the history are append-only, truncate included.
create trigger desk_ticket_message_append_only before update or delete on desk_ticket_message
  for each row execute function refuse_change();
create trigger desk_ticket_message_no_truncate before truncate on desk_ticket_message
  for each statement execute function refuse_change();
create trigger desk_ticket_event_append_only before update or delete on desk_ticket_event
  for each row execute function refuse_change();
create trigger desk_ticket_event_no_truncate before truncate on desk_ticket_event
  for each statement execute function refuse_change();

grant select, insert on desk_ticket, desk_ticket_counter, desk_ticket_message, desk_ticket_event to flexy_app;
grant update (status, priority, assignee_id, reply_due_at, fix_due_at, first_response_at, resolved_at,
              last_activity_at, client_activity_at, version) on desk_ticket to flexy_app;
grant update (last_number) on desk_ticket_counter to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['desk_ticket', 'desk_ticket_counter', 'desk_ticket_message', 'desk_ticket_event'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

-- The company scope. Restrictive: it narrows org_isolation, never widens it.
create policy desk_scope on desk_ticket as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff'
         or party_id::text = current_setting('app.desk_scope', true))
  with check (current_setting('app.desk_scope', true) = 'staff'
              or party_id::text = current_setting('app.desk_scope', true));

create policy desk_scope on desk_ticket_message as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff'
         or (party_id::text = current_setting('app.desk_scope', true) and visibility = 'client'))
  with check (current_setting('app.desk_scope', true) = 'staff'
              or (party_id::text = current_setting('app.desk_scope', true) and visibility = 'client'));

-- A client's reply can reopen its ticket, which records a status change, so a
-- client scope may add history for its own company's tickets; it never reads any.
create policy desk_scope on desk_ticket_event as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff'
              or party_id::text = current_setting('app.desk_scope', true));

commit;
