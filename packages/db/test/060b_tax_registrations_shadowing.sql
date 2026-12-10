-- A temp table named tax_registration can't stand in for the real one inside
-- the registration guard (migration 0060). Its own file so it runs in a
-- fresh session: the trigger's plan must be built while the temp table
-- exists. Uses the registrations 060 wrote: here the temp table holds none,
-- so a second registration in force on Texas's days would look alone.

begin;
create temp table tax_registration as select * from public.tax_registration where false;
do $$
begin
  insert into public.tax_registration (id, org_id, entity_id, authority, valid_from, due_on)
  values (gen_random_uuid(), '00000000-0000-0000-0000-0000000060a1', '00000000-0000-0000-0000-0000000060e1', 'TX', '2026-03-01', 'invoice');
  raise exception 'FAILED: a temp tax_registration table let a second registration in force on the same day';
exception when others then
  if sqlerrm not like 'TAX_REGISTRATION_OVERLAP:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'tax registration shadowing: refused'
