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

-- Helper: run a statement that must be refused with an error matching
-- `pattern` (a LIKE pattern, matched from the start of the message).
create function pg_temp.must_refuse(what text, pattern text, stmt text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlerrm like pattern || '%' then return; end if;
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
-- The engine's own write (pg-store.ts saveProposal): an insert that turns
-- into an update when the proposal is already there.
create function pg_temp.save_proposal(n text, key text, status text, approved uuid[]) returns void language sql as $$
  insert into proposal (id, org_id, key_scope, request_key, request_hash, request, snapshot_hash, proposed_by, status, approved_by)
  values (('00000000-0000-0000-0000-00000000820' || n)::uuid, '00000000-0000-0000-0000-000000000081', 'natural', key,
          repeat('a', 64), '{}', repeat('b', 64), '00000000-0000-0000-0000-0000000008a1', status, approved)
  on conflict (id) do update set status = excluded.status, approved_by = excluded.approved_by, updated_at = now()
     where proposal.org_id = excluded.org_id;
$$;
select pg_temp.proposal('1', 'p-posted');
select pg_temp.proposal('2', 'p-returned');
select pg_temp.proposal('3', 'p-rejected');
select pg_temp.proposal('4', 'p-waiting');
select pg_temp.proposal('9', 'p-released');
select pg_temp.proposal('a', 'p-given-back');
-- Helper: the posting a release commits under its proposal's key.
create function pg_temp.key_posting(key text) returns void language sql as $$
  insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result)
  values ('00000000-0000-0000-0000-000000000081', 'natural', key, repeat('a', 64), '00000000-0000-0000-0000-0000000008a1', '{}');
$$;
select pg_temp.key_posting('p-posted');
select pg_temp.key_posting('p-released');

-- S1. The forward moves work: an approval is added, then each final status.
-- The engine releases and returns through its upsert, which the insert
-- guard must let through: the row is already there, so it is an update.
-- A release goes with the posting under the proposal's key.
update proposal set approved_by = array[:who2]::uuid[] where id = '00000000-0000-0000-0000-000000008201';
update proposal set status = 'posted', approved_by = approved_by || array[:who]::uuid[] where id = '00000000-0000-0000-0000-000000008201';
update proposal set status = 'returned' where id = '00000000-0000-0000-0000-000000008202';
update proposal set status = 'rejected' where id = '00000000-0000-0000-0000-000000008203';
update proposal set approved_by = array[:who2]::uuid[] where id = '00000000-0000-0000-0000-000000008204';
select pg_temp.save_proposal('9', 'p-released', 'posted', array[:who2]::uuid[]);
select pg_temp.save_proposal('a', 'p-given-back', 'returned', '{}');
do $$
begin
  if (select status from proposal where id = '00000000-0000-0000-0000-000000008209') <> 'posted'
     or (select status from proposal where id = '00000000-0000-0000-0000-00000000820a') <> 'returned' then
    raise exception 'FAILED S1: the engine''s upsert did not release or return the proposal';
  end if;
end;
$$;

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
select pg_temp.must_refuse('S2 (posted back to waiting through the upsert)', 'PROPOSAL_FINAL',
  $q$select pg_temp.save_proposal('9', 'p-released', 'waiting', '{}')$q$);

-- S3. While waiting, approvals only grow, and each names someone.
select pg_temp.must_refuse('S3 (approval removed)', 'PROPOSAL_APPROVALS',
  $q$update proposal set approved_by = '{}' where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (approval swapped)', 'PROPOSAL_APPROVALS',
  $q$update proposal set approved_by = array['00000000-0000-0000-0000-0000000008a1']::uuid[] where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (approval removed while posting)', 'PROPOSAL_APPROVALS',
  $q$update proposal set status = 'posted', approved_by = '{}' where id = '00000000-0000-0000-0000-000000008204'$q$);
select pg_temp.must_refuse('S3 (an approval that names no one)', 'PROPOSAL_APPROVALS',
  $q$update proposal set approved_by = approved_by || null::uuid where id = '00000000-0000-0000-0000-000000008204'$q$);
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
  select d, :org, 'invoice', 'sales', :ent, 'draft', 1, :who, now()
    from unnest(array[:doc, '00000000-0000-0000-0000-000000000842', '00000000-0000-0000-0000-000000000843',
                      '00000000-0000-0000-0000-000000000844', '00000000-0000-0000-0000-000000000845',
                      '00000000-0000-0000-0000-000000000846', '00000000-0000-0000-0000-000000000847',
                      '00000000-0000-0000-0000-000000000848', '00000000-0000-0000-0000-000000000849']::uuid[]) d;

