-- Runs first, before any test grants roles itself. The role that ran the
-- migrations must be able to SET ROLE flexy_app (#22 review): on Neon and
-- Supabase the owner is not a superuser, and on Postgres 16 creating a role
-- doesn't make its creator a member with the SET option.
do $$
begin
  if not exists (
    select 1 from pg_auth_members m
      join pg_roles r on r.oid = m.roleid
     where r.rolname = 'flexy_app'
       and m.member = (select oid from pg_roles where rolname = session_user)
       and m.set_option) then
    raise exception 'FAILED: % can''t SET ROLE flexy_app; the migrations must grant it', session_user;
  end if;
end;
$$;

\echo 'migration grants: the migrating role can switch to flexy_app'
