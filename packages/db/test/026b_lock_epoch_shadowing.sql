-- A temp table can't stand in for period_status inside the reopen-request
-- trigger (migration 0026; review of #69). Its own file so it runs in a fresh
-- session: the trigger's plan must be built while the temp table exists.
-- Uses the rows 026_lock_epoch.sql left: the gl period is open at epoch 4,
-- and request ...26a3 was made at epoch 3 and is still waiting.

begin;
create temp table period_status as select * from public.period_status where false;
-- The forged row says what the request wants to hear: closed, same holder, epoch 3.
insert into pg_temp.period_status
  select * from public.period_status where entity_id = '00000000-0000-0000-0000-000000002605' and module = 'gl';
update pg_temp.period_status set status = 'closed', lock_holder = '00000000-0000-0000-0000-000000002602', lock_epoch = 3;

do $$
begin
  if (select count(*) from pg_temp.period_status) <> 1 then raise exception 'FAILED: the forged row is missing'; end if;
  update reopen_request set state = 'approved', decided_by = '00000000-0000-0000-0000-000000002602'
    where id = '00000000-0000-0000-0000-0000000026a3';
  raise exception 'FAILED: a temp period_status let a stale reopen request through';
exception when others then
  if sqlerrm not like 'REOPEN_REQUEST_STALE:%' then raise exception 'FAILED: %', sqlerrm; end if;
end;
$$;
rollback;

-- Every function 0026 created or replaced pins its search path.
do $$
declare
  f text;
begin
  foreach f in array array['period_status_lock_epoch', 'reopen_request_decision_only'] loop
    if not exists (select 1 from pg_proc p where p.proname = f and p.pronamespace = 'public'::regnamespace
                     and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=pg_catalog, public%')) then
      raise exception 'FAILED: function % does not pin its search path', f;
    end if;
  end loop;
end;
$$;

\echo 'lock epoch shadowing: refused'
