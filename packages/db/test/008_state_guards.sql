-- Proposal and document state can't move backwards (#23 L3; CTL-4, AI-4,
-- invariant 12). Each block raises an exception, failing the run, if a
-- guarantee does not hold. Uses its own organization.

\set org   '''00000000-0000-0000-0000-000000000081'''
\set who   '''00000000-0000-0000-0000-0000000008a1'''
\set who2  '''00000000-0000-0000-0000-0000000008a2'''
\set cal   '''00000000-0000-0000-0000-0000000008c1'''
\set per   '''00000000-0000-0000-0000-0000000008f1'''
\set ent   '''00000000-0000-0000-0000-0000000008e1'''
\set lay   '''00000000-0000-0000-0000-0000000008b1'''
\set cash  '''00000000-0000-0000-0000-000000000811'''
\set sales '''00000000-0000-0000-0000-000000000812'''
\set post  '''00000000-0000-0000-0000-0000000008d1'''

insert into organization (id, name, reporting_currency) values (:org, 'State Org', 'USD');
insert into principal (id, org_id, kind, name) values (:who, :org, 'person', 'Proposer'), (:who2, :org, 'person', 'Approver');
insert into fiscal_calendar (id, org_id, name, kind) values (:cal, :org, 'Calendar', 'monthly');
insert into fiscal_period (id, org_id, calendar_id, fiscal_year, period_number, kind, start_date, end_date)
  values (:per, :org, :cal, 2026, 12, 'normal', '2026-12-01', '2026-12-31');
insert into entity (id, org_id, code, name, functional_currency, fiscal_calendar_id) values (:ent, :org, 'US', 'US Co', 'USD', :cal);
insert into book_layer (id, org_id, code, kind) values (:lay, :org, 'BASE', 'base');
insert into account (id, org_id, code, name, account_type) values
  (:cash, :org, '1000', 'Cash', 'asset'), (:sales, :org, '4000', 'Sales', 'revenue');
insert into dimension_set (id, org_id) values (encode(sha256(''::bytea), 'hex'), :org) on conflict do nothing;
insert into posting (id, org_id, key_scope, request_key, request_hash, principal_id, result)
  values (:post, :org, 'natural', 'state-1', repeat('d', 64), :who, '{}');

-- Helper: run a statement that must be refused with an error starting `code`.
create function pg_temp.must_refuse(what text, code text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlerrm like code || '%' then return; end if;
    raise exception 'FAILED %: wrong error: %', what, sqlerrm;
  end;
  raise exception 'FAILED %: accepted', what;
end;
$$;

-- ---------------------------------------------------------------------------
-- Proposals
-- ---------------------------------------------------------------------------
create function pg_temp.proposal(n text, key text) returns void language sql as $$
  insert into proposal (id, org_id, key_scope, request_key, request_hash, request, snapshot_hash, proposed_by, status)
  values (('00000000-0000-0000-0000-00000000820' || n)::uuid, '00000000-0000-0000-0000-000000000081', 'natural', key,
          repeat('a', 64), '{}', repeat('b', 64), '00000000-0000-0000-0000-0000000008a1', 'waiting');
$$;
select pg_temp.proposal('1', 'p-posted');
select pg_temp.proposal('2', 'p-returned');
select pg_temp.proposal('3', 'p-rejected');
select pg_temp.proposal('4', 'p-waiting');

-- S1. The forward moves work: an approval is added, then each final status.
update proposal set approved_by = array[:who2]::uuid[] where id = '00000000-0000-0000-0000-000000008201';
update proposal set status = 'posted', approved_by = approved_by || array[:who]::uuid[] where id = '00000000-0000-0000-0000-000000008201';
update proposal set status = 'returned' where id = '00000000-0000-0000-0000-000000008202';
update proposal set status = 'rejected' where id = '00000000-0000-0000-0000-000000008203';
update proposal set approved_by = array[:who2]::uuid[] where id = '00000000-0000-0000-0000-000000008204';

-- S2. A final proposal doesn't move, and its approvals stay (the review's
-- scenario first).
select pg_temp.must_refuse('S2 (posted back to waiting, approvals cleared)', 'PROPOSAL_FINAL',
  $q$update proposal set status = 'waiting', approved_by = '{}' where id = '00000000-0000-0000-0000-000000008201'$q$);
select pg_temp.must_refuse('S2 (posted to rejected)', 'PROPOSAL_FINAL',
  $q$update proposal set status = 'rejected' where id = '00000000-0000-0000-0000-000000008201'$q$);
select pg_temp.must_refuse('S2 (posted: approvals cleared)', 'PROPOSAL_FINAL',
  $q$update proposal set approved_by = '{}' where id = '00000000-0000-0000-0000-000000008201'$q$);
