-- TRUNCATE is refused on every append-only and audit table (#23 M1; LED-2,
-- LED-13, LED-16, CTL-6). Row triggers don't fire on TRUNCATE, and 0001,
-- 0007, 0008 and 0009 guarded only journal, journal_line, audit_log,
-- open_item, settlement and tax_entry. Without these, a TRUNCATE could
-- un-file every tax entry, drop filed returns, wipe approval records or code
-- history, or reset the chain heads so every later posting fails. The number
-- sequences are guarded too: a reset would make approvals collide or reuse a
-- document number. Documents are never deleted, so they're guarded as well.

begin;

do $$
declare
  t text;
begin
  foreach t in array array['posting', 'tax_return', 'tax_return_entry', 'document_version', 'proposal',
                           'reopen_request', 'account_code_history', 'dimension_set', 'dimension_set_member',
                           'journal_text', 'entity_chain', 'audit_chain', 'number_sequence', 'document'] loop
    execute format('create trigger %I before truncate on %I for each statement execute function refuse_change()',
                   t || '_no_truncate', t);
  end loop;
end;
$$;

commit;
