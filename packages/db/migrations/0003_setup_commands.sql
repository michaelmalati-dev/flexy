-- 0003_setup_commands.sql
-- Setup commands write the audit log (CTL-6). Each command carries a request
-- key like a posting does (LED-12), so a retried command applies once.

begin;

alter table audit_log
  add column key_scope text,
  add column request_key text,
  add column request_hash char(64),
  add column hash_version smallint not null default 1;

create unique index audit_log_command_key on audit_log (org_id, key_scope, request_key)
  where request_key is not null;

-- Account commands replace an account's entity list and dimension rules.
grant delete on account_entity, account_dimension_rule to flexy_app;

commit;
