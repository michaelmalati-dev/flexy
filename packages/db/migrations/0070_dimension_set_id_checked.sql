-- 0070_dimension_set_id_checked.sql
-- A dimension set's ID is the hash of its members, and the database now
-- holds it to that (#116; LED-2, DIM-1).
--
-- A set's ID is the SHA-256 of its "dimensionId=valueId" pairs, sorted by
-- dimension ID and joined with ";" (docs/hash-spec.md). A journal's hash
-- covers each line's set ID, not the members stored under it. Members can't
-- be updated or deleted (0001, 0015), but flexy_app may insert them, so it
-- could add a member to a set that posted lines already use. Every such line
-- then read back with one more dimension value, and its hash still matched.
--
-- The check: a deferred constraint trigger on dimension_set and on
-- dimension_set_member. When a transaction that inserted a set row or a
-- member commits, the trigger recomputes that set's ID from the members then
-- stored and refuses the commit if it differs. So:
--   * a new set and all its members go in together, in one transaction;
--   * a member added to a set from an earlier transaction changes the hash,
--     and is refused;
--   * a set row with a made-up ID, or without its members, is refused.
-- SET CONSTRAINTS ... IMMEDIATE only runs the check sooner: a row inserted
-- after it is checked again.
--
-- The function runs with its owner's rights (security definer), as 0022's
-- chain triggers do, because it must read every member of the set. As
-- flexy_app it would read through row-level security, and a transaction that
-- changed app.org_id before commit would hide the members from the check: the
-- empty set with a member added would then look empty, and pass. It reads
-- only the one set its row names, in that row's organization, and tells the
-- caller nothing but that set's ID.
--
-- Sets already stored are checked once, here, with both tables locked
-- against writers so that none slips in between the check and the trigger.
-- If any set's ID isn't the hash of its members, this migration stops and
-- changes nothing; docs/foreign-keys.md says what to do then.

begin;

lock table dimension_set, dimension_set_member in share mode;

do $$
declare
  bad text;
begin
  select string_agg(x.org_id::text || '/' || x.id, ', ' order by x.org_id::text, x.id) into bad
    from (select s.org_id, s.id,
                 encode(sha256(convert_to(coalesce(string_agg(m.dimension_id::text || '=' || m.value_id::text, ';'
                                                              order by m.dimension_id::text collate "C"), ''), 'UTF8')), 'hex') as expected
            from public.dimension_set s
            left join public.dimension_set_member m on m.org_id = s.org_id and m.set_id = s.id
           group by s.org_id, s.id) x
   where x.expected <> x.id;
  if bad is not null then
    raise exception 'Dimension sets whose ID is not the hash of their members (organization/set): %', bad;
  end if;
end;
$$;

create function check_dimension_set_id() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  v_set char(64);
  v_expected text;
begin
  if tg_table_name = 'dimension_set_member' then
    v_set := new.set_id;
  else
    v_set := new.id;
  end if;
  select encode(sha256(convert_to(coalesce(string_agg(m.dimension_id::text || '=' || m.value_id::text, ';'
                                                      order by m.dimension_id::text collate "C"), ''), 'UTF8')), 'hex')
    into v_expected
    from public.dimension_set_member m
   where m.org_id = new.org_id and m.set_id = v_set;
  if v_expected is distinct from v_set::text then
    raise exception 'DIMENSION_SET_MISMATCH: dimension set % is not the hash of its members; a set and all its members are written in one transaction, and none is added later', v_set
      using errcode = 'P0001';
  end if;
  return null;
end;
$$;

create constraint trigger dimension_set_id_checked after insert on dimension_set
  deferrable initially deferred for each row execute function check_dimension_set_id();
create constraint trigger dimension_set_member_id_checked after insert on dimension_set_member
  deferrable initially deferred for each row execute function check_dimension_set_id();

commit;
