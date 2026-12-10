-- A temp table can't stand in for dimension_set_member inside the set ID
-- check (0070; see 003 and 042b for the same on other triggers). Its own file
-- so it runs in a fresh session: the trigger's plan must be built while the
-- temp table exists. As the application role, which may create temp tables.
-- Uses what 070 left behind: the set {DEPT = Sales} in organization ...7000.
--
-- The forged table holds the set's members as they were, so a check that read
-- it would see the old set, find its hash right, and let the new member in
-- ("NOT REFUSED").

grant flexy_app to current_user;

begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007000', true);
create temp table dimension_set_member as select * from public.dimension_set_member;
do $$
declare
  s1 char(64) := encode(sha256(convert_to('00000000-0000-0000-0000-000000007011=00000000-0000-0000-0000-000000007021', 'UTF8')), 'hex');
begin
  if (select count(*) from pg_temp.dimension_set_member where set_id = s1) <> 1 then
    raise exception 'FAILED SH1: the set 070 left behind is missing';
  end if;
  insert into public.dimension_set_member (org_id, set_id, dimension_id, value_id)
    values ('00000000-0000-0000-0000-000000007000', s1, '00000000-0000-0000-0000-000000007012', '00000000-0000-0000-0000-000000007022');
  set constraints all immediate;
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'DIMENSION_SET_MISMATCH: %' then
    raise exception 'FAILED SH1: a temp dimension_set_member table let a member into an existing set: %', sqlerrm;
  end if;
end;
$$;
rollback;

\echo 'dimension set shadowing: refused'
