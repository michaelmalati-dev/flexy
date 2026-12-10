-- 0071_control_flag_locked.sql
-- An account's control flag can't change once the account has posted lines
-- or open items (#119; CLS-11, engine invariant 10).
--
-- check_subledger_line (0007, 0042) judges a line against its account's
-- control flag (account.control_subledger) as the flag stands when the line
-- is inserted: a line on a control account names its open item, and a line
-- on any other account names none. flexy_app may update account, so it could
-- switch the flag off, insert a line with no item on what is really a
-- receivables or payables account, and switch the flag back on. In one
-- transaction or across several, the line check never saw it.
--
-- 1. account_control_flag_locked: a change of the flag, in either direction
--    or to another subledger, is refused once the account has any posted
--    line or any open item. With that, the flag a line was checked against
--    is the flag the account keeps: after the first line, it never changes.
--    So the line check needs no deferral to commit. Inside one transaction,
--    "off, line, on" is refused at "on", because the line is there by then.
--
-- 2. Two transactions at once need one more thing. A flag change that is
--    not yet committed and a line that is not yet committed can't see each
--    other. So inserting a line, or an open item, first takes a share lock
--    on its account's row (hold_account_control_flag). An update of that row
--    waits for it, and it waits for an update:
--      * line first: the flag change waits for the line's transaction, then
--        sees the line and is refused;
--      * flag first: the line waits for the flag's transaction, then is
--        checked against the new flag.
--    The trigger's name sorts before journal_line_subledger, so the lock is
--    held before that check reads the flag (triggers fire in name order).
--    Posting already takes a key-share lock on each account row through
--    journal_line's foreign key; this one is a step stronger on the same row.
--
-- 3. The flag change must run at READ COMMITTED, as the stores' commits do.
--    There each statement sees what committed before it, so after waiting for
--    a line's transaction the check sees that line. A REPEATABLE READ or
--    SERIALIZABLE transaction would go on looking at its old snapshot and
--    miss it, so the trigger refuses the change there.
--
-- Both functions run with their owner's rights (security definer), with the
-- search path pinned as in 0013: the check must see every line and item of
-- the account, and take the row lock, whatever organization the session
-- names. They tell the caller nothing but the account's code.
--
-- Rows already stored are not checked here. A line that contradicts its
-- account's flag can't be removed (lines are append-only), so stopping the
-- migration for one would stop it for good. checkInvariants reports each
-- such line, as before.

begin;

create function account_control_flag_locked() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if current_setting('transaction_isolation') not in ('read committed', 'read uncommitted') then
    raise exception 'CONTROL_FLAG_LOCKED: the subledger account % belongs to changes only in a READ COMMITTED transaction', old.code
      using errcode = 'P0001';
  end if;
  if exists (select 1 from public.journal_line l where l.org_id = old.org_id and l.account_id = old.id)
     or exists (select 1 from public.open_item i where i.org_id = old.org_id and i.control_account_id = old.id) then
    raise exception 'CONTROL_FLAG_LOCKED: account % has posted lines or open items; the subledger it belongs to can''t change', old.code
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger account_control_flag_locked before update on account
  for each row when (old.control_subledger is distinct from new.control_subledger)
  execute function account_control_flag_locked();

create function hold_account_control_flag() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_table_name = 'open_item' then
    perform 1 from public.account a where a.id = new.control_account_id for share;
  else
    perform 1 from public.account a where a.id = new.account_id for share;
  end if;
  return new;
end;
$$;

create trigger journal_line_account_flag_held before insert on journal_line
  for each row execute function hold_account_control_flag();
create trigger open_item_account_flag_held before insert on open_item
  for each row execute function hold_account_control_flag();

commit;