-- Helper: a balanced journal for document `doc`, the next in the entity's
-- chain: cash `amt`, sales -`amt`. Given `reverses`, it is that journal's
-- reversal, line for line with the amounts negated; `debit` puts its first
-- line on another account, and `qty` puts a quantity of barrels on its first
-- line, as given (a reversal passes the negated quantity itself).
create function pg_temp.state_journal(j uuid, doc uuid, reverses uuid default null, amt bigint default 100,
                                      debit uuid default '00000000-0000-0000-0000-000000000811', qty bigint default null)
returns void language plpgsql as $$
begin
  insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                       journal_type, module, source_type, source_id, posted_by, functional_currency, reporting_currency, prev_hash, hash,
                       reverses_journal_id)
    select j, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008d1', '00000000-0000-0000-0000-0000000008e1',
           '00000000-0000-0000-0000-0000000008b1',
           coalesce((select max(sequence_no) from journal where entity_id = '00000000-0000-0000-0000-0000000008e1'), 0) + 1,
           '2026-12-03', '00000000-0000-0000-0000-0000000008f1', now(), case when reverses is null then 'standard' else 'reversal' end,
           'receivables', 'document.invoice.sales', doc::text, '00000000-0000-0000-0000-0000000008a1', 'USD', 'USD',
           coalesce((select hash from journal where entity_id = '00000000-0000-0000-0000-0000000008e1' order by sequence_no desc limit 1), repeat('0', 64)),
           md5(j::text) || md5(j::text), reverses;
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code, quantity, quantity_scale, unit)
    select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008e1',
           '00000000-0000-0000-0000-0000000008b1', '00000000-0000-0000-0000-0000000008f1', '2026-12-03', a,
           encode(sha256(''::bytea), 'hex'), 'USD', 2, x, 2, x, 2, x, 'OUT_OF_SCOPE',
           q, case when q is null then null else 0 end, case when q is null then null else 'bbl' end
      from (values (1, debit, amt, qty), (2, '00000000-0000-0000-0000-000000000812'::uuid, -amt, null::bigint)) v(n, a, signed, q),
           lateral (select case when reverses is null then signed else -signed end as x) neg;
end;
$$;

-- Helper: the posting a document event commits under its natural key,
-- doc:<document>:<events so far>:<event> (service.ts, corrections.ts).
create function pg_temp.event_posting(doc uuid, event text) returns void language sql as $$
  insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result)
  select '00000000-0000-0000-0000-000000000081', 'natural', format('doc:%s:%s:%s', d.id, d.event_count, event), repeat('e', 64),
         '00000000-0000-0000-0000-0000000008a1', '{}'
    from document d where d.id = doc;
$$;
-- Helper: the event's posting, then the statement: so a refusal comes from
-- the rule under test, not from the missing posting (S10).
create function pg_temp.with_posting(doc uuid, event text, stmt text) returns void language plpgsql as $$
begin
  perform pg_temp.event_posting(doc, event);
  execute stmt;
end;
$$;

-- S5. Every move the services make is accepted, in the order a document
-- lives: save, submit, withdraw, submit, approve, a words-only correction,
-- a flags change, a correction, unapprove, approve again, void. Each event
-- commits its posting under its natural key, and a move off the journals a
-- document stands on reverses each of them in full, in the same commit.
update document set current_version = 2 where id = :doc;                                  -- save a draft
update document set status = 'submitted' where id = :doc;                                 -- submit
update document set status = 'draft' where id = :doc;                                     -- withdraw
update document set status = 'submitted' where id = :doc;
begin;                                                                                    -- approve
select pg_temp.event_posting(:doc, 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000851', :doc);
update document set status = 'approved', number = 'INV-000001', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000851']::uuid[] where id = :doc;
commit;
-- A words-only correction is a keyed commit that posts nothing (#67): a new
-- version and an event, on the same journals.
begin;
select pg_temp.event_posting(:doc, 'correct');
update document set current_version = 3, event_count = 2 where id = :doc;
commit;
update document set flags = '{"sent": true, "disputed": false, "onHold": false}' where id = :doc;
begin;                                                                                    -- correction: reversal and replacement
select pg_temp.event_posting(:doc, 'correct');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000852', :doc, '00000000-0000-0000-0000-000000000851');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000853', :doc);
update document set current_version = 4, event_count = 3,
                    journal_ids = array['00000000-0000-0000-0000-000000000853']::uuid[] where id = :doc;
commit;
begin;                                                                                    -- unapprove: back to draft
select pg_temp.event_posting(:doc, 'unapprove');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000854', :doc, '00000000-0000-0000-0000-000000000853');
update document set status = 'draft', event_count = 4,
                    journal_ids = array['00000000-0000-0000-0000-000000000854']::uuid[] where id = :doc;
commit;
begin;                                                                                    -- approve again, straight from draft
select pg_temp.event_posting(:doc, 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000856', :doc);
update document set status = 'approved', event_count = 5,
                    journal_ids = array['00000000-0000-0000-0000-000000000856']::uuid[] where id = :doc;
commit;
begin;                                                                                    -- void
select pg_temp.event_posting(:doc, 'void');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000857', :doc, '00000000-0000-0000-0000-000000000856');
update document set status = 'voided', event_count = 6,
                    journal_ids = array['00000000-0000-0000-0000-000000000857']::uuid[] where id = :doc;
commit;
-- 842 stays approved for the refusals below.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000842', 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000855', '00000000-0000-0000-0000-000000000842');
update document set status = 'approved', number = 'INV-000002', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000855']::uuid[]
 where id = '00000000-0000-0000-0000-000000000842';
commit;
update document set status = 'deleted' where id = '00000000-0000-0000-0000-000000000843'; -- delete a draft
-- 844 is approved, and its journal is then reversed by a separate posting
-- that leaves the document alone.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000844', 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000858', '00000000-0000-0000-0000-000000000844');
update document set status = 'approved', number = 'INV-000003', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000858']::uuid[]
 where id = '00000000-0000-0000-0000-000000000844';
