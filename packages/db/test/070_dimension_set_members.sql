-- A dimension set's ID is the hash of its members, checked when the
-- transaction that wrote a set row or a member commits (0070; #116, LED-2,
-- DIM-1). Each block raises an exception, failing the run, if a guarantee
-- does not hold. Uses its own two organizations; 070b uses what this file
-- leaves behind. As the application role unless a block says otherwise.
--
-- Mutation check: with the two triggers dropped (drop trigger
-- dimension_set_id_checked on dimension_set; drop trigger
-- dimension_set_member_id_checked on dimension_set_member), M1 fails first.

\set org   '''00000000-0000-0000-0000-000000007000'''
\set org2  '''00000000-0000-0000-0000-000000007100'''
\set d1    '''00000000-0000-0000-0000-000000007011'''
\set d2    '''00000000-0000-0000-0000-000000007012'''
\set v1    '''00000000-0000-0000-0000-000000007021'''
\set v2    '''00000000-0000-0000-0000-000000007022'''
\set v1b   '''00000000-0000-0000-0000-000000007023'''

insert into organization (id, name, reporting_currency) values (:org, 'Set Org', 'USD'), (:org2, 'Other Set Org', 'USD');
insert into dimension (id, org_id, code, name) values (:d1, :org, 'DEPT', 'Department'), (:d2, :org, 'FUND', 'Fund');
insert into dimension_value (id, org_id, dimension_id, code, name) values
  (:v1, :org, :d1, 'SALES', 'Sales'), (:v1b, :org, :d1, 'OPS', 'Operations'), (:v2, :org, :d2, 'GRANT', 'Grant');
grant flexy_app to current_user;

-- The ID of a set, as dimensionSetId() in packages/ledger gives it. Written
-- out here, apart from the trigger, so the two are checked against each other
-- and against the engine's own IDs (dimension-set-ids.test.ts).
create function pg_temp.set_id(variadic pairs text[]) returns char(64) language sql as $$
  select encode(sha256(convert_to(array_to_string(pairs, ';'), 'UTF8')), 'hex')::char(64);
$$;
create function pg_temp.s1() returns char(64) language sql as $$
  select pg_temp.set_id('00000000-0000-0000-0000-000000007011=00000000-0000-0000-0000-000000007021');
$$;
create function pg_temp.s12() returns char(64) language sql as $$
  select pg_temp.set_id('00000000-0000-0000-0000-000000007011=00000000-0000-0000-0000-000000007021',
                        '00000000-0000-0000-0000-000000007012=00000000-0000-0000-0000-000000007022');
$$;
create function pg_temp.empty_set() returns char(64) language sql as $$ select pg_temp.set_id(variadic array[]::text[]); $$;

-- Helper: run statements that must be refused once the deferred checks run.
-- SET CONSTRAINTS ALL IMMEDIATE runs them as COMMIT would, inside a block
-- that can catch the error. What the statements wrote is rolled back.
create function pg_temp.must_mismatch(what text, variadic stmts text[]) returns void language plpgsql as $$
declare
  stmt text;
begin
  begin
    foreach stmt in array stmts loop
      execute stmt;
    end loop;
    set constraints all immediate;
  exception when others then
    set constraints all deferred;
    if sqlerrm like 'DIMENSION_SET_MISMATCH: %' then return; end if;
    raise exception 'FAILED %: wrong error: %', what, sqlerrm;
  end;
  raise exception 'FAILED %: accepted', what;
end;
$$;

-- M0. Two sets as the engine writes them, each with its members in one
-- transaction: the empty set, and the set {DEPT = Sales}.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007000', true);
insert into dimension_set (id, org_id) values (pg_temp.empty_set(), :org), (pg_temp.s1(), :org);
insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values (:org, pg_temp.s1(), :d1, :v1);
commit;
do $$
begin
  if (select count(*) from dimension_set where org_id = '00000000-0000-0000-0000-000000007000') <> 2 then
    raise exception 'FAILED M0: a new set with its members in one transaction did not commit';
  end if;
end;
$$;

-- M1. A member added to a set from an earlier transaction is refused at
-- COMMIT itself. The commit fails, so psql is told not to stop for it; the
-- block after it checks that the member isn't there.
begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007000', true);
insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values (:org, pg_temp.s1(), :d2, :v2);
\echo 'M1: the DIMENSION_SET_MISMATCH error on the next line is the refusal this test expects'
\set ON_ERROR_STOP off
commit;
\set ON_ERROR_STOP on
do $$
begin
  if (select count(*) from dimension_set_member where org_id = '00000000-0000-0000-0000-000000007000') <> 1 then
    raise exception 'FAILED M1: a member was added to a dimension set committed earlier';
  end if;
end;
$$;

begin;
set local role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-000000007000', true);

