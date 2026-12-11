-- B4 slice 5 (Projects): a project's short code (decision 41), such as "M2"
-- or "Pilot", as the canvas shows it under each project's name and in the
-- Roadmap. Optional; when set it is unique in the organization, whatever the
-- letter case, so "M2" can only name one project.

begin;

alter table desk_project add column code text
  check (code is null or code ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,11}$');
create unique index desk_project_code_key on desk_project (org_id, upper(code)) where code is not null;
grant update (code) on desk_project to flexy_app;

commit;
