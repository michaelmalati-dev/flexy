-- A temp table can't stand in for a real one inside the state guards (0023;
-- see 003 for the same check on the 0013 and 0014 triggers). Its own file so
-- it runs in a fresh session: each trigger's plan must be built while the
-- temp tables exist. Uses what 008 left behind: documents ...842 and ...848
-- are approved on journals ...855 and ...85f (each cash 100.00, sales
-- -100.00), ...845 is a draft, proposal ...8204 is waiting, and journal ...851
-- was posted earlier for another document. One transaction, rolled back.
--
-- Each check gets the real rows that every other rule needs, so a guard that
-- read the forged row would let its update through ("NOT REFUSED"). G7 runs
-- the checks 0023 defers to commit, which also must read the real tables.

begin;

-- Real rows, all for this transaction:
--   ...870, a journal for 842 that negates 855 line for line but isn't marked as its reversal;
--   ...871, 85f's reversal for 848, of 1.00 a line;
--   ...8fb, a new draft;
--   the postings of 845's approval and of 842's and 848's unapprovals.
create function pg_temp.next_journal(j uuid, doc uuid, reverses uuid, amt bigint) returns void language sql as $$
  insert into public.journal (id, org_id, posting_id, entity_id, book_layer_id, sequence_no, effective_date, period_id, recorded_at,
                              journal_type, module, source_type, source_id, posted_by, functional_currency, reporting_currency,
                              prev_hash, hash, reverses_journal_id)
  select j, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008d1', c.entity_id,
         '00000000-0000-0000-0000-0000000008b1', c.last_sequence_no + 1, '2026-12-03', '00000000-0000-0000-0000-0000000008f1', now(),
         case when reverses is null then 'standard' else 'reversal' end, 'receivables', 'document.invoice.sales',
         doc::text, '00000000-0000-0000-0000-0000000008a1', 'USD', 'USD', c.last_hash,
         md5(j::text) || md5(j::text), reverses
    from public.entity_chain c where c.entity_id = '00000000-0000-0000-0000-0000000008e1';
  insert into public.journal_line (id, journal_id, line_no, org_id, entity_id, book_layer_id, period_id, effective_date, account_id,
                                   dimension_set_id, tx_currency, tx_scale, tx_amount, functional_scale, functional_amount,
                                   reporting_scale, reporting_amount, tax_code)
  select gen_random_uuid(), j, n, '00000000-0000-0000-0000-000000000081', '00000000-0000-0000-0000-0000000008e1',
         '00000000-0000-0000-0000-0000000008b1', '00000000-0000-0000-0000-0000000008f1', '2026-12-03', a,
         encode(sha256(''::bytea), 'hex'), 'USD', 2, x, 2, x, 2, x, 'OUT_OF_SCOPE'
    from (values (1, '00000000-0000-0000-0000-000000000811'::uuid, -amt), (2, '00000000-0000-0000-0000-000000000812'::uuid, amt)) v(n, a, x);
$$;
select pg_temp.next_journal('00000000-0000-0000-0000-000000000870', '00000000-0000-0000-0000-000000000842', null, 100);
select pg_temp.next_journal('00000000-0000-0000-0000-000000000871', '00000000-0000-0000-0000-000000000848',
                            '00000000-0000-0000-0000-00000000085f', 1);
insert into public.document (id, org_id, kind, direction, entity_id, status, current_version, created_by, created_at)
  values ('00000000-0000-0000-0000-0000000008fb', '00000000-0000-0000-0000-000000000081', 'invoice', 'sales',
          '00000000-0000-0000-0000-0000000008e1', 'draft', 1, '00000000-0000-0000-0000-0000000008a1', now());
insert into public.posting (org_id, key_scope, request_key, request_hash, principal_id, result)
  select d.org_id, 'natural', format('doc:%s:%s:%s', d.id, d.event_count, e), repeat('e', 64), '00000000-0000-0000-0000-0000000008a1', '{}'
    from public.document d
    join (values ('00000000-0000-0000-0000-000000000845'::uuid, 'approve'), ('00000000-0000-0000-0000-000000000842'::uuid, 'unapprove'),
                 ('00000000-0000-0000-0000-000000000848'::uuid, 'unapprove')) v(id, e)
      on v.id = d.id;

-- The forged rows, in temp tables of the real tables' names.
create temp table journal as select * from public.journal where false;
insert into pg_temp.journal
  select (jsonb_populate_record(null::pg_temp.journal, to_jsonb(j) || f)).*
    from public.journal j
    join (values
      -- 855 as it is, for the reversal check to find its original.
      ('00000000-0000-0000-0000-000000000855'::uuid, '{}'::jsonb),
      -- G1: "851 and a journal that doesn't exist were posted for 845 by this transaction".
      ('00000000-0000-0000-0000-000000000851', '{"source_id": "00000000-0000-0000-0000-000000000845"}'),
      ('00000000-0000-0000-0000-000000000851', jsonb_build_object('id', '00000000-0000-0000-0000-0000000008ff', 'hash', repeat('f', 64),
                                                                  'source_id', '00000000-0000-0000-0000-000000000845')),
      -- G2: "870 is 855's reversal".
      ('00000000-0000-0000-0000-000000000870', jsonb_build_object('journal_type', 'reversal',
                                                                  'reverses_journal_id', '00000000-0000-0000-0000-000000000855'))
    ) v(id, f) on v.id = j.id;
