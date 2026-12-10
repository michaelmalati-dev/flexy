-- A temp table can't stand in for journal_line or open_item inside the
-- control flag check (0071; see 003 and 042b for the same on other triggers).
-- Its own file so it runs in a fresh session: the trigger's plan must be
-- built while the temp tables exist. As the application role, which may
-- create temp tables. Uses what 071 left behind: receivables ...7211 with a
-- posted line and an open item, and "held" ...7215 with an open item only.
--
-- Each forged table is empty, so a check that read it would find the account
-- unused and let the flag change ("NOT REFUSED").

grant flexy_app to current_user;

begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007200', true);
create temp table journal_line as select * from public.journal_line where false;
create temp table open_item as select * from public.open_item where false;
do $$
begin
  update public.account set control_subledger = null where id = '00000000-0000-0000-0000-000000007211';
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'CONTROL_FLAG_LOCKED: account 1100 has posted lines or open items%' then
    raise exception 'FAILED SH1: temp journal_line and open_item tables let a control account in use switch off: %', sqlerrm;
  end if;
end;
$$;
do $$
begin
  update public.account set control_subledger = 'receivables' where id = '00000000-0000-0000-0000-000000007215';
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'CONTROL_FLAG_LOCKED: account 1400 has posted lines or open items%' then
    raise exception 'FAILED SH2: a temp open_item table let an account with an open item switch on: %', sqlerrm;
  end if;
end;
$$;
rollback;

\echo 'control flag shadowing: refused'
