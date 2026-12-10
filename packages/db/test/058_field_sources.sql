-- What the database itself holds to for defaults and the accuracy count
-- (migration 0058; DIM-3, DIM-5, AI-1). As flexy_app, with the organization
-- set: a default belongs to an account or a person and its value to its
-- dimension; an outcome is judged as it says, names what stands behind it, and
-- is never changed or removed. Each attempt must fail with the error named.

\set org   '''00000000-0000-0000-0000-0000000058a1'''
\set org2  '''00000000-0000-0000-0000-0000000058a2'''
\set cal   '''00000000-0000-0000-0000-0000000058c1'''
\set ent   '''00000000-0000-0000-0000-0000000058e1'''
\set ann   '''00000000-0000-0000-0000-0000000058b1'''
\set acct  '''00000000-0000-0000-0000-0000000058f1'''
\set acct2 '''00000000-0000-0000-0000-0000000058f2'''
\set dept  '''00000000-0000-0000-0000-0000000058d1'''
\set fund  '''00000000-0000-0000-0000-0000000058d2'''
\set ops   '''00000000-0000-0000-0000-0000000058d3'''
\set grant '''00000000-0000-0000-0000-0000000058d4'''
\set party '''00000000-0000-0000-0000-0000000058a9'''
\set doc   '''00000000-0000-0000-0000-0000000058aa'''

insert into organization (id, name, reporting_currency) values (:org, 'Sources Org', 'USD'), (:org2, 'Other Org', 'USD');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into principal (id, org_id, kind, name) values (:ann, :org, 'person', 'Ann');
insert into account (id, org_id, code, name, account_type) values (:acct, :org, '6200', 'Supplies', 'expense'), (:acct2, :org2, '6200', 'Supplies', 'expense');
insert into dimension (id, org_id, code, name) values (:dept, :org, 'DEPT', 'Department'), (:fund, :org, 'FUND', 'Fund');
insert into dimension_value (id, org_id, dimension_id, code, name) values (:ops, :org, :dept, 'OPS', 'Operations'), (:grant, :org, :fund, 'GRANT', 'Grant');
insert into party (id, org_id, name) values (:party, :org, 'Supplier');
insert into document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at)
  values (:doc, :org, 'invoice', 'purchase', :ent, 'draft', 1, :ann, now());

set role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-0000000058a1', false);

insert into dimension_default (org_id, account_id, entity_id, dimension_id, value_id) values (:org, :acct, :ent, :dept, :ops);
insert into dimension_default (org_id, principal_id, dimension_id, value_id) values (:org, :ann, :dept, :ops);
insert into suggestion_outcome (org_id, suggestion_id, document_id, entity_id, party_id, kind, direction, approval_key, approval_hash, event_count,
                                version, line_no, field, source, model_version, suggested, approved, outcome, recorded_at)
  values (:org, '00000000-0000-0000-0000-0000000058b9', :doc, :ent, :party, 'invoice', 'purchase', 'doc:x:0:approve', repeat('a', 64), 0,
          1, 1, 'accountId', 'ai', 'm1', 'x', 'y', 'changed', now());

