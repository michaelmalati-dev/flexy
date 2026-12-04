-- A temp table can't stand in for a real one inside the state guards (0023;
-- see 003 for the same check on the 0013 and 0014 triggers). Its own file so
-- it runs in a fresh session: each trigger's plan must be built while the
-- temp tables exist. Uses what 008 left behind: document ...842 is approved
-- on journal ...855, ...845 is a draft, and journal ...851 was posted
-- earlier for another document. One transaction, so the forged stamps name it.

begin;
create temp table journal as select * from public.journal where false;
-- Forged, all "created by this transaction": journal 851; a journal that
-- doesn't exist; and a reversal of 842's journal 855.
insert into pg_temp.journal
  select (jsonb_populate_record(null::pg_temp.journal, to_jsonb(j) || f)).*
    from public.journal j,
         (values ('{}'::jsonb),
                 (jsonb_build_object('id', '00000000-0000-0000-0000-0000000008ff', 'hash', repeat('f', 64))),
                 (jsonb_build_object('id', '00000000-0000-0000-0000-0000000008fd', 'hash', repeat('e', 64),
                                     'reverses_journal_id', '00000000-0000-0000-0000-000000000855'))) v(f)
   where j.id = '00000000-0000-0000-0000-000000000851';
update pg_temp.journal set created_xact = pg_current_xact_id(), created_server = pg_postmaster_start_time();
create temp table document as select * from public.document where false;
create temp table proposal as select * from public.proposal where false;

do $$
declare
  j uuid;
begin
  -- G1. A draft can't be approved on a journal the temp table says is new.
  foreach j in array array['00000000-0000-0000-0000-000000000851', '00000000-0000-0000-0000-0000000008ff']::uuid[] loop
    begin
      update public.document set status = 'approved', event_count = event_count + 1, journal_ids = array[j]
       where id = '00000000-0000-0000-0000-000000000845';
      raise exception 'NOT REFUSED';
    exception when others then
      if sqlerrm not like 'DOCUMENT_STATE: journal % was not posted with this change' then
        raise exception 'FAILED G1: a temp journal table let a document take journal %: %', j, sqlerrm;
      end if;
    end;
  end loop;

  -- G2. An approved document can't leave its journal on a reversal that only
  -- the temp table has.
  begin
    update public.document set status = 'draft', event_count = event_count + 1
     where id = '00000000-0000-0000-0000-000000000842';
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'DOCUMENT_STATE: journal % is not reversed with this change' then
      raise exception 'FAILED G2: a temp journal table unapproved a document with nothing reversed: %', sqlerrm;
    end if;
  end;

  -- G3. The insert guards read no table, so temp tables named document and
  -- proposal change nothing: a row still can't be born in a later state.
  begin
    insert into public.document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at)
      values ('00000000-0000-0000-0000-0000000008fc', '00000000-0000-0000-0000-000000000081', 'invoice', 'sales',
              '00000000-0000-0000-0000-0000000008e1', 'voided', 1, '00000000-0000-0000-0000-0000000008a1', now());
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'DOCUMENT_STATE: a new document%' then
      raise exception 'FAILED G3: a document was born voided: %', sqlerrm;
    end if;
  end;
  begin
    insert into public.proposal (id, org_id, key_scope, request_key, request_hash, request, snapshot_hash, proposed_by, status, approved_by)
      values ('00000000-0000-0000-0000-0000000082fc', '00000000-0000-0000-0000-000000000081', 'natural', 'p-shadow', repeat('a', 64), '{}',
              repeat('b', 64), '00000000-0000-0000-0000-0000000008a1', 'posted', array['00000000-0000-0000-0000-0000000008a2']::uuid[]);
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'PROPOSAL_STATE%' then
      raise exception 'FAILED G3: a proposal was born posted: %', sqlerrm;
    end if;
  end;
end;
$$;
rollback;

\echo 'state guard shadowing: refused'
