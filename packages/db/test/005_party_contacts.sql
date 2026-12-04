-- What the database itself keeps for a party's contacts and addresses
-- (migration 0027; DOC-25): one billing address, one default shipping
-- address, a two-capital-letter country, one to four street lines, known
-- contact roles, a recipient that is a contact of the same party, and no row
-- under another organization's party. Each attempt must fail.

\set org    '''00000000-0000-0000-0000-0000000027a1'''
\set org2   '''00000000-0000-0000-0000-0000000027a2'''
\set party  '''00000000-0000-0000-0000-0000000027b1'''
\set jo     '''00000000-0000-0000-0000-0000000027c1'''

insert into organization (id, name, reporting_currency) values (:org, 'Contacts Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into party (id, org_id, kind, name) values (:party, :org, 'customer', 'Acme');
insert into party_contact (party_id, id, org_id, position, name, email, roles)
  values (:party, :jo, :org, 0, 'Jo', 'jo@acme.example', '{billing}');
insert into party_address (party_id, id, org_id, position, kind, lines, country, is_default) values
  (:party, '00000000-0000-0000-0000-0000000027d1', :org, 0, 'billing', '{"1 Main St"}', 'US', true),
  (:party, '00000000-0000-0000-0000-0000000027d2', :org, 1, 'shipping', '{"9 Port Rd"}', 'US', true);
insert into party_default_recipient (party_id, document_type, contact_id, org_id, position) values (:party, 'invoice', :jo, :org, 0);

do $$
declare
  party uuid := '00000000-0000-0000-0000-0000000027b1';
  org uuid := '00000000-0000-0000-0000-0000000027a1';
  org2 uuid := '00000000-0000-0000-0000-0000000027a2';
  jo uuid := '00000000-0000-0000-0000-0000000027c1';
  attempt record;
begin
  for attempt in
    select * from (values
      ('a second billing address',
       format('insert into party_address (party_id, id, org_id, position, kind, lines, country) values (%L, gen_random_uuid(), %L, 2, ''billing'', ''{x}'', ''US'')', party, org)),
      ('a second default shipping address',
       format('insert into party_address (party_id, id, org_id, position, kind, lines, country, is_default) values (%L, gen_random_uuid(), %L, 2, ''shipping'', ''{x}'', ''US'', true)', party, org)),
      ('a lower-case country',
       format('insert into party_address (party_id, id, org_id, position, kind, lines, country) values (%L, gen_random_uuid(), %L, 2, ''shipping'', ''{x}'', ''us'')', party, org)),
      ('an address with no street line',
       format('insert into party_address (party_id, id, org_id, position, kind, lines, country) values (%L, gen_random_uuid(), %L, 2, ''shipping'', ''{}'', ''US'')', party, org)),
      ('an unknown contact role',
       format('insert into party_contact (party_id, id, org_id, position, name, roles) values (%L, gen_random_uuid(), %L, 1, ''Sam'', ''{boss}'')', party, org)),
      ('a contact with no name',
       format('insert into party_contact (party_id, id, org_id, position, name) values (%L, gen_random_uuid(), %L, 1, ''  '')', party, org)),
      ('a recipient who is not a contact',
       format('insert into party_default_recipient (party_id, document_type, contact_id, org_id, position) values (%L, ''quote'', gen_random_uuid(), %L, 0)', party, org)),
      ('an unknown document type',
       format('insert into party_default_recipient (party_id, document_type, contact_id, org_id, position) values (%L, ''payslip'', %L, %L, 0)', party, jo, org)),
      ('a contact under another organization''s party',
       format('insert into party_contact (party_id, id, org_id, position, name) values (%L, gen_random_uuid(), %L, 1, ''Mallory'')', party, org2)),
      ('an address under another organization''s party',
       format('insert into party_address (party_id, id, org_id, position, kind, lines, country) values (%L, gen_random_uuid(), %L, 2, ''shipping'', ''{x}'', ''US'')', party, org2)),
      ('removing a contact who is a default recipient',
       format('delete from party_contact where party_id = %L and id = %L', party, jo))
    ) as t(what, sql)
  loop
    begin
      execute attempt.sql;
      raise exception 'FAILED: the database accepted %', attempt.what;
    exception
      when unique_violation or check_violation or foreign_key_violation or string_data_right_truncation then null;
    end;
  end loop;
end;
$$;

\echo 'party contacts: the database refused every bad row'
