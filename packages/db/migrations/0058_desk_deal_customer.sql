-- Taper Desk CRM: a won deal names the customer it became (decision 28 in the
-- status doc). The link is set in the same update that marks the deal won,
-- because a won deal takes no later changes (desk_deal_guard). Only a won deal
-- names a customer, and the customer is a party in the same organization.

begin;

alter table desk_deal add column party_id uuid;
alter table desk_deal add constraint desk_deal_party_fk foreign key (party_id, org_id) references party (id, org_id);
alter table desk_deal add constraint desk_deal_party_won check (party_id is null or stage = 'won');
grant update (party_id) on desk_deal to flexy_app;

commit;
