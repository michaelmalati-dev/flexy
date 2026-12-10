-- Taper Desk expenses: who spent the money and how, for each expense document.
-- An expense paid with the person's own money is a ledger expense claim (owed
-- back to them on the employee claims account). An expense on the company card
-- is a ledger purchase invoice from the "Company card" party, owed on the card
-- account and never paid back to a person. The ledger documents hold the
-- amounts and the postings; this row says whose expense it is, how it was paid,
-- and the receipt it has. Only the receipt changes after it is added.
-- Team only, same app.desk_scope policy as the rest of Desk.

begin;

create table desk_expense (
  org_id       uuid not null references organization(id),
  document_id  uuid not null,
  spender_id   uuid not null,
  paid_with    text not null check (paid_with in ('card', 'own')),
  receipt      text check (receipt is null or (btrim(receipt) <> '' and char_length(receipt) <= 300)),
  created_by   uuid not null,
  created_at   timestamptz not null default now(),
  primary key (org_id, document_id),
  foreign key (org_id, document_id) references document (org_id, id),
  foreign key (spender_id, org_id) references desk_user (id, org_id),
  foreign key (created_by, org_id) references desk_user (id, org_id)
);
create index desk_expense_spender on desk_expense (org_id, spender_id);

create function desk_expense_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.desk_user where id = new.spender_id and org_id = new.org_id and kind = 'staff')
       or not exists (select 1 from public.desk_user where id = new.created_by and org_id = new.org_id and kind = 'staff') then
      raise exception 'DESK_SCOPE: expenses belong to team logins' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if new.spender_id is distinct from old.spender_id or new.paid_with is distinct from old.paid_with or new.created_by is distinct from old.created_by
     or new.created_at is distinct from old.created_at or new.document_id is distinct from old.document_id then
    raise exception 'APPEND_ONLY: only an expense''s receipt changes' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
create trigger desk_expense_guard before insert or update on desk_expense for each row execute function desk_expense_guard();
create trigger desk_expense_no_delete before delete on desk_expense for each row execute function refuse_change();
create trigger desk_expense_no_truncate before truncate on desk_expense for each statement execute function refuse_change();

grant select, insert on desk_expense to flexy_app;
grant update (receipt) on desk_expense to flexy_app;

alter table desk_expense enable row level security;
create policy org_isolation on desk_expense to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid) with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_expense as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff') with check (current_setting('app.desk_scope', true) = 'staff');

commit;