select pg_temp.must_refuse('S2 (posted: approval added later)', 'PROPOSAL_FINAL',
  $q$update proposal set approved_by = approved_by || '00000000-0000-0000-0000-0000000008a2'::uuid where id = '00000000-0000-0000-0000-000000008201'$q$);
select pg_temp.must_refuse('S2 (returned back to waiting)', 'PROPOSAL_FINAL',
  $q$update proposal set status = 'waiting' where id = '00000000-0000-0000-0000-000000008202'$q$);
select pg_temp.must_refuse('S2 (returned to posted)', 'PROPOSAL_FINAL',
  $q$update proposal set status = 'posted' where id = '00000000-0000-0000-0000-000000008202'$q$);
select pg_temp.must_refuse('S2 (rejected back to waiting)', 'PROPOSAL_FINAL',
  $q$update proposal set status = 'waiting' where id = '00000000-0000-0000-0000-000000008203'$q$);

-- S3. While waiting, approvals only grow.
select pg_temp.must_refuse('S3 (approval removed)', 'PROPOSAL_APPROVALS',
  $q$update proposal set approved_by = '{}' where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (approval swapped)', 'PROPOSAL_APPROVALS',
  $q$update proposal set approved_by = array['00000000-0000-0000-0000-0000000008a1']::uuid[] where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (approval removed while posting)', 'PROPOSAL_APPROVALS',
  $q$update proposal set status = 'posted', approved_by = '{}' where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (key changed)', 'APPEND_ONLY',
  $q$update proposal set key_scope = 'someone-else' where id = '00000000-0000-0000-0000-000000008204'$q$);

-- S4. A returned or rejected proposal frees its key: the same request is
-- proposed again as a new row. A waiting or posted one still holds its key.
select pg_temp.proposal('5', 'p-returned');
select pg_temp.proposal('6', 'p-rejected');
do $$
begin
  begin
    perform pg_temp.proposal('7', 'p-posted');
    raise exception 'FAILED S4: a posted proposal''s key was proposed again';
  exception when unique_violation then null;
  end;
  begin
    perform pg_temp.proposal('8', 'p-waiting');
    raise exception 'FAILED S4: a waiting proposal''s key was proposed again';
  exception when unique_violation then null;
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Documents
-- ---------------------------------------------------------------------------
\set doc '''00000000-0000-0000-0000-000000000841'''
insert into document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at)
  values (:doc, :org, 'invoice', 'sales', :ent, 'draft', 1, :who, now()),
         ('00000000-0000-0000-0000-000000000842', :org, 'invoice', 'sales', :ent, 'draft', 1, :who, now()),
         ('00000000-0000-0000-0000-000000000843', :org, 'invoice', 'sales', :ent, 'draft', 1, :who, now());

-- Helper: a balanced journal, the next in the entity's chain, for a posting commit.
create function pg_temp.state_journal(j uuid) returns void language plpgsql as $$
begin
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, posted_by, functional_currency, reporting_currency, prev_hash, hash)
    select j, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008d1', '00000000-0000-0000-0000-0000000008e1',
           '00000000-0000-0000-0000-0000000008b1',
           coalesce((select max(sequence_no) from journal where entity_id = '00000000-0000-0000-0000-0000000008e1'), 0) + 1,
           '2026-12-03', '00000000-0000-0000-0000-0000000008f1', now(), 'standard', 'gl', 'manual_journal',
           '00000000-0000-0000-0000-0000000008a1', 'USD', 'USD',
           coalesce((select hash from journal where entity_id = '00000000-0000-0000-0000-0000000008e1' order by sequence_no desc limit 1), repeat('0', 64)),
           md5(j::text) || md5(j::text);
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
    select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008e1',
           '00000000-0000-0000-0000-0000000008b1', '00000000-0000-0000-0000-0000000008f1', '2026-12-03', a,
           encode(sha256(''::bytea), 'hex'), 'USD', 2, amt, 2, amt, 2, amt, 'OUT_OF_SCOPE'
      from (values (1, '00000000-0000-0000-0000-000000000811'::uuid, 100::bigint),
                   (2, '00000000-0000-0000-0000-000000000812'::uuid, -100::bigint)) v(n, a, amt);
end;
$$;

