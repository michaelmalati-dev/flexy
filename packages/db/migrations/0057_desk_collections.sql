-- Taper Desk collections: what the team did to get each late invoice paid.
-- The amounts owed and how late they are come from the ledger (the invoice's
-- open item); this table only records the steps taken (a reminder sent, a call
-- made), notes, and holds (for example while a support ticket about the work
-- is open). Desk has no mail sender yet, so a step is logged by the person who
-- sent or made it. Append-only. Team only, same app.desk_scope policy.

begin;

create table desk_collection_event (
  id             uuid primary key,
  org_id         uuid not null references organization(id),
  document_id    uuid not null,
  kind           text not null check (kind in ('step', 'note', 'hold', 'release')),
  step           text check (step in ('before_due', 'day_1', 'day_14', 'day_30', 'day_60')),
  note           text check (note is null or (btrim(note) <> '' and char_length(note) <= 1000)),
  ticket_number  integer check (ticket_number is null or ticket_number > 0),
  actor_id       uuid not null,
  created_at     timestamptz not null default now(),
  seq            bigint generated always as identity unique,
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (actor_id, org_id) references desk_user (id, org_id),
  check ((kind = 'step') = (step is not null)),
  check (kind not in ('note', 'hold') or note is not null)
);
create index desk_collection_event_document on desk_collection_event (document_id, seq);
-- Each step is taken once per invoice.
create unique index desk_collection_event_step on desk_collection_event (org_id, document_id, step) where kind = 'step';

create function desk_collection_event_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.actor_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login works collections' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.document where id = new.document_id and org_id = new.org_id and kind = 'invoice' and direction = 'sales') then
    raise exception 'DESK_SCOPE: collections are for sales invoices' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_collection_event_guard before insert on desk_collection_event for each row execute function desk_collection_event_guard();
create trigger desk_collection_event_final before update or delete on desk_collection_event for each row execute function refuse_change();
create trigger desk_collection_event_no_truncate before truncate on desk_collection_event for each statement execute function refuse_change();

grant select, insert on desk_collection_event to flexy_app;

alter table desk_collection_event enable row level security;
create policy org_isolation on desk_collection_event to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_collection_event as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
