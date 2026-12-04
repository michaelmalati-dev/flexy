-- 0043_settlement_entity_keys.sql
-- Follow-ups to 0021 (#100; ENT-1, LED-14).
--
-- 1. A settlement's release, its currency difference journal and its tax
--    journal are of the settlement's own entity. 0021 checked only the
--    organization for these three; every other key on settlement checks the
--    entity too. The engine already refuses a release of another entity's
--    settlement; a difference journal moves the settlement's own item, so it
--    is of that item's entity; and the services build the tax journal in the
--    same entity. These keys are the database's own check: (org_id,
--    entity_id, x) to the parent's (org_id, entity_id, id).
-- 2. audit_log.scope_entity_id kept its single-column key from 0001, so an
--    audit entry of one organization could be scoped to another's entity,
--    and 0022's trigger would keep a chain head for it. It now points at
--    entity (org_id, id), like the keys 0021 made.
-- 3. party had two unique keys on one pair: party_org_id_id_uq (org_id, id)
--    from 0021 and party_id_org_key (id, org_id) from 0027. Postgres takes
--    either for a foreign key on those two columns, and a key depends on the
--    one that existed first. That differs by database: on a fresh one it is
--    0021's; on one that took 0027 before 0021, 0027's. So each key that
--    depends on party_id_org_key is dropped and added again as it was (it then
--    uses party_org_id_id_uq), and party_id_org_key is dropped.
--
-- If a row breaks one of the new keys, adding it fails and this migration
-- stops: that row needs a person to look at it.

begin;

alter table journal    add constraint journal_org_entity_id_uq    unique (org_id, entity_id, id);
alter table settlement add constraint settlement_org_entity_id_uq unique (org_id, entity_id, id);

alter table settlement
  drop constraint settlement_releases_fk,
  drop constraint settlement_difference_journal_fk,
  drop constraint settlement_tax_journal_fk,
  add constraint settlement_releases_fk foreign key (org_id, entity_id, releases_settlement_id)
    references settlement (org_id, entity_id, id),
  add constraint settlement_difference_journal_fk foreign key (org_id, entity_id, difference_journal_id)
    references journal (org_id, entity_id, id),
  add constraint settlement_tax_journal_fk foreign key (org_id, entity_id, tax_journal_id)
    references journal (org_id, entity_id, id);

alter table audit_log
  drop constraint audit_log_scope_entity_id_fkey,
  add constraint audit_log_scope_entity_fk foreign key (org_id, scope_entity_id) references entity (org_id, id);

do $$
declare
  k record;
  readd text[] := '{}';
  stmt text;
begin
  for k in
    select c.conrelid::regclass::text as tbl, c.conname, pg_get_constraintdef(c.oid) as def
      from pg_constraint c
     where c.contype = 'f'
       and c.conindid = (select u.conindid from pg_constraint u
                          where u.conrelid = 'public.party'::regclass and u.conname = 'party_id_org_key')
  loop
    execute format('alter table %s drop constraint %I', k.tbl, k.conname);
    readd := readd || format('alter table %s add constraint %I %s', k.tbl, k.conname, k.def);
  end loop;
  alter table public.party drop constraint party_id_org_key;
  foreach stmt in array readd loop
    execute stmt;
  end loop;
end;
$$;

commit;
