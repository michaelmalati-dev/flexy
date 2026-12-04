-- What the database itself holds to for bank-detail changes (migration 0047;
-- CTL-7, AI-4). Run as flexy_app, the role every store transaction uses, with
-- the organization set; then as the owner, to show the triggers hold for any
-- writer. Each attempt must fail with the error named beside it.

\set org    '''00000000-0000-0000-0000-0000000047a1'''
\set org2   '''00000000-0000-0000-0000-0000000047a2'''
\set anna   '''00000000-0000-0000-0000-0000000047b1'''
\set ben    '''00000000-0000-0000-0000-0000000047b2'''
\set bot    '''00000000-0000-0000-0000-0000000047b3'''
\set mallory '''00000000-0000-0000-0000-0000000047b4'''
\set carol  '''00000000-0000-0000-0000-0000000047b5'''
\set acme   '''00000000-0000-0000-0000-0000000047c1'''
\set other  '''00000000-0000-0000-0000-0000000047c2'''
\set jo     '''00000000-0000-0000-0000-0000000047d1'''

insert into organization (id, name, reporting_currency) values (:org, 'Bank Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into principal (id, org_id, kind, name, owner_principal_id) values
  (:anna, :org, 'person', 'Anna', null), (:ben, :org, 'person', 'Ben', null),
  (:bot, :org, 'ai_agent', 'Inbox agent', :anna), (:mallory, :org2, 'person', 'Mallory', null), (:carol, :org, 'person', 'Carol', null);
insert into party (id, org_id, name) values (:acme, :org, 'Acme'), (:other, :org2, 'Other');

set role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-0000000047a1', false);

-- r1 asked by Anna, r2 by the agent Anna owns (each for its own party row below). Carol put
-- Jo's number on file; nobody is on record as putting Sam's there.
insert into bank_details_request (id, org_id, party_id, details, base_version, proposed_by, proposed_at, phones_on_file, state) values
  ('00000000-0000-0000-0000-0000000047e1', :org, :acme, '{"bankAccount": {"accountName": "Acme", "country": "US"}}', 0, :anna,
   '2026-12-03 20:00:00+00', '[{"contactId": "00000000-0000-0000-0000-0000000047d1", "phone": "+1 918 555 0100", "recordedBy": "00000000-0000-0000-0000-0000000047b5", "recordedAt": "2026-12-01T09:00:00.000Z"},
                               {"contactId": "00000000-0000-0000-0000-0000000047d2", "phone": "+1 918 555 0111"}]', 'waiting');

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000047a1';
  org2 uuid := '00000000-0000-0000-0000-0000000047a2';
  anna uuid := '00000000-0000-0000-0000-0000000047b1';
  ben uuid := '00000000-0000-0000-0000-0000000047b2';
  bot uuid := '00000000-0000-0000-0000-0000000047b3';
  carol uuid := '00000000-0000-0000-0000-0000000047b5';
  acme uuid := '00000000-0000-0000-0000-0000000047c1';
  other uuid := '00000000-0000-0000-0000-0000000047c2';
  r1 uuid := '00000000-0000-0000-0000-0000000047e1';
  jo text := '00000000-0000-0000-0000-0000000047d1';
  sam text := '00000000-0000-0000-0000-0000000047d2';
  ask text := 'insert into bank_details_request (id, org_id, party_id, details, base_version, proposed_by, proposed_at, phones_on_file, state) values (%L, %L, %L, %L, 0, %L, ''2026-12-03 20:00:00+00'', ''[]'', %L)';
  approve text := 'update bank_details_request set state = ''approved'', decided_by = %L, decided_at = ''2026-12-03 20:30:00+00'', called_by = %L, called_at = %L, called_phone = %L, called_contact_id = %L where id = %L';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('a request that starts approved', format(ask, gen_random_uuid(), org, acme, '{"x": 1}', anna, 'approved'), 'P0001'),
      ('a second request waiting for the same party', format(ask, gen_random_uuid(), org, acme, '{"x": 1}', anna, 'waiting'), '23505'),
      ('a request asking for nothing', format(ask, gen_random_uuid(), org, acme, '{}', anna, 'waiting'), '23514'),
      ('a request for another organization''s party', format(ask, gen_random_uuid(), org, other, '{"x": 1}', anna, 'waiting'), '23503'),
      ('a request filed under another organization', format(ask, gen_random_uuid(), org2, other, '{"x": 1}', anna, 'waiting'), '42501'),
      ('an approval with no call-back', format('update bank_details_request set state = ''approved'', decided_by = %L, decided_at = now() where id = %L', ben, r1), '23514'),
      ('an approval by whoever asked', format(approve, anna, ben, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), '23514'),
      ('a call-back by whoever asked', format(approve, ben, anna, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), '23514'),
      ('a call-back to a number not on file', format(approve, ben, ben, '2026-12-03 20:15:00+00', '+1 918 555 0199', jo, r1), '23514'),
      ('a call-back before the request', format(approve, ben, ben, '2026-12-03 19:59:00+00', '+1 918 555 0100', jo, r1), '23514'),
      ('a call-back after the decision', format(approve, ben, ben, '2026-12-03 20:31:00+00', '+1 918 555 0100', jo, r1), '23514'),
      ('an approval by an AI agent', format(approve, bot, ben, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), 'P0001'),
      ('a call-back by an AI agent', format(approve, ben, bot, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), 'P0001'),
      ('an approval by whoever put the number called on file', format(approve, carol, ben, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), 'P0001'),
      ('a call-back by whoever put the number called on file', format(approve, ben, carol, '2026-12-03 20:15:00+00', '+1 918 555 0100', jo, r1), 'P0001'),
      ('a call-back to a number nobody is on record as putting on file', format(approve, ben, ben, '2026-12-03 20:15:00+00', '+1 918 555 0111', sam, r1), 'P0001'),
      ('a rejection that doesn''t say why', format('update bank_details_request set state = ''rejected'', decided_by = %L, decided_at = now() where id = %L', ben, r1), '23514'),
      ('a decision with no time', format('update bank_details_request set state = ''rejected'', decided_by = %L, decision_reason = ''No'' where id = %L', ben, r1), '23514'),
      ('changing what was asked', format('update bank_details_request set details = ''{"y": 2}'' where id = %L', r1), '42501'),
      ('removing a request', format('delete from bank_details_request where id = %L', r1), '42501'),
      ('a version for a request still waiting', format('insert into party_bank_details (org_id, party_id, version, base_version, request_id, approved_by, effective_from) values (%L, %L, 1, 0, %L, %L, now())', org, acme, r1, ben), '23503')
    ) as t(what, sql, state)
  loop
    got := null;
    begin
      execute attempt.sql;
    exception when others then
      got := sqlstate;
    end;
    if got is distinct from attempt.state then
      raise exception 'FAILED: % gave %, expected %', attempt.what, coalesce(got, 'no error'), attempt.state;
    end if;
  end loop;
