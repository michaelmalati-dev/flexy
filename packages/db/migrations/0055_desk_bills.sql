-- Taper Desk bills: the approval trail around each bill. The bill itself is a
-- ledger purchase invoice (document kind 'invoice', direction 'purchase'), and
-- approving it is the ledger posting. This table keeps what the ledger has no
-- place for: who sent a bill back and why, who undid an approval, and who chose
-- to approve a bill flagged as a possible duplicate. Append-only.
-- Team only, same app.desk_scope policy as the rest of Desk.

begin;

create table desk_bill_event (
  id           uuid primary key default gen_random_uuid(),
  seq          bigint generated always as identity unique,
  org_id       uuid not null references organization(id),
  document_id  uuid not null,
  kind         text not null check (kind in ('sent_back', 'undone', 'duplicate_approved')),
  note         text check (note is null or (btrim(note) <> '' and char_length(note) <= 1000)),
  actor_id     uuid not null,
  created_at   timestamptz not null default now(),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (actor_id, org_id) references desk_user (id, org_id),
  check ((kind = 'sent_back') <= (note is not null))
);
create index desk_bill_event_document on desk_bill_event (document_id, seq);

create function desk_bill_event_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not exists (select 1 from public.desk_user where id = new.actor_id and org_id = new.org_id and kind = 'staff') then
    raise exception 'DESK_SCOPE: only a team login acts on bills' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_bill_event_guard before insert on desk_bill_event for each row execute function desk_bill_event_guard();
create trigger desk_bill_event_final before update or delete on desk_bill_event for each row execute function refuse_change();
create trigger desk_bill_event_no_truncate before truncate on desk_bill_event for each statement execute function refuse_change();

grant select, insert on desk_bill_event to flexy_app;

alter table desk_bill_event enable row level security;
create policy org_isolation on desk_bill_event to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_bill_event as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