-- M2. The same, seen through SET CONSTRAINTS; and the empty set takes no member.
select pg_temp.must_mismatch('M2 (a member added to an existing set)',
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', pg_temp.s1(), '00000000-0000-0000-0000-000000007012', '00000000-0000-0000-0000-000000007022')$q$);
select pg_temp.must_mismatch('M2 (a member added to the empty set)',
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', pg_temp.empty_set(), '00000000-0000-0000-0000-000000007011', '00000000-0000-0000-0000-000000007021')$q$);

-- M3. A new set row must come with exactly its members.
select pg_temp.must_mismatch('M3 (a made-up set ID with no members)',
  $q$insert into dimension_set (id, org_id) values (repeat('7', 64), '00000000-0000-0000-0000-000000007000')$q$);
select pg_temp.must_mismatch('M3 (a real set ID with no members)',
  $q$insert into dimension_set (id, org_id) values (pg_temp.s12(), '00000000-0000-0000-0000-000000007000')$q$);
select pg_temp.must_mismatch('M3 (a set with one of its two members)',
  $q$insert into dimension_set (id, org_id) values (pg_temp.s12(), '00000000-0000-0000-0000-000000007000')$q$,
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', pg_temp.s12(), '00000000-0000-0000-0000-000000007011', '00000000-0000-0000-0000-000000007021')$q$);
select pg_temp.must_mismatch('M3 (a set with another value for one dimension)',
  $q$insert into dimension_set (id, org_id) values (pg_temp.s12(), '00000000-0000-0000-0000-000000007000')$q$,
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', pg_temp.s12(), '00000000-0000-0000-0000-000000007011', '00000000-0000-0000-0000-000000007023'), ('00000000-0000-0000-0000-000000007000', pg_temp.s12(), '00000000-0000-0000-0000-000000007012', '00000000-0000-0000-0000-000000007022')$q$);
select pg_temp.must_mismatch('M3 (a made-up set ID with a member)',
  $q$insert into dimension_set (id, org_id) values (repeat('7', 64), '00000000-0000-0000-0000-000000007000')$q$,
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', repeat('7', 64), '00000000-0000-0000-0000-000000007011', '00000000-0000-0000-0000-000000007021')$q$);

-- M4. Running the checks early doesn't use them up: a member added after
-- SET CONSTRAINTS ALL IMMEDIATE is refused by its own statement.
set constraints all immediate;
do $$
begin
  insert into dimension_set_member (org_id, set_id, dimension_id, value_id)
    values ('00000000-0000-0000-0000-000000007000', pg_temp.s1(), '00000000-0000-0000-0000-000000007012', '00000000-0000-0000-0000-000000007022');
  raise exception 'NOT REFUSED';
exception when others then
  if sqlerrm not like 'DIMENSION_SET_MISMATCH: %' then
    raise exception 'FAILED M4: a member added after SET CONSTRAINTS ALL IMMEDIATE: %', sqlerrm;
  end if;
end;
$$;
set constraints all deferred;

-- M5. The check reads the set's real members whatever organization the
-- session names by then. Row-level security would otherwise hide them: the
-- empty set with a member added would look empty, and pass.
do $$
begin
  begin
    insert into dimension_set_member (org_id, set_id, dimension_id, value_id)
      values ('00000000-0000-0000-0000-000000007000', pg_temp.empty_set(), '00000000-0000-0000-0000-000000007011', '00000000-0000-0000-0000-000000007021');
    perform set_config('app.org_id', '00000000-0000-0000-0000-000000007100', true);
    set constraints all immediate;
  exception when others then
    perform set_config('app.org_id', '00000000-0000-0000-0000-000000007000', true);
    set constraints all deferred;
    if sqlerrm like 'DIMENSION_SET_MISMATCH: %' then return; end if;
    raise exception 'FAILED M5: wrong error: %', sqlerrm;
  end;
  raise exception 'FAILED M5: a member added to the empty set passed once the session named another organization';
end;
$$;

-- M6. Members still can't be updated, deleted or truncated (0001, 0015).
do $$
declare
  stmt text;
begin
  foreach stmt in array array[
    $q$update dimension_set_member set value_id = '00000000-0000-0000-0000-000000007023' where org_id = '00000000-0000-0000-0000-000000007000'$q$,
    $q$delete from dimension_set_member where org_id = '00000000-0000-0000-0000-000000007000'$q$,
    $q$truncate dimension_set_member$q$,
    $q$update dimension_set set id = repeat('7', 64) where org_id = '00000000-0000-0000-0000-000000007000'$q$,
    $q$delete from dimension_set where org_id = '00000000-0000-0000-0000-000000007000'$q$
  ] loop
    begin
      execute stmt;
      raise exception 'NOT REFUSED';
    exception when others then
      if sqlerrm = 'NOT REFUSED' then raise exception 'FAILED M6: accepted: %', stmt; end if;
    end;
  end loop;
end;
$$;

-- M7. A set of two dimensions, its members written in the other order than
-- the hash sorts them, with its set row, in this one transaction: accepted.
insert into dimension_set (id, org_id) values (pg_temp.s12(), :org);
insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values (:org, pg_temp.s12(), :d2, :v2);
insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values (:org, pg_temp.s12(), :d1, :v1);
commit;

do $$
begin
  if (select count(*) from dimension_set_member where org_id = '00000000-0000-0000-0000-000000007000') <> 3
     or (select count(*) from dimension_set where org_id = '00000000-0000-0000-0000-000000007000') <> 3 then
    raise exception 'FAILED M7: expected three sets and three members, found % and %',
      (select count(*) from dimension_set where org_id = '00000000-0000-0000-0000-000000007000'),
      (select count(*) from dimension_set_member where org_id = '00000000-0000-0000-0000-000000007000');
  end if;
end;
$$;

-- M8. The owner is held to it too: a repair script can't add a member either.
select pg_temp.must_mismatch('M8 (the owner adds a member to an existing set)',
  $q$insert into dimension_set_member (org_id, set_id, dimension_id, value_id) values ('00000000-0000-0000-0000-000000007000', pg_temp.s1(), '00000000-0000-0000-0000-000000007012', '00000000-0000-0000-0000-000000007022')$q$);

\echo 'dimension set members: checked'
