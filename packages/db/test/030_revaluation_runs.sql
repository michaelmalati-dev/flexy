-- Revaluation runs (0030; LED-9). A run and the positions it read are written
-- once and never change; a job's run numbers for an entity and period are
-- unique; and the application role sees only its own organization's runs.
-- Uses the organization, entity, period, principal and posting 002 created.

\set org   '''00000000-0000-0000-0000-000000000002'''
\set org2  '''00000000-0000-0000-0000-000000000003'''
\set who   '''00000000-0000-0000-0000-0000000002a1'''
\set per   '''00000000-0000-0000-0000-0000000002f1'''
\set ent   '''00000000-0000-0000-0000-0000000002e1'''
\set cash  '''00000000-0000-0000-0000-000000000301'''
\set post  '''00000000-0000-0000-0000-0000000002d1'''
\set run   '''00000000-0000-0000-0000-000000003001'''

insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
  values (:run, :org, 'revaluation.open_items', :ent, :per, 1, :post, :who, 0, 0, '{}', now());
insert into revaluation_position (run_id, position_no, org_id, account_id, dimensions, currency, tx_amount, functional_amount, part)
  values (:run, 1, :org, :cash, '{}', 'EUR', 100, 84, 0);

-- V1. A run and its positions are never updated or deleted.
do $$
declare
  stmt text;
begin
  foreach stmt in array array[
    'update revaluation_run set parts = 1',
    'delete from revaluation_run',
    'update revaluation_position set functional_amount = 0',
    'delete from revaluation_position'] loop
    begin
      execute stmt;
      raise exception 'FAILED V1: % changed a revaluation run', stmt;
    exception when others then
      if sqlerrm not like 'APPEND_ONLY:%' then raise exception 'FAILED V1 (%): %', stmt, sqlerrm; end if;
    end;
  end loop;
end;
$$;

-- V2. Neither table can be truncated.
set client_min_messages = warning;
do $$
declare
  t text;
begin
  foreach t in array array['revaluation_run', 'revaluation_position'] loop
    begin
      execute format('truncate %I cascade', t);
      raise exception 'FAILED V2: % was truncated', t;
    exception when others then
      if sqlerrm <> format('APPEND_ONLY: TRUNCATE on %s is not allowed; post a reversal instead', t) then
        raise exception 'FAILED V2 (%): %', t, sqlerrm;
      end if;
    end;
  end loop;
end;
$$;

-- V3. One run per number for a job, entity and period, and one run per starting posting.
do $$
begin
  insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
    values ('00000000-0000-0000-0000-0000000030d2', '00000000-0000-0000-0000-000000000002', 'natural', 'reval-030', repeat('c', 64),
            '00000000-0000-0000-0000-0000000002a1', '{}');
  begin
    insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
      values ('00000000-0000-0000-0000-000000003002', '00000000-0000-0000-0000-000000000002', 'revaluation.open_items',
              '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 1,
              '00000000-0000-0000-0000-0000000030d2', '00000000-0000-0000-0000-0000000002a1', 0, 0, '{}', now());
    raise exception 'FAILED V3: a second run 1 was stored';
  exception when unique_violation then
    if sqlerrm not like '%revaluation_run_org_id_job_entity_id_period_id_run_number_key%' then raise exception 'FAILED V3: %', sqlerrm; end if;
  end;
  begin
    insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
      values ('00000000-0000-0000-0000-000000003003', '00000000-0000-0000-0000-000000000002', 'revaluation.open_items',
              '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 2,
              '00000000-0000-0000-0000-0000000002d1', '00000000-0000-0000-0000-0000000002a1', 0, 0, '{}', now());
    raise exception 'FAILED V3: two runs were started by one posting';
  exception when unique_violation then
    if sqlerrm not like '%revaluation_run_posting_id_key%' then raise exception 'FAILED V3: %', sqlerrm; end if;
  end;
  -- Another job keeps its own numbers.
  insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
    values ('00000000-0000-0000-0000-000000003004', '00000000-0000-0000-0000-000000000002', 'revaluation.balances',
            '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 1,
            '00000000-0000-0000-0000-0000000030d2', '00000000-0000-0000-0000-0000000002a1', 0, 0, '{}', now());
  begin
    insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
      values ('00000000-0000-0000-0000-000000003005', '00000000-0000-0000-0000-000000000002', 'revaluation.other',
              '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 9,
              '00000000-0000-0000-0000-0000000002d1', '00000000-0000-0000-0000-0000000002a1', 0, 0, '{}', now());
    raise exception 'FAILED V3: a run of an unknown job was stored';
  exception when check_violation then null;
  end;
end;
$$;

-- V4. A run can't name another organization's entity, period, posting or principal, and a position
-- can't name another organization's run, item, account or party: the keys carry the organization.
do $$
begin
  insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
    values ('00000000-0000-0000-0000-0000000030d3', '00000000-0000-0000-0000-000000000002', 'natural', 'reval-030-b', repeat('d', 64),
            '00000000-0000-0000-0000-0000000002a1', '{}');
  begin
    insert into revaluation_run (id, org_id, job, entity_id, period_id, run_number, posting_id, principal_id, read_through, parts, rates, started_at)
      values ('00000000-0000-0000-0000-000000003006', '00000000-0000-0000-0000-000000000003', 'revaluation.open_items',
              '00000000-0000-0000-0000-0000000002e1', '00000000-0000-0000-0000-0000000002f1', 1,
              '00000000-0000-0000-0000-0000000030d3', '00000000-0000-0000-0000-0000000002a1', 0, 0, '{}', now());
    raise exception 'FAILED V4: a run named another organization''s entity';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into revaluation_position (run_id, position_no, org_id, account_id, dimensions, currency, tx_amount, functional_amount, part)
      values ('00000000-0000-0000-0000-000000003001', 9, '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000301', '{}', 'EUR', 1, 1, 0);
    raise exception 'FAILED V4: a position named another organization''s run';
  exception when foreign_key_violation then null;
  end;
  -- An entity's unrealized currency account is one of its own organization's accounts.
  begin
    insert into account (id, org_id, code, name, account_type)
      values ('00000000-0000-0000-0000-000000003010', '00000000-0000-0000-0000-000000000003', '7910', 'Unrealized', 'expense');
    update entity set unrealized_fx_account_id = '00000000-0000-0000-0000-000000003010' where id = '00000000-0000-0000-0000-0000000002e1';
    raise exception 'FAILED V4: an entity named another organization''s unrealized currency account';
  exception when foreign_key_violation then null;
  end;
end;
$$;

-- V5. The application role sees and writes only its own organization's runs.
begin;
set local role flexy_app;
do $$
begin
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000003', true);
  if (select count(*) from revaluation_run) <> 0 or (select count(*) from revaluation_position) <> 0 then
    raise exception 'FAILED V5: another organization''s runs are visible';
  end if;
  begin
    insert into revaluation_position (run_id, position_no, org_id, account_id, dimensions, currency, tx_amount, functional_amount, part)
      values ('00000000-0000-0000-0000-000000003001', 2, '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000301', '{}', 'EUR', 1, 1, 0);
    raise exception 'FAILED V5: a position was written for another organization';
  exception when insufficient_privilege then null;
  end;
end;
$$;
rollback;

\echo 'revaluation runs: append-only, numbered once, organization-scoped'