commit;
select pg_temp.state_journal('00000000-0000-0000-0000-000000000859', '00000000-0000-0000-0000-000000000844', '00000000-0000-0000-0000-000000000858');
-- 845 and 847 stay drafts.
update document set current_version = 2 where id = '00000000-0000-0000-0000-000000000845';
-- 846 is approved, then unapproved: a draft that stands on its reversal.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000846', 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-00000000085d', '00000000-0000-0000-0000-000000000846');
update document set status = 'approved', number = 'INV-000004', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-00000000085d']::uuid[]
 where id = '00000000-0000-0000-0000-000000000846';
commit;
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000846', 'unapprove');
select pg_temp.state_journal('00000000-0000-0000-0000-00000000085e', '00000000-0000-0000-0000-000000000846', '00000000-0000-0000-0000-00000000085d');
update document set status = 'draft', event_count = 2,
                    journal_ids = array['00000000-0000-0000-0000-00000000085e']::uuid[]
 where id = '00000000-0000-0000-0000-000000000846';
commit;

-- 848 stays approved, for 010.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000848', 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-00000000085f', '00000000-0000-0000-0000-000000000848');
update document set status = 'approved', number = 'INV-000006', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-00000000085f']::uuid[]
 where id = '00000000-0000-0000-0000-000000000848';
commit;

-- 849 is approved on a journal with a quantity of 5 barrels on its first line.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000849', 'approve');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000863', '00000000-0000-0000-0000-000000000849', null, 100,
                             '00000000-0000-0000-0000-000000000811', 5);
update document set status = 'approved', number = 'INV-000007', event_count = 1,
                    journal_ids = array['00000000-0000-0000-0000-000000000863']::uuid[]
 where id = '00000000-0000-0000-0000-000000000849';
commit;

-- S6. Everything else is refused. 841 is voided, 842, 848 and 849 approved,
-- 843 deleted, 844 approved on a journal reversed earlier, 845 and 847
-- drafts, 846 a draft on its reversal. A posting move gets its event's
-- posting row, so each case is refused by the rule it names, not by S10's.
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
select pg_temp.must_refuse('S6 (approved: a new version without a posting)', 'DOCUMENT_STATE',
  $q$update document set current_version = current_version + 1 where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (journal_ids overwritten without a posting)', 'DOCUMENT_STATE',
  $q$update document set journal_ids = '{}' where id = '00000000-0000-0000-0000-000000000842'$q$);
select pg_temp.must_refuse('S6 (a number set on a draft without a posting)', 'DOCUMENT_STATE',
  $q$update document set number = 'INV-999999' where id = '00000000-0000-0000-0000-000000000845'$q$);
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

-- A document stands only on journals this transaction posted for it (845,
-- 846 and 847 are drafts, so these are approvals). Round 2's probe first: an
-- unapproved draft set back to approved on its reversal, which the next void
-- would reverse, posting the invoice again.
select pg_temp.must_refuse('S6 (round 2''s probe: approved again on its reversal)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000846', 'approve',
       $s$update document set status = 'approved', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000846'$s$)$q$);
select pg_temp.must_refuse('S6 (approved on a journal posted earlier)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000845', 'approve',
       $s$update document set status = 'approved', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000851']::uuid[]
           where id = '00000000-0000-0000-0000-000000000845'$s$)$q$);
select pg_temp.must_refuse('S6 (approved on a journal that doesn''t exist)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000845', 'approve',
       $s$update document set status = 'approved', event_count = event_count + 1, journal_ids = array[gen_random_uuid()]
           where id = '00000000-0000-0000-0000-000000000845'$s$)$q$);
