-- Change request B1: an hourly rate per client.
--
--   desk_client_rate  the dated history of hourly rates. A row with a party is
--                     that customer's rate; a row with no party is the default
--                     for customers without one ($120 an hour until someone
--                     sets another). A rate starts when it is set and never
--                     changes: a new rate is a new row, as mileage rates are
--                     (decision 32). An entry's value is worked out when it is
--                     read, from the rate in force when the entry was logged
--                     (its created_at), so hours already logged keep the rate
--                     they had. effective_from is the company day it was set.
--
-- Team only: the restrictive app.desk_scope policy shows a client session
-- nothing, so a client login never sees a rate.

begin;

create table desk_client_rate (
  id                   uuid primary key,
  org_id               uuid not null references organization(id),
  -- Breaks ties between two rates set at the same moment: the later one wins.
  seq                  bigint generated always as identity,
  party_id             uuid,
  rate_minor_per_hour  integer not null check (rate_minor_per_hour between 1 and 100000),
  currency             char(3) not null check (currency ~ '^[A-Z]{3}$'),
  effective_from       date not null,
  set_by               uuid not null,
  created_at           timestamptz not null default now(),
  foreign key (party_id, org_id) references party (id, org_id),
  foreign key (set_by, org_id) references desk_user (id, org_id)
);
create index desk_client_rate_lookup on desk_client_rate (org_id, party_id, created_at desc, seq desc);

create trigger desk_client_rate_append_only before update or delete on desk_client_rate
  for each row execute function refuse_change();
create trigger desk_client_rate_no_truncate before truncate on desk_client_rate
  for each statement execute function refuse_change();

grant select, insert on desk_client_rate to flexy_app;
alter table desk_client_rate enable row level security;
create policy org_isolation on desk_client_rate to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_client_rate as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
