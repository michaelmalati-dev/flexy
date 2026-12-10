-- Taper Desk email (decision 35 in the status doc). Every email Desk sends is
-- first a row here, written in the same transaction as the event that causes
-- it (a team reply, a new ticket, a published update, a collection reminder, a
-- new login), so an email is never sent for something that didn't happen and
-- never lost for something that did. A sender (the Resend API) picks queued
-- rows up and records how each went. Until the site has a Resend key, emails
-- wait here and the Outbox screen shows them. No email ever carries a password.
-- Team only, same app.desk_scope policy; a client's event queues its email
-- through the desk code, never by reading this table.

begin;

create table desk_outbox (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organization(id),
  kind          text not null check (kind in ('ticket_reply', 'ticket_new', 'ticket_client_reply', 'update_published', 'collection_reminder', 'new_login')),
  to_email      text not null check (to_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(to_email) <= 320),
  to_name       text check (to_name is null or char_length(to_name) <= 200),
  subject       text not null check (btrim(subject) <> '' and char_length(subject) <= 300),
  body          text not null check (char_length(body) <= 20000),
  ref_id        uuid,
  status        text not null default 'queued' check (status in ('queued', 'sent', 'failed')),
  attempts      integer not null default 0 check (attempts >= 0),
  last_error    text check (last_error is null or char_length(last_error) <= 1000),
  provider_id   text check (provider_id is null or char_length(provider_id) <= 200),
  created_at    timestamptz not null default now(),
  sent_at       timestamptz,
  check ((status = 'sent') = (sent_at is not null))
);
create index desk_outbox_queued on desk_outbox (org_id, created_at) where status = 'queued';
create index desk_outbox_recent on desk_outbox (org_id, created_at desc);

-- What a message said and to whom never changes; only how sending went.
grant select, insert on desk_outbox to flexy_app;
grant update (status, attempts, last_error, provider_id, sent_at) on desk_outbox to flexy_app;

alter table desk_outbox enable row level security;
create policy org_isolation on desk_outbox to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
-- Reading and sending are the team's. A client's own action (opening a ticket, replying) may queue an email
-- to the team: the insert is allowed in a client scope, but the client can't read the outbox.
create policy desk_scope_read on desk_outbox as restrictive for select to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff');
create policy desk_scope_change on desk_outbox as restrictive for update to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');
create policy desk_scope_insert on desk_outbox as restrictive for insert to flexy_app
  with check (current_setting('app.desk_scope', true) is not null and current_setting('app.desk_scope', true) <> '');

commit;