select pg_temp.must_refuse('S6 (approved on a NULL journal)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000845', 'approve',
       $s$update document set status = 'approved', event_count = event_count + 1, journal_ids = array[null]::uuid[]
           where id = '00000000-0000-0000-0000-000000000845'$s$)$q$);
-- Two drafts approved in one transaction on one journal: the second isn't its document's.
create function pg_temp.share_journal() returns void language plpgsql as $$
begin
  perform pg_temp.event_posting('00000000-0000-0000-0000-000000000845', 'approve');
  perform pg_temp.event_posting('00000000-0000-0000-0000-000000000847', 'approve');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000860', '00000000-0000-0000-0000-000000000845');
  update document set status = 'approved', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000860']::uuid[]
   where id in ('00000000-0000-0000-0000-000000000845', '00000000-0000-0000-0000-000000000847');
end;
$$;
select pg_temp.must_refuse('S6 (two drafts approved on one journal)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.share_journal()$q$);

-- An approved document that leaves its journals (unapprove, void, or a
-- correction onto a replacement) reverses each of them in full in the same
-- commit, whatever else the update says (round 1's probe first).
create function pg_temp.swap_journal(doc uuid, status text) returns void language plpgsql as $$
begin
  perform pg_temp.event_posting(doc, case status when 'approved' then 'correct' else 'unapprove' end);
  -- In this transaction: a journal, its reversal, and a replacement. None of
  -- them is the document's own journal.
  perform pg_temp.state_journal('00000000-0000-0000-0000-00000000085c', doc);
  perform pg_temp.state_journal('00000000-0000-0000-0000-00000000085b', doc, '00000000-0000-0000-0000-00000000085c');
  perform pg_temp.state_journal('00000000-0000-0000-0000-00000000085a', doc);
  update document d set status = swap_journal.status, event_count = d.event_count + 1,
                        current_version = d.current_version + case when swap_journal.status = 'approved' then 1 else 0 end,
                        journal_ids = case when swap_journal.status = 'approved' then array['00000000-0000-0000-0000-00000000085a']::uuid[]
                                           else array['00000000-0000-0000-0000-00000000085b']::uuid[] end
   where d.id = doc;
end;
$$;
-- The unapprove's posting and a reversal of `original` for `doc` in this
-- transaction, then `doc` to draft on it.
create function pg_temp.unapprove_on(doc uuid, original uuid, amt bigint, debit uuid, qty bigint default null)
returns void language plpgsql as $$
begin
  perform pg_temp.event_posting(doc, 'unapprove');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000861', doc, original, amt, debit, qty);
  update document set status = 'draft', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000861']::uuid[]
   where id = doc;
end;
$$;
select pg_temp.must_refuse('S6 (round 1''s probe: approved to draft, nothing reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000842', 'unapprove',
       $s$update document set status = 'draft', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000842'$s$)$q$);
select pg_temp.must_refuse('S6 (approved to voided, nothing reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000842', 'void',
       $s$update document set status = 'voided', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000842'$s$)$q$);
select pg_temp.must_refuse('S6 (approved: journals dropped, nothing reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000842', 'correct',
       $s$update document set event_count = event_count + 1, journal_ids = '{}' where id = '00000000-0000-0000-0000-000000000842'$s$)$q$);
select pg_temp.must_refuse('S6 (approved: journal_ids gains a NULL)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000842', 'correct',
       $s$update document set event_count = event_count + 1, journal_ids = journal_ids || null::uuid where id = '00000000-0000-0000-0000-000000000842'$s$)$q$);
select pg_temp.must_refuse('S6 (corrected onto a new journal, the old one not reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.swap_journal('00000000-0000-0000-0000-000000000842', 'approved')$q$);
select pg_temp.must_refuse('S6 (unapproved on another journal''s reversal)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.swap_journal('00000000-0000-0000-0000-000000000842', 'draft')$q$);
select pg_temp.must_refuse('S6 (unapproved on a reversal posted earlier)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.with_posting('00000000-0000-0000-0000-000000000844', 'unapprove',
       $s$update document set status = 'draft', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000844'$s$)$q$);
-- Round 2's S2: a reversal counts only if it is the original line for line,
-- every amount and quantity negated (as reversalMismatches in engine.ts).
select pg_temp.must_refuse('S6 (unapproved on a 1.00 reversal of a 100.00 journal)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.unapprove_on('00000000-0000-0000-0000-000000000842', '00000000-0000-0000-0000-000000000855', 1, '00000000-0000-0000-0000-000000000811')$q$);
select pg_temp.must_refuse('S6 (unapproved on a reversal with a line on another account)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.unapprove_on('00000000-0000-0000-0000-000000000842', '00000000-0000-0000-0000-000000000855', 100, '00000000-0000-0000-0000-000000000812')$q$);
select pg_temp.must_refuse('S6 (unapproved on a reversal that keeps the quantity''s sign)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
  $q$select pg_temp.unapprove_on('00000000-0000-0000-0000-000000000849', '00000000-0000-0000-0000-000000000863', 100, '00000000-0000-0000-0000-000000000811', 5)$q$);
-- With its quantity negated, the same unapprove goes through, and the
-- commit's own check (S11) passes it.
begin;
select pg_temp.event_posting('00000000-0000-0000-0000-000000000849', 'unapprove');
select pg_temp.state_journal('00000000-0000-0000-0000-000000000868', '00000000-0000-0000-0000-000000000849', '00000000-0000-0000-0000-000000000863',
                             100, '00000000-0000-0000-0000-000000000811', -5);
update document set status = 'draft', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000868']::uuid[]
 where id = '00000000-0000-0000-0000-000000000849';
commit;

-- A full reversal is still not something to stand on: an approved document
-- can't stand on a reversal, and leaving needs the new journals in the list.
create function pg_temp.reverse_then(doc uuid, original uuid, status text, onto uuid[]) returns void language plpgsql as $$
begin
  perform pg_temp.event_posting(doc, case status when 'approved' then 'correct' else 'unapprove' end);
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000862', doc, original);
  update document d set status = reverse_then.status, event_count = d.event_count + 1,
                        current_version = d.current_version + case when reverse_then.status = 'approved' then 1 else 0 end,
                        journal_ids = coalesce(onto, d.journal_ids)
   where d.id = doc;
end;
$$;
select pg_temp.must_refuse('S6 (corrected onto its own reversal)', 'DOCUMENT_STATE: an approved document can''t stand on reversal %',
  $q$select pg_temp.reverse_then('00000000-0000-0000-0000-000000000842', '00000000-0000-0000-0000-000000000855', 'approved',
                                 array['00000000-0000-0000-0000-000000000862']::uuid[])$q$);
select pg_temp.must_refuse('S6 (unapproved, keeping the reversed journal in its list)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
  $q$select pg_temp.reverse_then('00000000-0000-0000-0000-000000000842', '00000000-0000-0000-0000-000000000855', 'draft', null)$q$);

-- S7. pgcrypto is gone and the core functions the schema uses still work.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pgcrypto') then
    raise exception 'FAILED S7: pgcrypto is still installed';
  end if;
  perform gen_random_uuid(), encode(sha256(''::bytea), 'hex');
end;
$$;

-- S8. A row can't be born in a later state: a proposal starts out waiting
-- with no approvals, and a document as a new draft.
select pg_temp.must_refuse('S8 (a proposal born posted, with an approver)', 'PROPOSAL_STATE',
  $q$select pg_temp.save_proposal('b', 'p-born-posted', 'posted', array['00000000-0000-0000-0000-0000000008a2']::uuid[])$q$);
select pg_temp.must_refuse('S8 (a proposal born waiting with an approval)', 'PROPOSAL_STATE',
  $q$select pg_temp.save_proposal('b', 'p-born-approved', 'waiting', array['00000000-0000-0000-0000-0000000008a2']::uuid[])$q$);
select pg_temp.must_refuse('S8 (a proposal born returned)', 'PROPOSAL_STATE',
  $q$select pg_temp.save_proposal('b', 'p-born-returned', 'returned', '{}')$q$);
create function pg_temp.new_document(status text, num text, version integer, events integer, journals uuid[]) returns void language sql as $$
  insert into document (id, org_id, kind, direction, entity_id, status, number, current_version, created_by, created_at, event_count, journal_ids)
  values ('00000000-0000-0000-0000-0000000008ff', '00000000-0000-0000-0000-000000000081', 'invoice', 'sales',
          '00000000-0000-0000-0000-0000000008e1', status, num, version, '00000000-0000-0000-0000-0000000008a1', now(), events, journals);
$$;
select pg_temp.must_refuse('S8 (a document born voided, with events and another document''s journal)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('voided', null, 1, 9, array['00000000-0000-0000-0000-000000000855']::uuid[])$q$);
select pg_temp.must_refuse('S8 (a document born approved)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('approved', null, 1, 0, '{}')$q$);
select pg_temp.must_refuse('S8 (a document born submitted)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('submitted', null, 1, 0, '{}')$q$);
select pg_temp.must_refuse('S8 (a document born with a number)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('draft', 'INV-999998', 1, 0, '{}')$q$);
select pg_temp.must_refuse('S8 (a document born with events)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('draft', null, 1, 1, '{}')$q$);
select pg_temp.must_refuse('S8 (a document born with a journal)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('draft', null, 1, 0, array['00000000-0000-0000-0000-000000000855']::uuid[])$q$);
select pg_temp.must_refuse('S8 (a document born at version 2)', 'DOCUMENT_STATE: a new document',
  $q$select pg_temp.new_document('draft', null, 2, 0, '{}')$q$);
-- The column itself refuses a NULL journal ID, before any trigger.
select pg_temp.must_refuse('S8 (a NULL journal ID)', 'new row for relation "document" violates check constraint "document_journal_ids_named"',
  $q$select pg_temp.new_document('draft', null, 1, 0, array[null]::uuid[])$q$);
-- A new draft is still fine.
select pg_temp.new_document('draft', null, 1, 0, '{}');

-- S9. The same, as the application role in its own organization (the
-- reviews ran their probes this way).
grant flexy_app to current_user;
do $$
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000081', true);
  perform pg_temp.must_refuse('S9 (app role: approved to draft, nothing reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
    $q$update document set status = 'draft', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000842'$q$);
  perform pg_temp.must_refuse('S9 (app role: approved to voided, nothing reversed)', 'DOCUMENT_STATE: journal % is not fully reversed with this change',
    $q$update document set status = 'voided', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000842'$q$);
  perform pg_temp.must_refuse('S9 (app role: approved again on its reversal)', 'DOCUMENT_STATE: journal % was not posted for this document with this change',
    $q$update document set status = 'approved', event_count = event_count + 1 where id = '00000000-0000-0000-0000-000000000846'$q$);
  perform pg_temp.must_refuse('S9 (app role: a draft approved with the next number)', 'DOCUMENT_STATE: document % moved without the posting of its event',
    $q$update document set status = 'approved', event_count = event_count + 1, number = 'INV-000005' where id = '00000000-0000-0000-0000-000000000847'$q$);
  perform pg_temp.must_refuse('S9 (app role: a document born voided)', 'DOCUMENT_STATE: a new document',
    $q$insert into document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at, event_count, journal_ids)
       values ('00000000-0000-0000-0000-0000000008fe', '00000000-0000-0000-0000-000000000081', 'invoice', 'sales',
               '00000000-0000-0000-0000-0000000008e1', 'voided', 1, '00000000-0000-0000-0000-0000000008a1', now(), 9,
               array['00000000-0000-0000-0000-000000000855']::uuid[])$q$);
  perform pg_temp.must_refuse('S9 (app role: a proposal born posted, with an approver)', 'PROPOSAL_STATE: a new proposal',
    $q$select pg_temp.save_proposal('c', 'p-app-born-posted', 'posted', array['00000000-0000-0000-0000-0000000008a2']::uuid[])$q$);
  perform pg_temp.must_refuse('S9 (app role: a waiting proposal released with no posting)', 'PROPOSAL_STATE: proposal % is released only with its posting',
    $q$update proposal set status = 'posted', approved_by = approved_by || '00000000-0000-0000-0000-0000000008a1'::uuid where id = '00000000-0000-0000-0000-000000008204'$q$);
  perform pg_temp.must_refuse('S9 (app role: posted back to waiting)', 'PROPOSAL_FINAL',
    $q$update proposal set status = 'waiting', approved_by = '{}' where id = '00000000-0000-0000-0000-000000008201'$q$);
  -- Its own moves still go through: a save, a new proposal, and its release
  -- with the posting under its key.
  update document set current_version = current_version + 1 where id = '00000000-0000-0000-0000-000000000845';
  perform pg_temp.proposal('d', 'p-app');
  perform pg_temp.key_posting('p-app');
  perform pg_temp.save_proposal('d', 'p-app', 'posted', array['00000000-0000-0000-0000-0000000008a2']::uuid[]);
  reset role;
end;
$$;

-- S10. A document event or a release goes with its posting. The posting row
-- is the commit's request key: doc:<document>:<events so far>:<event> for a
-- document, the proposal's own key for a release. Without it, one UPDATE
-- could issue a made-up number (every later approval in the sequence then
-- hits the unique key) or release an agent's proposal for good.
select pg_temp.must_refuse('S10 (a draft approved with a made-up number, no posting)', 'DOCUMENT_STATE: document % moved without the posting of its event',
  $q$update document set status = 'approved', event_count = event_count + 1, number = 'INV-000005' where id = '00000000-0000-0000-0000-000000000845'$q$);
select pg_temp.must_refuse('S10 (a words-only correction with no posting)', 'DOCUMENT_STATE: document % moved without the posting of its event',
  $q$update document set event_count = event_count + 1, current_version = current_version + 1 where id = '00000000-0000-0000-0000-000000000842'$q$);
-- Postings of other events don't count: the wrong event count, or the wrong event.
create function pg_temp.other_postings_then_correct(doc uuid) returns void language plpgsql as $$
begin
  -- The next event's key, another event's key, and the right key under a caller's scope.
  insert into posting (org_id, key_scope, request_key, request_hash, principal_id, result)
  select '00000000-0000-0000-0000-000000000081', v.scope, v.k, repeat('e', 64), '00000000-0000-0000-0000-0000000008a1', '{}'
    from document d,
         lateral (values ('natural', format('doc:%s:%s:correct', d.id, d.event_count + 1)),
                         ('natural', format('doc:%s:%s:void', d.id, d.event_count)),
                         ('principal:00000000-0000-0000-0000-0000000008a1', format('doc:%s:%s:correct', d.id, d.event_count))) v(scope, k)
   where d.id = doc;
  update document set event_count = event_count + 1, current_version = current_version + 1 where id = doc;
end;
$$;
select pg_temp.must_refuse('S10 (postings of other events, or under another scope)', 'DOCUMENT_STATE: document % moved without the posting of its event',
  $q$select pg_temp.other_postings_then_correct('00000000-0000-0000-0000-000000000842')$q$);
select pg_temp.must_refuse('S10 (a waiting proposal released with no posting under its key)', 'PROPOSAL_STATE: proposal % is released only with its posting',
  $q$update proposal set status = 'posted', approved_by = approved_by || '00000000-0000-0000-0000-0000000008a1'::uuid where id = '00000000-0000-0000-0000-000000008204'$q$);

-- S11. A reversal mirrors its original at commit too, on the final lines (as
-- 0014 checks balance then). The guard compares the lines at the document's
-- update, and lines can be added to a journal until its transaction commits
-- (0013). Each case ends with SET CONSTRAINTS ALL IMMEDIATE, which runs the
-- commit's checks at once.
-- Helper: two more lines on `dst`, copies of `src`'s first two. `dst` still balances.
create function pg_temp.add_lines_from(src uuid, dst uuid) returns void language sql as $$
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
  select gen_random_uuid(), dst, l.line_no + 2, l.org_id, l.entity_id, l.book_layer_id, l.period_id, l.effective_date, l.account_id,
         l.dimension_set_id, l.tx_currency, l.tx_scale, l.tx_amount, l.functional_scale, l.functional_amount,
         l.reporting_scale, l.reporting_amount, l.tax_code
    from journal_line l where l.journal_id = src and l.line_no <= 2;
$$;
-- The review's probe: a full reversal passes the guard at the unapprove, then
-- the original's two lines are added to it. The draft would keep 100.00
-- receivable, and approving it again would leave 200.00.
create function pg_temp.reversal_then_lines() returns void language plpgsql as $$
begin
  perform pg_temp.event_posting('00000000-0000-0000-0000-000000000842', 'unapprove');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000864', '00000000-0000-0000-0000-000000000842',
                                '00000000-0000-0000-0000-000000000855');
  update document set status = 'draft', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000864']::uuid[]
   where id = '00000000-0000-0000-0000-000000000842';
  perform pg_temp.add_lines_from('00000000-0000-0000-0000-000000000855', '00000000-0000-0000-0000-000000000864');
  set constraints all immediate;
end;
$$;
select pg_temp.must_refuse('S11 (the review''s probe: lines added to the reversal after the unapprove)',
  'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses', $q$select pg_temp.reversal_then_lines()$q$);
-- The variant: approve and unapprove in one transaction, then the extra
-- lines go on the original.
create function pg_temp.original_then_lines() returns void language plpgsql as $$
begin
  perform pg_temp.event_posting('00000000-0000-0000-0000-000000000847', 'approve');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000865', '00000000-0000-0000-0000-000000000847');
  update document set status = 'approved', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000865']::uuid[]
   where id = '00000000-0000-0000-0000-000000000847';
  perform pg_temp.event_posting('00000000-0000-0000-0000-000000000847', 'unapprove');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000866', '00000000-0000-0000-0000-000000000847',
                                '00000000-0000-0000-0000-000000000865');
  update document set status = 'draft', event_count = event_count + 1, journal_ids = array['00000000-0000-0000-0000-000000000866']::uuid[]
   where id = '00000000-0000-0000-0000-000000000847';
  perform pg_temp.add_lines_from('00000000-0000-0000-0000-000000000865', '00000000-0000-0000-0000-000000000865');
  set constraints all immediate;
end;
$$;
select pg_temp.must_refuse('S11 (approved and unapproved in one transaction, then lines added to the original)',
  'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses', $q$select pg_temp.original_then_lines()$q$);
-- Whatever writes it: a journal and a 1.00 reversal of it, with no document.
create function pg_temp.plain_partial_reversal() returns void language plpgsql as $$
begin
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000867', '00000000-0000-0000-0000-000000000845');
  perform pg_temp.state_journal('00000000-0000-0000-0000-000000000869', '00000000-0000-0000-0000-000000000845',
                                '00000000-0000-0000-0000-000000000867', 1);
  set constraints all immediate;
end;
$$;
select pg_temp.must_refuse('S11 (a 1.00 reversal of a 100.00 journal, with no document)',
  'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses', $q$select pg_temp.plain_partial_reversal()$q$);

-- S12. Each part of the commit's mirror check matters when a writer forces
-- the checks early (review of #81, round 4). S11 adds every line before its
-- checks run, so the reversal's own check sees the final lines either way.
-- Here a check runs at the end of the statement that wrote the journal,
-- and lines come after it. As the application role, as the review probed.
-- Helper: as state_journal, but the journal and its two lines in ONE
-- statement, so a check forced IMMEDIATE runs once all of them are there.
create function pg_temp.statement_journal(j uuid, doc uuid, reverses uuid default null) returns void language sql as $$
  with h as (
    insert into journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                         journal_type, module, source_type, source_id, posted_by, functional_currency, reporting_currency, prev_hash, hash,
                         reverses_journal_id)
    select j, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008d1', '00000000-0000-0000-0000-0000000008e1',
           '00000000-0000-0000-0000-0000000008b1',
           coalesce((select max(sequence_no) from journal where entity_id = '00000000-0000-0000-0000-0000000008e1'), 0) + 1,
           '2026-12-03', '00000000-0000-0000-0000-0000000008f1', now(), case when reverses is null then 'standard' else 'reversal' end,
           'receivables', 'document.invoice.sales', doc::text, '00000000-0000-0000-0000-0000000008a1', 'USD', 'USD',
           coalesce((select hash from journal where entity_id = '00000000-0000-0000-0000-0000000008e1' order by sequence_no desc limit 1), repeat('0', 64)),
           md5(j::text) || md5(j::text), reverses
    returning id)
  insert into journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                            dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                            reporting_scale, reporting_amount, tax_code)
  select gen_random_uuid(), h.id, n, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008e1',
         '00000000-0000-0000-0000-0000000008b1', '00000000-0000-0000-0000-0000000008f1', '2026-12-03', a,
         encode(sha256(''::bytea), 'hex'), 'USD', 2, x, 2, x, 2, x, 'OUT_OF_SCOPE'
    from h, (values (1, '00000000-0000-0000-0000-000000000811'::uuid, 100), (2, '00000000-0000-0000-0000-000000000812'::uuid, -100)) v(n, a, signed),
         lateral (select case when reverses is null then signed else -signed end as x) neg;
$$;
-- The reversal gains lines. Only the journal's own check is forced: it runs
-- when the reversal is written and passes. Two more lines then go on the
-- reversal. Only the line-level trigger looks again.
create function pg_temp.reversal_gains_lines() returns void language plpgsql as $$
begin
  set constraints journal_reversal_mirrors immediate;
  perform pg_temp.statement_journal('00000000-0000-0000-0000-00000000086a', '00000000-0000-0000-0000-000000000842',
                                    '00000000-0000-0000-0000-000000000855');
  perform pg_temp.add_lines_from('00000000-0000-0000-0000-000000000855', '00000000-0000-0000-0000-00000000086a');
  set constraints all immediate;
end;
$$;
-- The original gains lines. Both checks are forced: each runs as its
-- statement ends, the original's and then the reversal's, and passes. Two
-- more lines then go on the original. Only the check for "any reversal of
-- it" looks at the reversal again.
create function pg_temp.original_gains_lines() returns void language plpgsql as $$
begin
  set constraints journal_reversal_mirrors, journal_line_reversal_mirrors immediate;
  perform pg_temp.statement_journal('00000000-0000-0000-0000-00000000086b', '00000000-0000-0000-0000-000000000845');
  perform pg_temp.statement_journal('00000000-0000-0000-0000-00000000086c', '00000000-0000-0000-0000-000000000845',
                                    '00000000-0000-0000-0000-00000000086b');
  perform pg_temp.add_lines_from('00000000-0000-0000-0000-00000000086b', '00000000-0000-0000-0000-00000000086b');
  set constraints all immediate;
end;
$$;
do $$
begin
  set local role flexy_app;
  perform set_config('app.org_id', '00000000-0000-0000-0000-000000000081', true);
  perform pg_temp.must_refuse('S12 (lines added to a reversal after its own check ran)',
    'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses', $q$select pg_temp.reversal_gains_lines()$q$);
  perform pg_temp.must_refuse('S12 (lines added to an original after its reversal''s check ran)',
    'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses', $q$select pg_temp.original_gains_lines()$q$);
  reset role;
end;
$$;

\echo 'state guards: all 12 checks passed'
