-- 0027_party_contacts_addresses.sql
-- Contact people, addresses and default recipients on a party (DOC-25).
-- They are written only by party.create and party.update, which replace a
-- party's rows together and leave an audit entry with the old and new values
-- (CTL-6), so the application role may delete them, as it may party_role.
-- The addresses a document was issued with are copies inside
-- document_version.header, which never changes; nothing here points at them.

begin;

-- Lets the tables below name a party together with its organization, so a
-- contact or address can never hang off another organization's party.
alter table party add constraint party_id_org_key unique (id, org_id);

create table party_contact (
  party_id  uuid not null,
  id        uuid not null,
  org_id    uuid not null references organization(id),
  position  integer not null check (position >= 0),
  name      text not null check (btrim(name) <> ''),
  email     text check (email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  phone     text,
  roles     text[] not null default '{}'
            check (roles <@ array['primary', 'billing', 'purchasing', 'sales', 'shipping', 'accounting']),
  primary key (party_id, id),
  foreign key (party_id, org_id) references party (id, org_id)
);

create table party_address (
  party_id     uuid not null,
  id           uuid not null,
  org_id       uuid not null references organization(id),
  position     integer not null check (position >= 0),
  kind         text not null check (kind in ('billing', 'shipping')),
  label        text,
  lines        text[] not null check (cardinality(lines) between 1 and 4),
  city         text,
  region       text,
  postal_code  text,
  -- ISO 3166-1 alpha-2. The command checks it against the list.
  country      char(2) not null check (country ~ '^[A-Z]{2}$'),
  is_default   boolean not null default false,
  primary key (party_id, id),
  foreign key (party_id, org_id) references party (id, org_id)
);

-- One billing address, and one default shipping address, per party.
create unique index party_address_one_billing on party_address (party_id) where kind = 'billing';
create unique index party_address_one_default_shipping on party_address (party_id) where kind = 'shipping' and is_default;

-- Who receives each kind of document by default (DOC-16), in order.
create table party_default_recipient (
  party_id       uuid not null,
  document_type  text not null
                 check (document_type in ('invoice', 'credit_note', 'quote', 'purchase_order', 'statement', 'remittance_advice')),
  contact_id     uuid not null,
  org_id         uuid not null references organization(id),
  position       integer not null check (position >= 0),
  primary key (party_id, document_type, contact_id),
  -- A recipient is one of the same party's contacts.
  foreign key (party_id, contact_id) references party_contact (party_id, id),
  foreign key (party_id, org_id) references party (id, org_id)
);

grant select, insert, delete on party_contact, party_address, party_default_recipient to flexy_app;

do $$
declare
  t text;
begin
  foreach t in array array['party_contact', 'party_address', 'party_default_recipient'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