end;
$$;

-- Ben approves after calling Jo back on the number on file; version 1 follows.
update bank_details_request set state = 'approved', decided_by = :ben, decided_at = '2026-12-03 20:30:00+00',
  called_by = :ben, called_at = '2026-12-03 20:15:00+00', called_phone = '+1 918 555 0100', called_contact_id = :jo,
  second_factor = '{"method": "face_id", "verifiedAt": "2026-12-03T20:29:00.000Z"}'
  where id = '00000000-0000-0000-0000-0000000047e1';

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000047a1';
  anna uuid := '00000000-0000-0000-0000-0000000047b1';
  ben uuid := '00000000-0000-0000-0000-0000000047b2';
  acme uuid := '00000000-0000-0000-0000-0000000047c1';
  r1 uuid := '00000000-0000-0000-0000-0000000047e1';
  version text := 'insert into party_bank_details (org_id, party_id, version, base_version, request_id, approved_by, effective_from) values (%L, %L, %s, %s, %L, %L, %L)';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('version 2 with no version 1', format(version, org, acme, 2, 1, r1, ben, '2026-12-03 20:30:00+00'), '23503'),
      ('a version naming someone other than its approver', format(version, org, acme, 1, 0, r1, anna, '2026-12-03 20:30:00+00'), '23503'),
      ('a version in effect from another moment', format(version, org, acme, 1, 0, r1, ben, '2026-12-03 20:00:00+00'), '23503'),
      ('a version that skips a number', format(version, org, acme, 1, 1, r1, ben, '2026-12-03 20:30:00+00'), '23514'),
      ('deciding a decided request again', format('update bank_details_request set state = ''rejected'', decision_reason = ''Later'' where id = %L', r1), 'P0001')
    ) as t(what, sql, state)
  loop
    got := null;
    begin
      execute attempt.sql;
    exception when others then
      got := sqlstate;
    end;
    if got is distinct from attempt.state then
      raise exception 'FAILED: % gave %, expected %', attempt.what, coalesce(got, 'no error'), attempt.state;
    end if;
  end loop;
end;
$$;

insert into party_bank_details (org_id, party_id, version, base_version, request_id, approved_by, effective_from)
  values (:org, :acme, 1, 0, '00000000-0000-0000-0000-0000000047e1', :ben, '2026-12-03 20:30:00+00');

do $$
declare
  got text;
