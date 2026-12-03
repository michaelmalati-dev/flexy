-- 0010_tax_returns.sql
-- Tax returns (LED-16). Filing stores the figures as filed and locks the
-- return's entries: an entry belongs to one return, once, enforced by a
-- unique key. A filed return never reopens; only its status moves, from
-- filed to paid, when the remittance is released.

begin;

create table tax_return (
  id                      uuid primary key,
  org_id                  uuid not null references organization(id),
  entity_id               uuid not null references entity(id),
  authorities             text[] not null,
  period_from             date not null,
  period_to               date not null check (period_to >= period_from),
  status                  text not null check (status in ('filed', 'paid')),
  amount_due              bigint not null,
  figures                 jsonb not null,
  filed_by                uuid not null references principal(id),
  filed_on                date not null,
  reference               text,
  remittance_posting_id   uuid references posting(id),
  check ((status = 'paid') = (remittance_posting_id is not null))
);

create table tax_return_entry (
  entry_id   uuid primary key references tax_entry(id),
  return_id  uuid not null references tax_return(id),
  org_id     uuid not null references organization(id)
);
create index tax_return_entry_return on tax_return_entry (return_id);

-- Only the status and the remittance move, and only from filed to paid.
create function tax_return_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'APPEND_ONLY: a filed tax return is never removed'; end if;
  if old.status = 'paid' or new.status <> 'paid'
     or (new.id, new.org_id, new.entity_id, new.authorities, new.period_from, new.period_to, new.amount_due, new.figures, new.filed_by, new.filed_on, new.reference)
        is distinct from (old.id, old.org_id, old.entity_id, old.authorities, old.period_from, old.period_to, old.amount_due, old.figures, old.filed_by, old.filed_on, old.reference) then
    raise exception 'APPEND_ONLY: a filed tax return only moves from filed to paid';
  end if;
  return new;
end;
$$;
create trigger tax_return_guard before update or delete on tax_return for each row execute function tax_return_guard();
create trigger tax_return_entry_append_only before update or delete on tax_return_entry
  for each row execute function refuse_change();

grant select, insert on tax_return, tax_return_entry to flexy_app;
grant update (status, remittance_posting_id) on tax_return to flexy_app;

do $$
declare t text;
begin
  foreach t in array array['tax_return', 'tax_return_entry'] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy org_isolation on %I to flexy_app
         using (org_id = current_setting(''app.org_id'', true)::uuid)
         with check (org_id = current_setting(''app.org_id'', true)::uuid)', t);
  end loop;
end;
$$;

commit;
