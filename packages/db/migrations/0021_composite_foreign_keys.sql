-- 0021_composite_foreign_keys.sql
-- A row can only reference records of its own organization, and a settlement
-- only open items of its own entity (#23 M2; ENT-1, LED-2).
--
-- Row-level security checks only the row's own org_id, and a foreign-key
-- check ignores row-level security. So with single-column foreign keys a row
-- of organization A could name organization B's account, period, party or
-- open item. The keys below are composite: (org_id, <reference>) points at
-- the parent's (org_id, id), so the parent must be in the same organization.
-- Each replaces the single-column key it covers.
--
-- 0013's triggers already check a new journal's entity, period and layer and
-- a new line's account, party, counterparty and header agreement. Those stay
-- (they give the named errors the tests look for). The keys here are the
-- declarative backstop, and cover what 0013 doesn't: the posting, the poster,
-- the reversed journal, the redactable text, the line's open item, and party_role, open_item and
-- settlement, which had no check at all.
--
-- settlement.entity_id must be the entity of both of its items: the store
-- reads what is open on an item under the settlement entity's lock, so an
-- item of another entity would be read unlocked.
--
-- If a row breaks one of these rules today, adding the key fails and this
-- migration stops: that row needs a person to look at it.
--
-- Needs 0020 (the keys on entity, account and book_layer, and the
-- per-organization dimension_set key the line already points at).

begin;

alter table fiscal_period add constraint fiscal_period_org_id_id_uq unique (org_id, id);
alter table principal     add constraint principal_org_id_id_uq     unique (org_id, id);
alter table party         add constraint party_org_id_id_uq         unique (org_id, id);
alter table posting       add constraint posting_org_id_id_uq       unique (org_id, id);
alter table journal       add constraint journal_org_id_id_uq       unique (org_id, id);
alter table document      add constraint document_org_id_id_uq      unique (org_id, id);
alter table settlement    add constraint settlement_org_id_id_uq    unique (org_id, id);
alter table journal_text  add constraint journal_text_org_digest_uq unique (org_id, digest);
alter table open_item     add constraint open_item_org_id_id_uq     unique (org_id, id);
alter table open_item     add constraint open_item_org_entity_id_uq unique (org_id, entity_id, id);

-- journal
alter table journal
  drop constraint if exists journal_posting_id_fkey,
  drop constraint if exists journal_entity_id_fkey,
  drop constraint if exists journal_book_layer_id_fkey,
  drop constraint if exists journal_period_id_fkey,
  drop constraint if exists journal_posted_by_fkey,
  drop constraint if exists journal_reverses_journal_id_fkey,
  drop constraint if exists journal_description_digest_fkey,
  add constraint journal_description_fk foreign key (org_id, description_digest) references journal_text (org_id, digest),
  add constraint journal_posting_fk    foreign key (org_id, posting_id)          references posting (org_id, id),
  add constraint journal_entity_fk     foreign key (org_id, entity_id)           references entity (org_id, id),
  add constraint journal_layer_fk      foreign key (org_id, book_layer_id)       references book_layer (org_id, id),
  add constraint journal_period_fk     foreign key (org_id, period_id)           references fiscal_period (org_id, id),
  add constraint journal_posted_by_fk  foreign key (org_id, posted_by)           references principal (org_id, id),
  add constraint journal_reverses_fk   foreign key (org_id, reverses_journal_id) references journal (org_id, id);

-- journal_line. Optional references (party, counterparty, open item) are
-- only checked when set.
alter table journal_line
  drop constraint if exists journal_line_journal_id_fkey,
  drop constraint if exists journal_line_entity_id_fkey,
  drop constraint if exists journal_line_book_layer_id_fkey,
  drop constraint if exists journal_line_period_id_fkey,
  drop constraint if exists journal_line_account_id_fkey,
  drop constraint if exists journal_line_party_id_fkey,
  drop constraint if exists journal_line_counterparty_entity_id_fkey,
  drop constraint if exists journal_line_subledger_record_fk,
  drop constraint if exists journal_line_description_digest_fkey,
  add constraint journal_line_description_fk  foreign key (org_id, description_digest)     references journal_text (org_id, digest),
  add constraint journal_line_journal_fk      foreign key (org_id, journal_id)             references journal (org_id, id),
  add constraint journal_line_entity_fk       foreign key (org_id, entity_id)              references entity (org_id, id),
  add constraint journal_line_layer_fk        foreign key (org_id, book_layer_id)          references book_layer (org_id, id),
  add constraint journal_line_period_fk       foreign key (org_id, period_id)              references fiscal_period (org_id, id),
  add constraint journal_line_account_fk      foreign key (org_id, account_id)             references account (org_id, id),
  add constraint journal_line_party_fk        foreign key (org_id, party_id)               references party (org_id, id),
  add constraint journal_line_counterparty_fk foreign key (org_id, counterparty_entity_id) references entity (org_id, id),
  add constraint journal_line_open_item_fk    foreign key (org_id, subledger_record_id)    references open_item (org_id, id);

-- party_role
alter table party_role
  drop constraint if exists party_role_party_id_fkey,
  drop constraint if exists party_role_control_account_id_fkey,
  drop constraint if exists party_role_default_account_id_fkey,
  add constraint party_role_party_fk           foreign key (org_id, party_id)           references party (org_id, id),
  add constraint party_role_control_account_fk foreign key (org_id, control_account_id) references account (org_id, id),
  add constraint party_role_default_account_fk foreign key (org_id, default_account_id) references account (org_id, id);

-- open_item
alter table open_item
  drop constraint if exists open_item_entity_id_fkey,
  drop constraint if exists open_item_party_id_fkey,
  drop constraint if exists open_item_control_account_id_fkey,
  drop constraint if exists open_item_document_id_fkey,
  add constraint open_item_entity_fk          foreign key (org_id, entity_id)          references entity (org_id, id),
  add constraint open_item_party_fk           foreign key (org_id, party_id)           references party (org_id, id),
  add constraint open_item_control_account_fk foreign key (org_id, control_account_id) references account (org_id, id),
  add constraint open_item_document_fk        foreign key (org_id, document_id)        references document (org_id, id);

-- settlement. The two item keys carry the entity as well.
alter table settlement
  drop constraint if exists settlement_entity_id_fkey,
  drop constraint if exists settlement_debit_item_id_fkey,
  drop constraint if exists settlement_credit_item_id_fkey,
  drop constraint if exists settlement_releases_settlement_id_fkey,
  drop constraint if exists settlement_posting_id_fkey,
  drop constraint if exists settlement_difference_journal_id_fkey,
  drop constraint if exists settlement_tax_journal_id_fkey,
  add constraint settlement_entity_fk      foreign key (org_id, entity_id)                 references entity (org_id, id),
  add constraint settlement_debit_item_fk  foreign key (org_id, entity_id, debit_item_id)  references open_item (org_id, entity_id, id),
  add constraint settlement_credit_item_fk foreign key (org_id, entity_id, credit_item_id) references open_item (org_id, entity_id, id),
  add constraint settlement_releases_fk    foreign key (org_id, releases_settlement_id)    references settlement (org_id, id),
  add constraint settlement_posting_fk     foreign key (org_id, posting_id)                references posting (org_id, id),
  add constraint settlement_difference_journal_fk foreign key (org_id, difference_journal_id) references journal (org_id, id),
  add constraint settlement_tax_journal_fk foreign key (org_id, tax_journal_id)            references journal (org_id, id);

commit;
