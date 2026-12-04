-- A temp table can't stand in for the real journal inside the document state
-- guard (0023; see 003 for the same check on the 0013 and 0014 triggers).
-- Its own file so it runs in a fresh session: the trigger's plan must be
-- built while the temp table exists. Uses what 008 left behind: document
-- ...842 is approved with one journal, and journal ...851 was posted earlier
-- for another document. One transaction, so the forged stamp names it.

begin;
create temp table journal as select * from public.journal where false;
insert into pg_temp.journal select * from public.journal where id = '00000000-0000-0000-0000-000000000851';
-- Forged: "journal 851 was created by this transaction", and so was one that doesn't exist at all.
update pg_temp.journal set created_xact = pg_current_xact_id(), created_server = pg_postmaster_start_time();
insert into pg_temp.journal select * from pg_temp.journal;
update pg_temp.journal set id = '00000000-0000-0000-0000-0000000008ff', hash = repeat('f', 64)
 where ctid = (select min(ctid) from pg_temp.journal);

do $$
declare
  j uuid;
begin
  foreach j in array array['00000000-0000-0000-0000-000000000851', '00000000-0000-0000-0000-0000000008ff']::uuid[] loop
    begin
      update public.document set event_count = event_count + 1, journal_ids = journal_ids || j
       where id = '00000000-0000-0000-0000-000000000842';
      raise exception 'NOT REFUSED';
    exception when others then
      if sqlerrm not like 'DOCUMENT_STATE: journal % was not posted with this change' then
        raise exception 'FAILED G1: a temp journal table let a document take journal %: %', j, sqlerrm;
      end if;
    end;
  end loop;
end;
$$;
rollback;

\echo 'state guard shadowing: refused'
