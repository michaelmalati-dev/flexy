-- Taper Desk: tell a person when someone else resets their password (QA round 1, M9).
-- Ported from branch qa-fixes-dec10, where it was 0063_desk_password_reset_mail.sql;
-- main's 0063 (access safety) already added 'security_notice', which this keeps.
-- Adds the 'password_reset' kind to the outbox. The email never carries the password.

begin;

alter table desk_outbox drop constraint desk_outbox_kind_check;
alter table desk_outbox add constraint desk_outbox_kind_check
  check (kind in ('ticket_reply', 'ticket_new', 'ticket_client_reply', 'update_published', 'collection_reminder', 'new_login', 'security_notice', 'password_reset'));

commit;
