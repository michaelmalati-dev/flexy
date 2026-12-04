-- A temp table named tax_exemption can't stand in for the real one inside the
-- exemption guard (migration 0045). Its own file so it runs in a fresh
-- session: the trigger's plan must be built while the temp table exists.
-- Uses the exemptions 045 wrote: here the temp table holds none, so a second
-- exemption from Texas on the same days would look alone.

begin;
create temp table tax_exemption as select * from public.tax_exemption where false;
do $$
begin
  insert into public.tax_exemption (id, org_id, party_id, authority, certificate_number, valid_from)
  values (gen_random_uuid(), '00000000-0000-0000-0000-0000000044a1', '00000000-0000-0000-0000-0000000045b1', 'TX', 'C-9', '2026-03-01');
  raise exception 'FAILED: a temp tax_exemption table let a second exemption in force on the same day';
exception when others then
  if sqlerrm not like 'TAX_EXEMPTION_OVERLAP:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
rollback;

\echo 'tax exemption shadowing: refused'
