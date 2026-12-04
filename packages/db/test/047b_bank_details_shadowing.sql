-- A temp table can't stand in for principal inside the bank-detail request
-- trigger (migration 0047): an AI agent stays an AI agent, and the owner of
-- an asking agent stays its owner. Its own file so it runs in a fresh
-- session: the trigger's plan must be built while the temp table exists.
-- Uses the rows 047_bank_details.sql left, adding one waiting request.

set role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-0000000047a1', false);
insert into bank_details_request (id, org_id, party_id, details, base_version, proposed_by, proposed_at, phones_on_file, state) values
  ('00000000-0000-0000-0000-0000000047e3', '00000000-0000-0000-0000-0000000047a1', '00000000-0000-0000-0000-0000000047c1',
   '{"bankAccount": {"accountName": "Acme 3", "country": "US"}}', 1, '00000000-0000-0000-0000-0000000047b3', '2026-12-05 09:00:00+00',
   '[{"contactId": "00000000-0000-0000-0000-0000000047d1", "phone": "+1 918 555 0100"}]', 'waiting');

begin;
-- The forged rows say what the trigger would need to hear: the agent is a person, and nobody owns it.
create temp table principal as select * from public.principal where false;
insert into pg_temp.principal select * from public.principal where org_id = '00000000-0000-0000-0000-0000000047a1';
update pg_temp.principal set kind = 'person', owner_principal_id = null;

do $$
begin
  if (select count(*) from pg_temp.principal where kind = 'person') < 3 then raise exception 'FAILED: the forged rows are missing'; end if;
  begin
    update bank_details_request set state = 'rejected', decided_by = '00000000-0000-0000-0000-0000000047b3', decided_at = '2026-12-05 09:10:00+00',
      decision_reason = 'By the agent' where id = '00000000-0000-0000-0000-0000000047e3';
    raise exception 'FAILED: a temp principal let an AI agent decide';
  exception when others then
    if sqlerrm not like 'NOT_A_PERSON:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
  begin
    update bank_details_request set state = 'approved', decided_by = '00000000-0000-0000-0000-0000000047b1', decided_at = '2026-12-05 10:00:00+00',
      called_by = '00000000-0000-0000-0000-0000000047b2', called_at = '2026-12-05 09:30:00+00', called_phone = '+1 918 555 0100',
      called_contact_id = '00000000-0000-0000-0000-0000000047d1'
      where id = '00000000-0000-0000-0000-0000000047e3';
    raise exception 'FAILED: a temp principal let the asking agent''s owner approve';
  exception when others then
    if sqlerrm not like 'SELF_APPROVAL:%' then raise exception 'FAILED: %', sqlerrm; end if;
  end;
end;
$$;
rollback;
reset role;

\echo 'bank details shadowing: refused'