-- S5. Every move the services make is accepted, in the order a document
-- lives: save, submit, withdraw, submit, approve, words, correct, unapprove,
-- re-approve, void.
update document set current_version = 2 where id = :doc;                                  -- save a draft
update document set status = 'submitted' where id = :doc;                                 -- submit
update document set status = 'draft' where id = :doc;                                     -- withdraw
update document set status = 'submitted' where id = :doc;
begin;                                                                                    -- approve
select pg_temp.state_journal('00000000-0000-0000-0000-000000000851');
update document set status = 'approved', number = 'INV-000001', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000851']::uuid[] where id = :doc;
commit;
update document set current_version = 3 where id = :doc;                                  -- words-only correction
update document set flags = '{"sent": true, "disputed": false, "onHold": false}' where id = :doc;
begin;                                                                                    -- correction: replacement journal
select pg_temp.state_journal('00000000-0000-0000-0000-000000000852');
update document set current_version = 4, event_count = 2,
                    journal_ids = array['00000000-0000-0000-0000-000000000852']::uuid[] where id = :doc;
commit;
begin;                                                                                    -- unapprove: back to draft
select pg_temp.state_journal('00000000-0000-0000-0000-000000000853');
update document set status = 'draft', event_count = 3,
                    journal_ids = array['00000000-0000-0000-0000-000000000853']::uuid[] where id = :doc;
commit;
begin;                                                                                    -- approve again, straight from draft
select pg_temp.state_journal('00000000-0000-0000-0000-000000000854');
update document set status = 'approved', event_count = 4,
                    journal_ids = array['00000000-0000-0000-0000-000000000854']::uuid[] where id = :doc;
commit;
-- (the second document stays approved for the refusals below)
begin;
select pg_temp.state_journal('00000000-0000-0000-0000-000000000855');
update document set status = 'approved', number = 'INV-000002', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000855']::uuid[]
 where id = '00000000-0000-0000-0000-000000000842';
commit;
begin;                                                                                    -- void
select pg_temp.state_journal('00000000-0000-0000-0000-000000000856');
update document set status = 'voided', event_count = 5,
                    journal_ids = array['00000000-0000-0000-0000-000000000856']::uuid[] where id = :doc;
commit;
update document set status = 'deleted' where id = '00000000-0000-0000-0000-000000000843'; -- delete a draft

-- S6. Everything else is refused. 841 is voided, 842 approved, 843 deleted.
select pg_temp.must_refuse('S6 (voided back to approved)', 'DOCUMENT_STATE',
  $q$update document set status = 'approved' where id = '00000000-0000-0000-0000-000000000841'$q$);
select pg_temp.must_refuse('S6 (voided back to draft, as a posting)', 'DOCUMENT_STATE',
  $q$update document set status = 'draft', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000841'$q$);
select pg_temp.must_refuse('S6 (deleted back to draft)', 'DOCUMENT_STATE',
  $q$update document set status = 'draft' where id = '00000000-0000-0000-0000-000000000843'$q$);
select pg_temp.must_refuse('S6 (approved to draft without a posting)', 'DOCUMENT_STATE',
  $q$update document set status = 'draft' where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (approved to voided without a posting)', 'DOCUMENT_STATE',
  $q$update document set status = 'voided' where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (approved to submitted)', 'DOCUMENT_STATE',
  $q$update document set status = 'submitted', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (approved to deleted)', 'DOCUMENT_STATE',
  $q$update document set status = 'deleted' where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (journal_ids overwritten without a posting)', 'DOCUMENT_STATE',
  $q$update document set journal_ids = '{}' where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (journal_ids gains a journal posted earlier)', 'DOCUMENT_STATE',
  $q$update document set event_count = event_count + 1, journal_ids = journal_ids || '00000000-0000-0000-0000-000000000851'::uuid where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (journal_ids gains a journal that doesn''t exist)', 'DOCUMENT_STATE',
  $q$update document set event_count = event_count + 1, journal_ids = journal_ids || gen_random_uuid() where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (event_count reset)', 'DOCUMENT_STATE',
  $q$update document set event_count = 0 where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (event_count jumps)', 'DOCUMENT_STATE',
  $q$update document set event_count = event_count + 2 where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (version goes back)', 'DOCUMENT_STATE',
  $q$update document set current_version = current_version - 1 where id = '00000000-0000-0000-0000-000000000841'$q$);
select pg_temp.must_refuse('S6 (version jumps)', 'DOCUMENT_STATE',
  $q$update document set current_version = current_version + 2 where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (entity changed)', 'DOCUMENT_STATE',
  $q$update document set direction = 'purchase' where id = '00000000-0000-0000-0000-000000000842'$q$);

-- S7. pgcrypto is gone and the core functions the schema uses still work.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pgcrypto') then
    raise exception 'FAILED S7: pgcrypto is still installed';
  end if;
  perform gen_random_uuid(), encode(sha256(''::bytea), 'hex');
end;
$$;

\echo 'state guards: all 7 checks passed'
