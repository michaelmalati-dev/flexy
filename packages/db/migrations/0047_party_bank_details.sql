-- 0047_party_bank_details.sql
-- A party's payment details (CTL-7; documents design, "Parties"): the bank
-- account it is paid into and its remittance address, as dated versions that
-- never change. A change is a request. Anyone in the organization may ask;
-- a different person decides, never an AI agent (AI-4). An approval records
-- the call-back to a phone number the party had on file before the request
-- (who called, when, which number) and any second factor the approver used
-- (DOC-9). While a request waits, the party is on payment hold; the engine
-- reads that from this table under the commit's locks.
--
-- What the database holds to, whoever writes:
--   * A request starts waiting, is decided once, and what it asked never
--     changes. It is never removed. One request waits per party at a time.
--   * A decision names a person (read from principal, under a pinned search
--     path). An approval names a call-back made by a person between the
--     request and the decision, to a number the request recorded as on file.
--     Neither the approver nor the caller is whoever asked, or the person an
--     asking agent belongs to, or whoever put that number on file (the
--     request notes who did, from the party's audit entries). A rejection
--     says why.
--   * A version is never changed or removed. Each comes from its own approved
--     request, as decided (party, approver, moment, the version it replaced),
--     and follows the party's last one: version 1, then 2, with no gaps.
--
-- The details are kept in full on the request; reads for display mask them.

begin;

create table bank_details_request (
  id                 uuid primary key,
  org_id             uuid not null references organization(id),
  party_id           uuid not null,
  -- What was asked, in full: the bank account, the remittance address, or both.
  details            jsonb not null check (jsonb_typeof(details) = 'object' and details <> '{}'::jsonb),
  -- The version in effect when it was asked; 0 when the party had none.
  base_version       integer not null check (base_version >= 0),
  reason             text check (btrim(reason) <> ''),
  -- The captured document whose bank details differ from the party's record (BNK-5). The
  -- engine's stores can't see documents, so this is a note, not a key.
  document_id        uuid,
  proposed_by        uuid not null,
  proposed_at        timestamptz not null,
  -- The numbers the party had on file when it was asked, and who put each there when on record:
  -- [{"contactId": ..., "phone": ..., "recordedBy": ..., "recordedAt": ...}].
  phones_on_file     jsonb not null check (jsonb_typeof(phones_on_file) = 'array'),
  state              text not null check (state in ('waiting', 'approved', 'rejected')),
  decided_by         uuid,
  decided_at         timestamptz,
  decision_reason    text check (btrim(decision_reason) <> ''),
  called_by          uuid,
  called_at          timestamptz,
  called_phone       text,
  called_contact_id  uuid,
  second_factor      jsonb check (jsonb_typeof(second_factor) = 'object'),
  constraint bank_details_request_party_fk       foreign key (org_id, party_id)    references party (org_id, id),
  constraint bank_details_request_proposed_by_fk foreign key (org_id, proposed_by) references principal (org_id, id),
  constraint bank_details_request_decided_by_fk  foreign key (org_id, decided_by)  references principal (org_id, id),
  constraint bank_details_request_called_by_fk   foreign key (org_id, called_by)   references principal (org_id, id),
  -- What a version names of its request.
  constraint bank_details_request_decision_uq unique (org_id, id, party_id, state, decided_by, decided_at, base_version),
  constraint bank_details_request_decided check ((state = 'waiting') = (decided_by is null) and (state = 'waiting') = (decided_at is null)),
  constraint bank_details_request_decided_after check (decided_at >= proposed_at),
  constraint bank_details_request_call_back check (
    (state = 'approved') = (called_by is not null) and (state = 'approved') = (called_at is not null)
    and (state = 'approved') = (called_phone is not null) and (state = 'approved') = (called_contact_id is not null)),
  constraint bank_details_request_called_between check (called_at between proposed_at and decided_at),
  constraint bank_details_request_number_on_file check (called_phone is null
    or phones_on_file @> jsonb_build_array(jsonb_build_object('contactId', called_contact_id, 'phone', called_phone))),
  -- Whoever asked may withdraw (reject) the request, but never approves it or makes the call.
  constraint bank_details_request_two_people check (state <> 'approved' or (decided_by <> proposed_by and called_by <> proposed_by)),
  constraint bank_details_request_second_factor check (state = 'approved' or second_factor is null),
  constraint bank_details_request_rejection_reason check (state <> 'rejected' or decision_reason is not null)
);

create unique index bank_details_request_one_waiting on bank_details_request (org_id, party_id) where state = 'waiting';

-- A request reads its party's audit entries, to note who put each number on file.
create index audit_log_by_target on audit_log (org_id, target_type, target_id);

create table party_bank_details (
  org_id            uuid not null references organization(id),
  party_id          uuid not null,
  version           integer not null check (version >= 1),
  -- The version it replaces: 0 for a party's first.
  base_version      integer not null,
  previous_version  integer generated always as (nullif(base_version, 0)) stored,
  request_id        uuid not null,
  request_state     text not null default 'approved' check (request_state = 'approved'),
  approved_by       uuid not null,
  effective_from    timestamptz not null,
  primary key (party_id, version),
  constraint party_bank_details_next check (base_version = version - 1),
  constraint party_bank_details_version_uq unique (org_id, party_id, version),
  constraint party_bank_details_request_uq unique (org_id, request_id),
  constraint party_bank_details_party_fk foreign key (org_id, party_id) references party (org_id, id),
  -- No gaps: the version it replaces exists.
  constraint party_bank_details_previous_fk foreign key (org_id, party_id, previous_version)
    references party_bank_details (org_id, party_id, version),
  -- Its own approved request, as decided: the party, the approver, the moment and the version replaced.
  constraint party_bank_details_request_fk foreign key (org_id, request_id, party_id, request_state, approved_by, effective_from, base_version)
    references bank_details_request (org_id, id, party_id, state, decided_by, decided_at, base_version)
);

-- A request starts waiting and is decided once by a person; what it asked never changes.
-- The search path is pinned and principal is read as public.principal, so a temp table
-- can't stand in for it (see 047b).
create function bank_details_request_guard() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
declare
  decider_kind text;
  caller_kind text;
  asker_owner uuid;
  recorder text;
begin
  if tg_op = 'DELETE' then
    raise exception 'APPEND_ONLY: a bank-detail change request is never removed' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' then
    if new.state <> 'waiting' then
      raise exception 'BANK_REQUEST_STATE: a bank-detail change request starts waiting' using errcode = 'P0001';
    end if;
    return new;
  end if;
  if old.state <> 'waiting' or new.state = 'waiting'
     or (new.id, new.org_id, new.party_id, new.details, new.base_version, new.reason, new.document_id, new.proposed_by, new.proposed_at, new.phones_on_file)
        is distinct from (old.id, old.org_id, old.party_id, old.details, old.base_version, old.reason, old.document_id, old.proposed_by, old.proposed_at, old.phones_on_file) then
    raise exception 'APPEND_ONLY: a bank-detail change request is decided once, and what it asked never changes' using errcode = 'P0001';
  end if;
  select p.kind into decider_kind from public.principal p where p.org_id = new.org_id and p.id = new.decided_by;
  if decider_kind is distinct from 'person' then
    raise exception 'NOT_A_PERSON: only a person decides a change to bank details' using errcode = 'P0001';
  end if;
  -- An approval with no call-back at all is refused by bank_details_request_call_back.
  if new.state = 'approved' and new.called_by is not null then
    select p.kind into caller_kind from public.principal p where p.org_id = new.org_id and p.id = new.called_by;
    if caller_kind is distinct from 'person' then
      raise exception 'NOT_A_PERSON: a person makes the call-back' using errcode = 'P0001';
    end if;
    select p.owner_principal_id into asker_owner from public.principal p where p.org_id = new.org_id and p.id = new.proposed_by;
    if new.decided_by = asker_owner or new.called_by = asker_owner then
      raise exception 'SELF_APPROVAL: the person an asking agent belongs to neither approves the change nor makes the call-back' using errcode = 'P0001';
    end if;
    -- A call to a number you chose proves nothing: whoever put it on file neither approves nor calls.
    select lower(n.phone ->> 'recordedBy') into recorder
      from jsonb_array_elements(new.phones_on_file) as n(phone)
     where n.phone ->> 'contactId' = new.called_contact_id::text and n.phone ->> 'phone' = new.called_phone
     limit 1;
    -- (A number not on file at all is refused by bank_details_request_number_on_file.)
    if found and recorder is null then
      raise exception 'CALL_BACK_NUMBER_NOT_ON_FILE: nobody is on record as putting the number called on file' using errcode = 'P0001';
    end if;
    if recorder in (new.decided_by::text, new.called_by::text) then
      raise exception 'SELF_APPROVAL: whoever put the number called on file neither approves the change nor makes the call-back' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger bank_details_request_guard before insert or update or delete on bank_details_request
  for each row execute function bank_details_request_guard();
create trigger bank_details_request_no_truncate before truncate on bank_details_request
  for each statement execute function refuse_change();
create trigger party_bank_details_append_only before update or delete on party_bank_details
  for each row execute function refuse_change();
create trigger party_bank_details_no_truncate before truncate on party_bank_details
  for each statement execute function refuse_change();

grant select, insert on bank_details_request, party_bank_details to flexy_app;
grant update (state, decided_by, decided_at, decision_reason, called_by, called_at, called_phone, called_contact_id, second_factor)
  on bank_details_request to flexy_app;

alter table bank_details_request enable row level security;
create policy org_isolation on bank_details_request to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
alter table party_bank_details enable row level security;
create policy org_isolation on party_bank_details to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);

commit;