update pg_temp.journal set created_xact = pg_current_xact_id(), created_server = pg_postmaster_start_time()
 where id <> '00000000-0000-0000-0000-000000000855';
-- G6: "871's lines negate 85f's in full".
create temp table journal_line as select * from public.journal_line where journal_id = '00000000-0000-0000-0000-00000000085f';
insert into pg_temp.journal_line
  select (jsonb_populate_record(null::pg_temp.journal_line, to_jsonb(l) || jsonb_build_object(
            'id', gen_random_uuid(), 'journal_id', '00000000-0000-0000-0000-000000000871',
            'tx_amount', -l.tx_amount, 'functional_amount', -l.functional_amount, 'reporting_amount', -l.reporting_amount))).*
    from public.journal_line l where l.journal_id = '00000000-0000-0000-0000-00000000085f';
-- G4, G5: "the new draft's approval and proposal 8204's release were posted".
create temp table posting as select * from public.posting where false;
insert into pg_temp.posting (id, org_id, key_scope, request_key, request_hash, principal_id, committed_at, result)
  values (gen_random_uuid(), '00000000-0000-0000-0000-000000000081', 'natural',
          'doc:00000000-0000-0000-0000-0000000008fb:0:approve', repeat('e', 64), '00000000-0000-0000-0000-0000000008a1', now(), '{}'),
         (gen_random_uuid(), '00000000-0000-0000-0000-000000000081', 'natural', 'p-waiting', repeat('e', 64),
          '00000000-0000-0000-0000-0000000008a1', now(), '{}');
create temp table document as select * from public.document where false;
create temp table proposal as select * from public.proposal where false;

do $$
declare
  j uuid;
begin
  -- G1. A draft can't be approved on a journal the temp table says is new and its own.
  foreach j in array array['00000000-0000-0000-0000-000000000851', '00000000-0000-0000-0000-0000000008ff']::uuid[] loop
    begin
      update public.document set status = 'approved', event_count = event_count + 1, journal_ids = array[j]
       where id = '00000000-0000-0000-0000-000000000845';
      raise exception 'NOT REFUSED';
    exception when others then
      if sqlerrm not like 'DOCUMENT_STATE: journal % was not posted for this document with this change' then
        raise exception 'FAILED G1: a temp journal table let a document take journal %: %', j, sqlerrm;
      end if;
    end;
  end loop;

  -- G2. An approved document can't leave its journal on a reversal that only
  -- the temp table has.
  begin
    update public.document set status = 'draft', event_count = event_count + 1,
                               journal_ids = array['00000000-0000-0000-0000-000000000870']::uuid[]
     where id = '00000000-0000-0000-0000-000000000842';
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'DOCUMENT_STATE: journal % is not fully reversed with this change' then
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
    if sqlerrm not like 'PROPOSAL_STATE: a new proposal%' then
      raise exception 'FAILED G3: a proposal was born posted: %', sqlerrm;
    end if;
  end;

  -- G4. A document event needs its real posting, not one in a temp table.
  begin
    update public.document set status = 'approved', event_count = event_count + 1
     where id = '00000000-0000-0000-0000-0000000008fb';
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'DOCUMENT_STATE: document % moved without the posting of its event' then
      raise exception 'FAILED G4: a temp posting table approved a document: %', sqlerrm;
    end if;
  end;

  -- G5. So does a proposal's release.
  begin
    update public.proposal set status = 'posted', approved_by = approved_by || '00000000-0000-0000-0000-0000000008a1'::uuid
     where id = '00000000-0000-0000-0000-000000008204';
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'PROPOSAL_STATE: proposal % is released only with its posting' then
      raise exception 'FAILED G5: a temp posting table released a proposal: %', sqlerrm;
    end if;
  end;

  -- G6. A reversal is compared with its original by their real lines.
  begin
    update public.document set status = 'draft', event_count = event_count + 1,
                               journal_ids = array['00000000-0000-0000-0000-000000000871']::uuid[]
     where id = '00000000-0000-0000-0000-000000000848';
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'DOCUMENT_STATE: journal % is not fully reversed with this change' then
      raise exception 'FAILED G6: a temp journal_line table passed a 1.00 reversal of 100.00 as full: %', sqlerrm;
    end if;
  end;

  -- G7. The commit's own mirror check reads the real tables too. 871 is still
  -- queued for it from the setup above; running the commit's checks now must
  -- refuse it, though the temp journal_line table says it mirrors 85f and the
  -- temp journal table doesn't list it at all.
  begin
    set constraints all immediate;
    raise exception 'NOT REFUSED';
  exception when others then
    if sqlerrm not like 'REVERSAL_MISMATCH: journal % does not mirror the journal it reverses' then
      raise exception 'FAILED G7: a temp table passed a 1.00 reversal of 100.00 at commit: %', sqlerrm;
    end if;
  end;
end;
$$;
rollback;

\echo 'state guard shadowing: refused'
