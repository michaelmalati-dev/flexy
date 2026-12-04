-- 0023_state_guards.sql
-- Proposal and document state can't move backwards at the database (#23 L3;
-- CTL-4, AI-4, engine invariant 12). Also drops pgcrypto (#23 L4).
--
-- The services already refuse these moves. Until now the database took any
-- UPDATE: a posted proposal could go back to waiting with its approvals
-- cleared, and a document's status, journal list and event count could be
-- set to anything.
--
-- PROPOSAL. A new proposal starts out waiting, with no approvals. Then:
--   waiting -> waiting     an approval is added (approved_by grows)
--   waiting -> posted      released; the engine does this in the posting commit
--   waiting -> returned
--   waiting -> rejected
-- posted, returned and rejected are final: nothing about the row changes.
-- approved_by only grows: the names already on it stay, in order, and each
-- names someone (no NULL).
-- The insert check runs AFTER INSERT. The engine releases and returns a
-- proposal with INSERT ... ON CONFLICT DO UPDATE (pg-store.ts saveProposal).
-- A BEFORE INSERT trigger would judge that row as a new one; an AFTER INSERT
-- trigger fires only for rows actually inserted, and the release is judged
-- by the update rules above.
-- A returned or rejected proposal frees its request key (the partial unique
-- index proposal_live_key from 0002 covers only waiting and posted). The same
-- request is then proposed again as a NEW row; the old row stays as the
-- record. So "frees its key" needs no backward move, and none is allowed.
-- withdrawn and expired are in the design but not in the code or in the
-- status check from 0002. When they arrive they need a line here.
--
-- DOCUMENT. A new document starts out as a draft at version 1, with no
-- number, events or journals (saveDraft). Then, exactly the moves
-- packages/documents and the engine make:
--   Without a posting (event_count, journal_ids and number unchanged):
--     draft     -> draft      a save; current_version + 1
--     draft     -> submitted  submit
--     submitted -> draft      withdraw
--     draft     -> deleted    delete a draft
--     any       -> same       only flags change
--   In a posting commit (event_count + 1):
--     draft     -> approved   approve; the number is issued here
--     submitted -> approved   approve
--     approved  -> draft      unapprove: reverses the journals, keeps the number
--     approved  -> voided     void: reverses the journals; final
--     approved  -> approved   a correction (reversal and replacement), or a
--                             words-only correction, which posts nothing and
--                             keeps the journals (#67); current_version same or + 1
-- voided and deleted are final.
-- event_count never goes down and moves one step at a time.
-- current_version never goes down and moves at most one step at a time.
-- An approved document that leaves the journals it stands on (unapprove, void,
-- or a correction onto a replacement) must reverse every one of them in the
-- same transaction. This is judged on the move itself: an UPDATE that adds 1
-- to event_count proves nothing. Without it, a document set back to draft
-- would post a second time when approved again.
-- journal_ids changes only in a posting commit, and every journal it gains
-- must be one this transaction created, in the document's organization. It is
-- not grow-only: the engine keeps the document's LIVE journals there. Unapprove
-- and void replace the list with their reversal journals, and a correction
-- with its replacement. The full history is in journal.source_id, which never
-- changes. The list never holds a NULL (check constraint).
-- kind, direction, entity, creator and creation time never change. A number,
-- once issued, stays (document_number_fixed, 0006).
--
-- What the database can't tell: a draft set to approved with event_count + 1
-- and no journal looks like the approval of a document with a zero total,
-- which posts none. Such a row posts nothing and reverses nothing, so the
-- ledger stays right.

begin;

create or replace function proposal_status_only() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'DELETE' or new.request is distinct from old.request
     or new.snapshot_hash <> old.snapshot_hash or new.request_hash <> old.request_hash
     or new.proposed_by <> old.proposed_by or new.request_key <> old.request_key
     or new.key_scope <> old.key_scope or new.id <> old.id or new.org_id <> old.org_id
     or new.created_at <> old.created_at then
    raise exception 'APPEND_ONLY: only a proposal''s status and approvals can change' using errcode = 'P0001';
  end if;
  if old.status <> 'waiting' then
    if new.status <> old.status or new.approved_by is distinct from old.approved_by then
      raise exception 'PROPOSAL_FINAL: a % proposal can''t change; propose the request again', old.status
        using errcode = 'P0001';
    end if;
    return new;
  end if;
  if new.status not in ('waiting', 'posted', 'returned', 'rejected') then
    raise exception 'PROPOSAL_FINAL: a waiting proposal can''t become %', new.status using errcode = 'P0001';
  end if;
  if cardinality(new.approved_by) < cardinality(old.approved_by)
     or new.approved_by[1:cardinality(old.approved_by)] is distinct from old.approved_by then
    raise exception 'PROPOSAL_APPROVALS: approvals already given can''t be removed or changed' using errcode = 'P0001';
  end if;
  if array_position(new.approved_by, null) is not null then
    raise exception 'PROPOSAL_APPROVALS: an approval must name who gave it' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- Reads no table.
create function proposal_starts_waiting() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.status <> 'waiting' or cardinality(new.approved_by) <> 0 then
    raise exception 'PROPOSAL_STATE: a new proposal starts out waiting, with no approvals' using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger proposal_starts_waiting after insert on proposal
  for each row execute function proposal_starts_waiting();

alter table document add constraint document_journal_ids_named check (array_position(journal_ids, null) is null);

create function document_state_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  move text := old.status || '>' || new.status;
  posting boolean := new.event_count = old.event_count + 1;
  version_step integer := new.current_version - old.current_version;
  stray uuid;
begin
  if new.id <> old.id or new.org_id <> old.org_id or new.kind <> old.kind or new.direction <> old.direction
     or new.entity_id <> old.entity_id or new.created_by <> old.created_by or new.created_at <> old.created_at then
    raise exception 'DOCUMENT_STATE: a document keeps its type, direction, entity and creator' using errcode = 'P0001';
  end if;
  if new.event_count <> old.event_count and not posting then
    raise exception 'DOCUMENT_STATE: event_count moves one step forward at a time (% to %)', old.event_count, new.event_count
      using errcode = 'P0001';
  end if;
  if version_step not in (0, 1) then
    raise exception 'DOCUMENT_STATE: current_version moves one step forward at a time (% to %)', old.current_version, new.current_version
      using errcode = 'P0001';
  end if;

  if not posting then
    if new.journal_ids is distinct from old.journal_ids then
      raise exception 'DOCUMENT_STATE: a document''s journals change only when it posts' using errcode = 'P0001';
    end if;
    if new.number is distinct from old.number then
      raise exception 'DOCUMENT_STATE: a document''s number is issued only when it posts' using errcode = 'P0001';
    end if;
    if not (move = 'draft>draft'
            or move in ('draft>submitted', 'submitted>draft', 'draft>deleted') and version_step = 0
            or old.status = new.status and version_step = 0) then
      raise exception 'DOCUMENT_STATE: a document can''t move from % to % without posting', old.status, new.status
        using errcode = 'P0001';
    end if;
    return new;
  end if;

  if not (move in ('draft>approved', 'submitted>approved', 'approved>draft', 'approved>voided') and version_step = 0
          or move = 'approved>approved') then
    raise exception 'DOCUMENT_STATE: a posting can''t move a document from % to %', old.status, new.status
      using errcode = 'P0001';
  end if;
  -- Leaving its journals: each one is reversed in this transaction.
  if old.status = 'approved' and (new.status <> 'approved' or new.journal_ids is distinct from old.journal_ids) then
    select o into stray from unnest(old.journal_ids) o
     where not exists (select 1 from public.journal r
                        where r.reverses_journal_id = o and r.org_id = new.org_id
                          and r.created_xact = pg_current_xact_id() and r.created_server = pg_postmaster_start_time())
     limit 1;
    if found then
      raise exception 'DOCUMENT_STATE: journal % is not reversed with this change', stray using errcode = 'P0001';
    end if;
  end if;
  -- Journals the document gains must be this transaction's own. A NULL is
  -- never one of them.
  select x into stray from unnest(new.journal_ids) x
   where not exists (select 1 from unnest(old.journal_ids) o where o = x)
     and not exists (select 1 from public.journal j
                      where j.id = x and j.org_id = new.org_id
                        and j.created_xact = pg_current_xact_id() and j.created_server = pg_postmaster_start_time())
   limit 1;
  if found then
    raise exception 'DOCUMENT_STATE: journal % was not posted with this change', stray using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger document_state_guard before update on document
  for each row execute function document_state_guard();

-- Reads no table. AFTER INSERT, like the proposal's, so it judges the row as written.
create function document_starts_as_draft() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if new.status <> 'draft' or new.current_version <> 1 or new.number is not null
     or new.event_count <> 0 or cardinality(new.journal_ids) <> 0 then
    raise exception 'DOCUMENT_STATE: a new document starts out as a draft at version 1, with no number, events or journals'
      using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create trigger document_starts_as_draft after insert on document
  for each row execute function document_starts_as_draft();

-- pgcrypto (0001) was never needed: gen_random_uuid() and sha256() are core
-- functions, and no SQL here uses anything else from it. Dropped only where
-- 0001 put it (schema public) and only if nothing depends on it; a host that
-- ships its own copy elsewhere keeps it.
do $$
begin
  if exists (select 1 from pg_extension e join pg_namespace n on n.oid = e.extnamespace
              where e.extname = 'pgcrypto' and n.nspname = 'public') then
    begin
      drop extension pgcrypto;
    exception when dependent_objects_still_exist or insufficient_privilege then
      raise notice 'pgcrypto left in place: %', sqlerrm;
    end;
  end if;
end;
$$;

commit;
