-- QA round 6, R6-01 and open question 1.
--
-- R6-01: a transaction running for a client login (app.desk_scope set to the
-- client's company id) could read every company's logins, password hashes
-- included, and every party, document and journal. No API path did, and every
-- IDOR probe held, but "row security first" means the database is the
-- backstop. Now a client scope reads:
--
--   desk_user    only its own company's client logins. Sign-in (authenticate())
--                runs before any scope is set, so the empty scope still reads
--                every login, as desk_not_client_update (0070) already allows.
--   party        only its own company (and party_role only its own roles: the
--                ticket form checks the company is a customer).
--   document, journal and every other ledger table
--                nothing. The posting engine and the team run with the empty
--                scope or 'staff' and are unchanged.
--
-- Clients still see the name of the team member who replied (the only staff
-- detail they get), so the ticket screens read names through desk_person: a
-- view of id, kind, company and name only, scoped the same way, plus team
-- names. It never carries a password hash, an email or a role.
--
-- Open question 1 (Michael, Dec 12): the access change log is read by owners
-- only, as the API and the Access screen already do. app.desk_user names the
-- login a transaction acts for (set by auth.ts); the log is readable only when
-- that login is an active owner, and a row's actor (by_id) must be that login
-- (or nobody, for setup scripts that act for no login). A staff session can no
-- longer write a row naming someone else as the actor.

begin;

-- ---- logins -------------------------------------------------------------------

create policy desk_client_read on desk_user as restrictive for select to flexy_app
  using (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff')
         or (kind = 'client' and party_id::text = current_setting('app.desk_scope', true)));

-- Names only, for the ticket screens: the team's names and, in a client scope,
-- the own company's. Owned by the migration owner, so it reads past the
-- policy above; it filters by organization and scope itself.
create view desk_person with (security_barrier) as
  select u.id, u.org_id, u.kind, u.party_id, u.name
    from desk_user u
   where u.org_id = nullif(current_setting('app.org_id', true), '')::uuid
     and (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff')
          or u.kind = 'staff'
          or u.party_id::text = current_setting('app.desk_scope', true));
grant select on desk_person to flexy_app;

-- ---- parties ------------------------------------------------------------------

create policy desk_client_read on party as restrictive for select to flexy_app
  using (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff')
         or id::text = current_setting('app.desk_scope', true));
create policy desk_client_read on party_role as restrictive for select to flexy_app
  using (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff')
         or party_id::text = current_setting('app.desk_scope', true));

-- ---- documents, journals and the rest of the ledger ----------------------------

do $$
declare
  t text;
begin
  foreach t in array array[
    'document', 'document_version', 'journal', 'journal_line', 'journal_text', 'posting', 'proposal',
    'balance_cache', 'open_item', 'open_item_due_date', 'settlement', 'tax_entry', 'tax_return',
    'tax_return_carried', 'tax_return_entry', 'tax_return_reported', 'revaluation_position', 'revaluation_run',
    'audit_log', 'audit_chain', 'entity_chain', 'number_sequence', 'reopen_request', 'mileage_rate',
    'party_address', 'party_contact', 'party_bank_details', 'party_default_recipient', 'bank_details_request',
    'principal', 'item'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format(
        'create policy desk_client_read on %I as restrictive for select to flexy_app
           using (coalesce(current_setting(''app.desk_scope'', true), '''') in ('''', ''staff''))', t);
    end if;
  end loop;
end;
$$;

-- ---- ticket checks: a login the scope can't see is refused ----------------------
-- With other companies' logins hidden from a client scope, a lookup of one finds
-- nothing. These checks used to pass on "not found"; now they refuse it, so a
-- client scope still can't write as another company's login.

create or replace function desk_ticket_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  k text;
  p uuid;
begin
  if tg_op = 'INSERT' then
    select kind, party_id into k, p from public.desk_user where id = new.created_by and org_id = new.org_id;
    if k is null and coalesce(current_setting('app.desk_scope', true), '') not in ('', 'staff') then
      raise exception 'DESK_SCOPE: a client login can open tickets only as itself' using errcode = 'P0001';
    end if;
    if k = 'client' and p is distinct from new.party_id then
      raise exception 'DESK_SCOPE: a client login can open tickets only for its own company' using errcode = 'P0001';
    end if;
  end if;
  if new.assignee_id is not null and (tg_op = 'INSERT' or new.assignee_id is distinct from old.assignee_id) then
    if not exists (select 1 from public.desk_user where id = new.assignee_id and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: only a team login can be assigned a ticket' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create or replace function desk_ticket_message_check() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  k text;
  p uuid;
begin
  select kind, party_id into k, p from public.desk_user where id = new.author_id and org_id = new.org_id;
  if k is null and coalesce(current_setting('app.desk_scope', true), '') not in ('', 'staff') then
    raise exception 'DESK_SCOPE: a client login can write only as itself' using errcode = 'P0001';
  end if;
  if k is distinct from 'staff' and new.visibility = 'internal' then
    raise exception 'DESK_SCOPE: only the team writes internal notes' using errcode = 'P0001';
  end if;
  if k = 'client' and p is distinct from new.party_id then
    raise exception 'DESK_SCOPE: a client login can write only on its own company''s tickets' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

-- ---- the access change log: owners read it; the actor is the session's login -----

-- Whether app.desk_user names an active owner of this organization. SECURITY
-- DEFINER so the policy's own lookup isn't filtered by desk_user's policies;
-- it reads one row and returns a yes or no, nothing else.
create function desk_session_is_owner() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select exists (
    select 1 from public.desk_user u
     where u.id = nullif(current_setting('app.desk_user', true), '')::uuid
       and u.org_id = nullif(current_setting('app.org_id', true), '')::uuid
       and u.kind = 'staff' and u.role = 'owner' and u.status = 'active');
$$;
revoke all on function desk_session_is_owner() from public;
grant execute on function desk_session_is_owner() to flexy_app;

create policy desk_owner_read on desk_access_change as restrictive for select to flexy_app
  using (desk_session_is_owner());
create policy desk_actor_is_session on desk_access_change as restrictive for insert to flexy_app
  with check (by_id is not distinct from nullif(current_setting('app.desk_user', true), '')::uuid);

commit;
