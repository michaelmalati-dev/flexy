-- QA round 2, Medium: failing emails at the front of the outbox held up newer
-- mail for about 25 minutes, and retries came every five minutes with no
-- backoff. Each email now has the time of its next try: a failure that may
-- pass (Resend busy or down) waits 1, 2, 4 ... 60 minutes; the sender takes
-- only emails that are due, fresh ones before retries.

begin;

alter table desk_outbox add column next_attempt_at timestamptz not null default now();
create index desk_outbox_due on desk_outbox (org_id, attempts, next_attempt_at) where status = 'queued';
grant update (next_attempt_at) on desk_outbox to flexy_app;

commit;
