-- A temp table named tax_return can't stand in for the real one inside the
-- carried-credit guard (migration 0028). Its own file so it runs in a fresh
-- session: the trigger's plan must be built while the temp table exists.
-- Uses the returns 006 filed: here the temp table says a return with tax to
-- pay (c3) was owed back.

begin;
create temp table tax_return as select * from public.tax_return where false;
insert into pg_temp.tax_return select * from public.tax_return where org_id = '00000000-0000-0000-0000-000000002400';
update pg_temp.tax_return set amount_due = -500 where id = '00000000-0000-0000-0000-0000000024c3';
do $$
begin
  insert into public.tax_return_carried (carried_return_id, return_id, org_id)
  values ('00000000-0000-0000-0000-0000000024c3', '00000000-0000-0000-0000-0000000024d2', '00000000-0000-0000-0000-000000002400');
  raise exception 'FAILED: a temp tax_return table let a return with tax to pay be carried as a credit';
exception when others then
  if sqlerrm not like 'TAX_RETURN_INVALID: only a return that was owed back%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'carried credit shadowing: refused'