do $$
declare
  org uuid := '00000000-0000-0000-0000-0000000058a1';
  org2 uuid := '00000000-0000-0000-0000-0000000058a2';
  ent uuid := '00000000-0000-0000-0000-0000000058e1';
  ann uuid := '00000000-0000-0000-0000-0000000058b1';
  acct uuid := '00000000-0000-0000-0000-0000000058f1';
  acct2 uuid := '00000000-0000-0000-0000-0000000058f2';
  dept uuid := '00000000-0000-0000-0000-0000000058d1';
  ops uuid := '00000000-0000-0000-0000-0000000058d3';
  grant_ uuid := '00000000-0000-0000-0000-0000000058d4';
  party uuid := '00000000-0000-0000-0000-0000000058a9';
  doc uuid := '00000000-0000-0000-0000-0000000058aa';
  d text := 'insert into dimension_default (org_id, account_id, entity_id, principal_id, dimension_id, value_id) values (%L, %L, %L, %L, %L, %L)';
  o text := 'insert into suggestion_outcome (org_id, suggestion_id, document_id, entity_id, party_id, kind, direction, approval_key, approval_hash, event_count, version, line_no, field, source, model_version, rule_id, suggested, approved, outcome, recorded_at) values (%L, gen_random_uuid(), %L, %L, %L, ''invoice'', ''purchase'', %L, repeat(''b'', 64), 0, 1, 1, %L, %L, %L, %L, ''x'', %L, %L, now())';
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('a default for an account and a person at once', format(d, org, acct, null, ann, dept, ops), '23514'),
      ('a default for nobody', format(d, org, null, null, null, dept, ops), '23514'),
      ('a person''s default for one entity', format(d, org, null, ent, ann, dept, ops), '23514'),
      ('a second default for the same dimension', format(d, org, acct, ent, null, dept, ops), '23505'),
      ('a value of another dimension', format(d, org, acct, null, null, dept, grant_), '23503'),
      ('another organization''s account', format(d, org, acct2, null, null, dept, ops), '23503'),
      ('a default filed under another organization', format(d, org2, acct2, null, null, dept, ops), '42501'),
      ('a kept outcome whose value changed', format(o, org, doc, ent, party, 'doc:x:0:approve', 'accountId', 'party', null, null, 'y', 'kept'), '23514'),
      ('a changed outcome whose value didn''t', format(o, org, doc, ent, party, 'doc:x:0:approve', 'accountId', 'party', null, null, 'x', 'changed'), '23514'),
      ('an AI outcome naming no model', format(o, org, doc, ent, party, 'doc:x:0:approve', 'accountId', 'ai', null, null, 'x', 'kept'), '23514'),
      ('a rule''s outcome naming no rule', format(o, org, doc, ent, party, 'doc:x:0:approve', 'accountId', 'rule', null, null, 'x', 'kept'), '23514'),
      ('an unknown source', format(o, org, doc, ent, party, 'doc:x:0:approve', 'accountId', 'guess', null, null, 'x', 'kept'), '23514'),
      ('a field no source fills', format(o, org, doc, ent, party, 'doc:x:0:approve', 'amount', 'party', null, null, 'x', 'kept'), '23514'),
      ('a key that isn''t an approval''s', format(o, org, doc, ent, party, 'doc:x:0:void', 'accountId', 'party', null, null, 'x', 'kept'), '23514'),
      ('changing an outcome', 'update suggestion_outcome set outcome = ''kept'', approved = suggested', '42501'),
      ('removing an outcome', 'delete from suggestion_outcome', '42501'),
      ('changing a default in place', format('update dimension_default set value_id = %L', ops), '42501')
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
  -- A set is replaced by removing its rows and adding the new ones.
  delete from dimension_default where principal_id = ann;
  if found is not true then raise exception 'FAILED: a person''s defaults could not be replaced'; end if;
end;
$$;

-- Another organization sees and changes nothing.
select set_config('app.org_id', '00000000-0000-0000-0000-0000000058a2', false);
do $$
begin
  if (select count(*) from dimension_default) <> 0 or (select count(*) from suggestion_outcome) <> 0 then
    raise exception 'FAILED: another organization sees defaults or outcomes';
  end if;
  delete from dimension_default;
  if found then raise exception 'FAILED: another organization removed a default'; end if;
end;
$$;
reset role;

-- As the owner, outcomes are still never changed, removed or truncated.
do $$
declare
  attempt record;
  got text;
begin
  for attempt in
    select * from (values
      ('changing an outcome', 'update suggestion_outcome set recorded_at = now()'),
      ('removing an outcome', 'delete from suggestion_outcome'),
      ('truncating outcomes', 'truncate suggestion_outcome')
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

\echo 'field sources: guards hold'
