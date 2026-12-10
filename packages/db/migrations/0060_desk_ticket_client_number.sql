-- Taper Desk: each client company counts its own tickets (decision 33 in the
-- status doc). A client sees its company's number (#1, #2, ...), so it can't
-- tell how many tickets other companies open. The team keeps the one internal
-- number across all companies, so a number alone still names one ticket for
-- staff (Ideas, Collections and work items link tickets by it), and sees the
-- client's number beside it.
--
-- Tickets opened before this keep their internal number and get client
-- numbers in the order they were opened.

begin;

alter table desk_ticket add column client_number integer;
update desk_ticket t set client_number = x.n
  from (select id, row_number() over (partition by org_id, party_id order by number) as n from desk_ticket) x
 where x.id = t.id;
alter table desk_ticket alter column client_number set not null;
alter table desk_ticket add constraint desk_ticket_client_number_positive check (client_number > 0);
create unique index desk_ticket_client_number_key on desk_ticket (org_id, party_id, client_number);

-- The next client number per company, taken the way desk_ticket_counter takes
-- the internal one: the row is locked by the update that takes a number.
create table desk_ticket_client_counter (
  org_id       uuid not null references organization(id),
  party_id     uuid not null,
  last_number  integer not null check (last_number >= 0),
  primary key (org_id, party_id),
  foreign key (party_id, org_id) references party (id, org_id)
);
insert into desk_ticket_client_counter (org_id, party_id, last_number)
  select org_id, party_id, max(client_number) from desk_ticket group by org_id, party_id;

grant select, insert on desk_ticket_client_counter to flexy_app;
grant update (last_number) on desk_ticket_client_counter to flexy_app;

alter table desk_ticket_client_counter enable row level security;
create policy org_isolation on desk_ticket_client_counter to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
-- A client session reaches only its own company's counter.
create policy desk_scope on desk_ticket_client_counter as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff' or party_id::text = current_setting('app.desk_scope', true))
  with check (current_setting('app.desk_scope', true) = 'staff' or party_id::text = current_setting('app.desk_scope', true));

commit;
