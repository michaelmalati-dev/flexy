-- QA round 2, Mediums 3 to 5 (access and email safety).
--
--   desk_user.created_by   who added a login, so a client admin's additions
--                          can be counted (at most 5 an hour and 20 a day per
--                          company). Null for logins made before this and for
--                          the first owner.
--   sign-in log            'password_change_failed': a wrong current password
--                          on Change password counts toward the same lockout
--                          as sign-in, and is logged like it.
--   outbox                 'security_notice': the email that tells a person
--                          their password changed, or that their login was
--                          locked after wrong passwords.

begin;

alter table desk_user add column created_by uuid;
alter table desk_user add foreign key (created_by, org_id) references desk_user (id, org_id);
create index desk_user_created_by on desk_user (org_id, party_id, created_at) where created_by is not null;

alter table desk_sign_in_log drop constraint desk_sign_in_log_event_check;
alter table desk_sign_in_log add constraint desk_sign_in_log_event_check
  check (event in ('sign_in', 'sign_in_failed', 'locked', 'sign_out', 'password_changed', 'password_change_failed'));

alter table desk_outbox drop constraint desk_outbox_kind_check;
alter table desk_outbox add constraint desk_outbox_kind_check
  check (kind in ('ticket_reply', 'ticket_new', 'ticket_client_reply', 'update_published', 'collection_reminder', 'new_login', 'security_notice'));

commit;
