-- Append-only and audit tables can't be truncated (#23 M1; LED-2, LED-13,
-- LED-16, CTL-6). Row triggers don't fire on TRUNCATE, so each table needs a
-- statement-level guard. Each attempt runs in its own subtransaction.

do $$
declare
  t text;
begin
  foreach t in array array['journal', 'journal_line', 'audit_log', 'open_item', 'settlement', 'tax_entry',
                           'posting', 'tax_return', 'tax_return_entry', 'document_version', 'proposal',
                           'reopen_request', 'account_code_history', 'dimension_set', 'dimension_set_member',
                           'journal_text', 'entity_chain', 'audit_chain'] loop
    -- A plain TRUNCATE of a referenced table already fails on its foreign
    -- keys, but TRUNCATE ... CASCADE doesn't, so each table needs its own guard.
    if not exists (select 1 from pg_trigger g join pg_class c on c.oid = g.tgrelid
                   where c.relname = t and c.relnamespace = 'public'::regnamespace
                     and g.tgtype & 32 = 32 and g.tgfoid = 'refuse_change'::regproc) then
      raise exception 'FAILED: % has no truncate guard', t;
    end if;
    begin
      execute format('truncate %I cascade', t);
      raise exception 'FAILED: % was truncated', t;
    exception when others then
      if sqlerrm not like 'APPEND_ONLY%' then raise exception 'FAILED (%): %', t, sqlerrm; end if;
    end;
  end loop;
end;
$$;

\echo 'truncate guards: all tables refused'
