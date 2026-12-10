-- Taper Desk: tell a person when someone else resets their password (QA finding M9).
-- Adds the 'password_reset' kind to the outbox. The email never carries the password.

begin;

alter table desk_outbox drop constraint desk_outbox_kind_check;
alter table desk_outbox add constraint desk_outbox_kind_check
  check (kind in ('ticket_reply', 'ticket_new', 'ticket_client_reply', 'update_published', 'collection_reminder', 'new_login', 'password_reset'));

commit;
