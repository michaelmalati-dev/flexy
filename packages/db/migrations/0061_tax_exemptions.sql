-- 0061_tax_exemptions.sql
-- Tax exemptions and an account's default tax code (DOC-22, LED-16;
-- documents design, "Tax codes" and "Tax on documents").
--
-- 1. tax_exemption: a party's exemption from one authority's tax: its
--    certificate number and the days it is in force. One exemption of a
--    party from an authority is in force on any day, and its party and
--    authority never change (trigger). One that lapses the day before it
--    starts was withdrawn: it was never in force. An exemption is never
--    removed.
-- 2. tax_entry.exemption_id: the exemption that kept a component's tax off a
--    sale. Such an entry is exempt and carries no tax; it reports its base to
--    the component's authority. The certificate may be for that authority or
--    one above it that files for it: the application decides which it covers,
--    as it decides which registration does. Written with the entry and never
--    changed (tax_entry is append-only).
-- 3. account.default_tax_code: new document lines on the account start from
--    this code when neither the item nor the party gives one.
--
-- Nothing that exists changes: there are no exemptions yet, no entry names
-- one, and no account has a default tax code.

begin;

create table tax_exemption (
  id                  uuid primary key,
  org_id              uuid not null references organization(id),
  party_id            uuid not null,
  authority           text not null,
  certificate_number  text not null check (btrim(certificate_number) <> ''),
  valid_from          date not null,
  valid_to            date,
  version             integer not null default 1 check (version > 0),
  unique (org_id, id),
  foreign key (org_id, party_id) references party (org_id, id),
  foreign key (org_id, authority) references tax_authority (org_id, code),
  -- Lapsing the day before it starts withdraws it.
  check (valid_to is null or valid_to >= valid_from - 1)
);
create index tax_exemption_party_authority on tax_exemption (org_id, party_id, authority);

-- The search path is pinned so a temp table named "tax_exemption" can't stand in for the real one.
create function tax_exemption_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'UPDATE' and (new.id, new.org_id, new.party_id, new.authority) is distinct from (old.id, old.org_id, old.party_id, old.authority) then
    raise exception 'TAX_EXEMPTION_INVALID: an exemption''s party and authority never change';
  end if;
  -- Two exemptions of one party from one authority are written one at a time, so neither misses the other.
  perform pg_advisory_xact_lock(hashtextextended('flexy:tax_exemption:' || new.party_id::text || ':' || new.authority, 0));
  -- One in force on any day. A withdrawn one, which lapses before it starts, is in force on none.
  if (new.valid_to is null or new.valid_to >= new.valid_from) and exists (
       select 1 from public.tax_exemption x
        where x.org_id = new.org_id and x.party_id = new.party_id and x.authority = new.authority and x.id <> new.id
          and (x.valid_to is null or x.valid_to >= x.valid_from)
          and x.valid_from <= coalesce(new.valid_to, 'infinity'::date) and new.valid_from <= coalesce(x.valid_to, 'infinity'::date)) then
    raise exception 'TAX_EXEMPTION_OVERLAP: the party is already exempt from % on one of those days', new.authority;
  end if;
  return new;
end;
$$;
create trigger tax_exemption_guard before insert or update on tax_exemption
  for each row execute function tax_exemption_guard();
create trigger tax_exemption_no_delete before delete on tax_exemption
  for each row execute function refuse_change();
create trigger tax_exemption_no_truncate before truncate on tax_exemption
  for each statement execute function refuse_change();

grant select, insert on tax_exemption to flexy_app;
grant update (certificate_number, valid_from, valid_to, version) on tax_exemption to flexy_app;

alter table tax_exemption enable row level security;
create policy org_isolation on tax_exemption to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

alter table tax_entry add column exemption_id uuid;
alter table tax_entry add constraint tax_entry_exemption_fk foreign key (org_id, exemption_id) references tax_exemption (org_id, id);
alter table tax_entry add constraint tax_entry_exemption_exempt check (exemption_id is null or (kind = 'exempt' and tax = 0));

alter table account add column default_tax_code text;
alter table account add constraint account_default_tax_code_fk foreign key (org_id, default_tax_code) references tax_code (org_id, code);

commit;
