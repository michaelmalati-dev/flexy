-- QA round 5.
--
--   desk_document_move  R5-L-6: how many times a bill or expense has been
--                       sent back or resubmitted. Neither posts, so neither
--                       moved the version Desk shows (the ledger version plus
--                       posting events), and a replayed "send back" could undo
--                       a resubmission. Desk's version now adds this count.
--   desk_mail_status    R5-L-5: why sending last stopped (the provider refused
--                       the site's key or sender), kept until an email goes out,
--                       so the Outbox can say so after a reload or a scheduled
--                       run, not only right after "Send now".
--
-- Both are the team's: staff scope only.

begin;

create table desk_document_move (
  org_id       uuid not null references organization(id),
  document_id  uuid not null,
  moves        integer not null default 0 check (moves >= 0),
  primary key (org_id, document_id),
  foreign key (org_id, document_id) references document (org_id, id)
);

create table desk_mail_status (
  org_id      uuid primary key references organization(id),
  stopped     text check (stopped is null or (btrim(stopped) <> '' and char_length(stopped) <= 1000)),
  stopped_at  timestamptz,
  check ((stopped is null) = (stopped_at is null))
);

grant select, insert, update on desk_document_move, desk_mail_status to flexy_app;

alter table desk_document_move enable row level security;
alter table desk_mail_status enable row level security;
do $$
declare
  t text;
begin
  foreach t in array array['desk_document_move', 'desk_mail_status'] loop
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
    execute format(
      'create policy desk_scope on %I as restrictive to flexy_app
         using (current_setting(''app.desk_scope'', true) = ''staff'')
         with check (current_setting(''app.desk_scope'', true) = ''staff'')', t);
  end loop;
end;
$$;

commit;
