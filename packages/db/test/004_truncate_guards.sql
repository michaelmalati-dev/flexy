-- Append-only and audit tables can't be truncated (#23 M1; LED-2, LED-13,
-- LED-16, CTL-6). Row triggers don't fire on TRUNCATE, so each table needs a
-- statement-level guard. Each attempt runs in its own subtransaction.

do $$
declare
  t text;
begin
  foreach t in array array['journal', 'journal_line', 'audit_log', 'open_item', 'settlement', 'tax_entry',
                           'posting', 'tax_return', 'tax_return_entry', 'tax_return_reported', 'document_version', 'proposal',
                           'reopen_request', 'account_code_history', 'dimension_set', 'dimension_set_member',
                           'journal_text', 'entity_chain', 'audit_chain', 'number_sequence', 'document', 'open_item_due_date'] loop
    -- A plain TRUNCATE of a referenced table already fails on its foreign
    -- keys, but TRUNCATE ... CASCADE doesn't, so each table needs its own guard.
    if not exists (select 1 from pg_trigger g join pg_class c on c.oid = g.tgrelid
                   where c.relname = t and c.relnamespace = 'public'::regnamespace
                     -- BEFORE (2) + TRUNCATE (32), statement level (no 1), and enabled.
                     and g.tgtype & 35 = 34 and g.tgenabled <> 'D' and g.tgfoid = 'refuse_change'::regproc) then
      raise exception 'FAILED: % has no truncate guard', t;
    end if;
    begin
      execute format('truncate %I cascade', t);
      raise exception 'FAILED: % was truncated', t;
    exception when others then
      -- The named table's own trigger must be the one that refuses.
      if sqlerrm <> format('APPEND_ONLY: TRUNCATE on %s is not allowed; post a reversal instead', t) then
        raise exception 'FAILED (%): %', t, sqlerrm;
      end if;
    end;
  end loop;
end;
$$;

\echo 'truncate guards: all tables refused'
