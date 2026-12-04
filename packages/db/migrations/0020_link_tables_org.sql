-- 0020_link_tables_org.sql
-- Link tables carry their organization, and dimension sets are per
-- organization (#23 M3 and L2; ENT-1, DIM-1, DIM-3).
--
-- 1. book_layer_member, account_entity, dimension_value_parent,
--    account_dimension_rule and dimension_set_member had no org_id and no
--    row-level security, so the app role in one organization could read,
--    change or delete another organization's rows: for example, delete the
--    "required" dimension rule on someone else's account (DIM-3). Each now
--    has org_id, the same org_isolation policy as every other table, and
--    composite foreign keys to its parents' (org_id, id), so a link row can
--    only join two records of its own organization.
--
-- 2. A dimension set's ID is the hash of its dimension=value pairs, with no
--    organization in it, so the empty set has the same ID everywhere. The
--    table was keyed on the ID alone: the first organization to post owned
--    the row and every other organization's lines pointed at a row they
--    couldn't see. The key is now (org_id, id). The ID is computed exactly as
--    before, so no hash changes.
--
-- Existing rows are backfilled from their parents. If a link row joins two
-- organizations today, this migration stops and changes nothing: that row
-- needs a person to look at it. For four tables the new foreign keys do the
-- refusing. A dimension set's member is checked by hand below, because the
-- backfill would otherwise file it under its dimension's organization and
-- make that organization a set row to match.

begin;

-- The parents' (org_id, id) keys the composite foreign keys point at. The
-- names are spelled out so they can't collide with a key another migration
-- adds under Postgres's default name.
alter table book            add constraint book_org_id_id_uq            unique (org_id, id);
alter table book_layer      add constraint book_layer_org_id_id_uq      unique (org_id, id);
alter table account         add constraint account_org_id_id_uq         unique (org_id, id);
alter table entity          add constraint entity_org_id_id_uq          unique (org_id, id);
alter table dimension       add constraint dimension_org_id_id_uq       unique (org_id, id);
alter table dimension_value add constraint dimension_value_org_id_id_uq unique (org_id, id);

-- ---------------------------------------------------------------------------
-- book_layer_member
-- ---------------------------------------------------------------------------
alter table book_layer_member add column org_id uuid references organization(id);
update book_layer_member m set org_id = b.org_id from book b where b.id = m.book_id;
alter table book_layer_member
  alter column org_id set not null,
  drop constraint book_layer_member_book_id_fkey,
  drop constraint book_layer_member_layer_id_fkey,
  add constraint book_layer_member_book_fk foreign key (org_id, book_id) references book (org_id, id),
  add constraint book_layer_member_layer_fk foreign key (org_id, layer_id) references book_layer (org_id, id);

-- ---------------------------------------------------------------------------
-- account_entity
-- ---------------------------------------------------------------------------
alter table account_entity add column org_id uuid references organization(id);
update account_entity m set org_id = a.org_id from account a where a.id = m.account_id;
alter table account_entity
  alter column org_id set not null,
  drop constraint account_entity_account_id_fkey,
  drop constraint account_entity_entity_id_fkey,
  add constraint account_entity_account_fk foreign key (org_id, account_id) references account (org_id, id),
  add constraint account_entity_entity_fk foreign key (org_id, entity_id) references entity (org_id, id);

-- ---------------------------------------------------------------------------
-- dimension_value_parent
-- ---------------------------------------------------------------------------
alter table dimension_value_parent add column org_id uuid references organization(id);
update dimension_value_parent m set org_id = v.org_id from dimension_value v where v.id = m.value_id;
alter table dimension_value_parent
  alter column org_id set not null,
  drop constraint dimension_value_parent_value_id_fkey,
  drop constraint dimension_value_parent_parent_value_id_fkey,
  add constraint dimension_value_parent_value_fk foreign key (org_id, value_id) references dimension_value (org_id, id),
  add constraint dimension_value_parent_parent_fk foreign key (org_id, parent_value_id) references dimension_value (org_id, id);

-- ---------------------------------------------------------------------------
-- account_dimension_rule. entity_id null = the default rule; the foreign key
-- to entity is only checked when it is set.
-- ---------------------------------------------------------------------------
alter table account_dimension_rule add column org_id uuid references organization(id);
update account_dimension_rule m set org_id = a.org_id from account a where a.id = m.account_id;
alter table account_dimension_rule
  alter column org_id set not null,
  drop constraint account_dimension_rule_account_id_fkey,
  drop constraint account_dimension_rule_dimension_id_fkey,
  drop constraint account_dimension_rule_entity_id_fkey,
  add constraint account_dimension_rule_account_fk foreign key (org_id, account_id) references account (org_id, id),
  add constraint account_dimension_rule_dimension_fk foreign key (org_id, dimension_id) references dimension (org_id, id),
  add constraint account_dimension_rule_entity_fk foreign key (org_id, entity_id) references entity (org_id, id);

-- ---------------------------------------------------------------------------
-- dimension_set and dimension_set_member
-- ---------------------------------------------------------------------------
-- A member whose dimension belongs to another organization than its set
-- stops the migration here, before anything about sets changes. The engine
-- can't write one; only hand-written SQL could have.
do $$
declare
  bad text;
begin
  select string_agg(distinct m.set_id::text, ', ') into bad
    from dimension_set_member m
    join dimension d on d.id = m.dimension_id
    join dimension_set s on s.id = m.set_id
   where s.org_id <> d.org_id;
  if bad is not null then
    raise exception 'dimension_set_member rows join two organizations (the set is in one, the dimension in another); sets: %', bad;
  end if;
end;
$$;

alter table journal_line drop constraint journal_line_dimension_set_id_fkey;
alter table balance_cache drop constraint balance_cache_dimension_set_id_fkey;
alter table dimension_set_member drop constraint dimension_set_member_set_id_fkey;
alter table dimension_set
  drop constraint dimension_set_pkey,
  add primary key (org_id, id);

-- A member belongs to the organization of its dimension. The table is
-- append-only, so its trigger steps aside for this one backfill; the table
-- is locked by the ALTER until this migration commits.
alter table dimension_set_member add column org_id uuid references organization(id);
alter table dimension_set_member disable trigger dimension_set_member_append_only;
update dimension_set_member m set org_id = d.org_id from dimension d where d.id = m.dimension_id;
alter table dimension_set_member enable trigger dimension_set_member_append_only;

-- Every organization gets its own row for each set it uses.
insert into dimension_set (id, org_id)
  select dimension_set_id, org_id from journal_line
  union select dimension_set_id, org_id from balance_cache
  union select set_id, org_id from dimension_set_member
  on conflict do nothing;

alter table dimension_set_member
  alter column org_id set not null,
  drop constraint dimension_set_member_pkey,
  add primary key (org_id, set_id, dimension_id),
  drop constraint dimension_set_member_dimension_id_fkey,
  drop constraint dimension_set_member_value_id_fkey,
  add constraint dimension_set_member_set_fk foreign key (org_id, set_id) references dimension_set (org_id, id),
  add constraint dimension_set_member_dimension_fk foreign key (org_id, dimension_id) references dimension (org_id, id),
  add constraint dimension_set_member_value_fk foreign key (org_id, value_id) references dimension_value (org_id, id);

alter table journal_line
  add constraint journal_line_dimension_set_fk foreign key (org_id, dimension_set_id) references dimension_set (org_id, id);
alter table balance_cache
  add constraint balance_cache_dimension_set_fk foreign key (org_id, dimension_set_id) references dimension_set (org_id, id);

-- ---------------------------------------------------------------------------
-- Row-level security, as on every other table.
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['book_layer_member', 'account_entity', 'dimension_value_parent',
                           'account_dimension_rule', 'dimension_set_member'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
