-- QA round 4, L-7: a transaction running for a client login (app.desk_scope
-- set to the client's company) could read every session and the sign-in log,
-- and change logins, the security rules and the shared ticket counter. Only
-- the API's own code runs SQL, so none of this was reachable through it, but
-- the database should refuse it as it does for the ticket tables.
--
-- Sign-in, sessions, the security rules and logins are handled outside any
-- scope (app.desk_scope unset) or as the team ('staff'). A client scope now
-- sees no sessions, sign-in log or security rules, and changes none of them;
-- it still reads logins (decision: the client's People screen and the ticket
-- names need them) but can't add or change one. The shared ticket number is
-- taken as the team (tickets.ts switches the scope for that one statement).

begin;

do $$
declare
  t text;
begin
  foreach t in array array['desk_session', 'desk_sign_in_log', 'desk_security_policy', 'desk_ticket_counter'] loop
    execute format(
      'create policy desk_not_client on %I as restrictive to flexy_app
         using (coalesce(current_setting(''app.desk_scope'', true), '''') in ('''', ''staff''))
         with check (coalesce(current_setting(''app.desk_scope'', true), '''') in ('''', ''staff''))', t);
  end loop;
end;
$$;

create policy desk_not_client_insert on desk_user as restrictive for insert to flexy_app
  with check (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff'));
create policy desk_not_client_update on desk_user as restrictive for update to flexy_app
  using (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff'))
  with check (coalesce(current_setting('app.desk_scope', true), '') in ('', 'staff'));

commit;