begin
  -- A second version from the same request, and changes to the version: refused.
  begin
    insert into party_bank_details (org_id, party_id, version, base_version, request_id, approved_by, effective_from)
      values ('00000000-0000-0000-0000-0000000047a1', '00000000-0000-0000-0000-0000000047c1', 2, 1,
              '00000000-0000-0000-0000-0000000047e1', '00000000-0000-0000-0000-0000000047b2', '2026-12-03 20:30:00+00');
    raise exception 'FAILED: a second version from one request';
  exception when others then
    if sqlstate not in ('23503', '23505') then raise exception 'FAILED: second version gave %: %', sqlstate, sqlerrm; end if;
  end;
  begin
    update party_bank_details set approved_by = '00000000-0000-0000-0000-0000000047b1';
    raise exception 'FAILED: a version was changed';
  exception when others then
    if sqlstate <> '42501' then raise exception 'FAILED: changing a version gave %: %', sqlstate, sqlerrm; end if;
  end;
  begin
    delete from party_bank_details;
    raise exception 'FAILED: a version was removed';
  exception when others then
    if sqlstate <> '42501' then raise exception 'FAILED: removing a version gave %: %', sqlstate, sqlerrm; end if;
  end;
end;
$$;

-- The agent Anna owns asks; neither Anna nor her agent approves it, Ben does.
insert into bank_details_request (id, org_id, party_id, details, base_version, proposed_by, proposed_at, phones_on_file, state) values
  ('00000000-0000-0000-0000-0000000047e2', :org, :acme, '{"bankAccount": {"accountName": "Acme 2", "country": "US"}}', 1, :bot,
   '2026-12-04 09:00:00+00', '[{"contactId": "00000000-0000-0000-0000-0000000047d1", "phone": "+1 918 555 0100", "recordedBy": "00000000-0000-0000-0000-0000000047b5"}]', 'waiting');
do $$
declare
  got text;
begin
  begin
    update bank_details_request set state = 'approved', decided_by = '00000000-0000-0000-0000-0000000047b1', decided_at = '2026-12-04 10:00:00+00',
      called_by = '00000000-0000-0000-0000-0000000047b2', called_at = '2026-12-04 09:30:00+00', called_phone = '+1 918 555 0100',
      called_contact_id = '00000000-0000-0000-0000-0000000047d1'
      where id = '00000000-0000-0000-0000-0000000047e2';
    raise exception 'FAILED: the owner of the asking agent approved';
  exception when others then
    if sqlerrm not like 'SELF_APPROVAL:%' then raise exception 'FAILED: owner approval gave %: %', sqlstate, sqlerrm; end if;
  end;
  begin
    update bank_details_request set state = 'approved', decided_by = '00000000-0000-0000-0000-0000000047b2', decided_at = '2026-12-04 10:00:00+00',
      called_by = '00000000-0000-0000-0000-0000000047b1', called_at = '2026-12-04 09:30:00+00', called_phone = '+1 918 555 0100',
      called_contact_id = '00000000-0000-0000-0000-0000000047d1'
      where id = '00000000-0000-0000-0000-0000000047e2';
    raise exception 'FAILED: the owner of the asking agent made the call-back';
  exception when others then
    if sqlerrm not like 'SELF_APPROVAL:%' then raise exception 'FAILED: owner call-back gave %: %', sqlstate, sqlerrm; end if;
  end;
end;
$$;
-- Whoever asked may withdraw it.
update bank_details_request set state = 'rejected', decided_by = '00000000-0000-0000-0000-0000000047b1', decided_at = '2026-12-04 09:10:00+00',
  decision_reason = 'Withdrawn: not from Acme' where id = '00000000-0000-0000-0000-0000000047e2';

-- Another organization sees and changes nothing.
select set_config('app.org_id', '00000000-0000-0000-0000-0000000047a2', false);
do $$
begin
  if (select count(*) from bank_details_request) <> 0 or (select count(*) from party_bank_details) <> 0 then
    raise exception 'FAILED: another organization sees bank details';
  end if;
  update bank_details_request set decision_reason = 'x';
  if found then raise exception 'FAILED: another organization changed a request'; end if;
end;
$$;
reset role;

-- As the owner, the triggers hold too: nothing asked changes, nothing is removed, nothing is truncated.
do $$
declare
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('changing what was asked', 'update bank_details_request set details = ''{"y": 2}'' where id = ''00000000-0000-0000-0000-0000000047e1'''),
      ('removing a request', 'delete from bank_details_request where id = ''00000000-0000-0000-0000-0000000047e1'''),
      ('changing a version', 'update party_bank_details set effective_from = now()'),
      ('removing a version', 'delete from party_bank_details'),
      ('truncating requests', 'truncate bank_details_request cascade'),
      ('truncating versions', 'truncate party_bank_details')
    ) as t(what, sql)
  loop
    got := null;
    begin
      execute attempt.sql;
    exception when others then
      got := sqlerrm;
    end;
    if got is null or got not like 'APPEND_ONLY:%' then
      raise exception 'FAILED: % as the owner gave %', attempt.what, coalesce(got, 'no error');
    end if;
  end loop;
end;
$$;

\echo 'bank details: guards hold'
