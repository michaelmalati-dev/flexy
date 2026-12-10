# Foreign keys: organization and entity

Row-level security checks only a row's own `org_id`, and a foreign-key check ignores row-level security. So a
single-column key lets a row of organization A name organization B's record. A composite key, `(org_id, x)` to the
parent's `(org_id, id)`, makes the parent belong to the same organization (#23 M2; ENT-1, LED-14).

This page lists where that holds and where it doesn't yet, as of migration 0043. It answers #100 items 3 to 5.

## Keys that carry the organization

- 0020: the link tables (`book_layer_member`, `account_entity`, `dimension_value_parent`, `account_dimension_rule`,
  `dimension_set_member`), and every reference to a dimension set.
- 0021: every key on `journal`, `journal_line`, `party_role`, `open_item` and `settlement`.
- 0027: `party_contact`, `party_address` and `party_default_recipient` to their party.
- 0030: `revaluation_run` and `revaluation_position`.
- 0043: `audit_log.scope_entity_id`.

`party` has one unique key on the pair, `party_org_id_id_uq (org_id, id)`. 0027 had added a second, on `(id, org_id)`;
0043 dropped it and moved the keys that used it (#100 item 2).

## Keys that carry the entity too

A settlement's two open items, its release, its currency difference journal and its tax journal must be of the
settlement's own entity: their keys are `(org_id, entity_id, x)` (0021 for the items, 0043 for the rest).

Four keys carry the organization but not the entity:

| Key | Checked instead by |
| --- | --- |
| `journal.reverses_journal_id` | 0023, at commit: a reversal is of its original's entity and layer |
| `journal_line.journal_id` | 0013: a line agrees with its journal's header (`LINE_HEADER_MISMATCH`) |
| `journal_line.subledger_record_id` | 0007 and 0042: a line names an item of its own account and entity |
| `open_item.document_id` | Nothing in the database. The engine opens a document's items in the document's entity |

## Keys that still ignore the organization

The query below lists them; it is test 006's F4 widened to every table. After 0043 it gives these 56 keys:

| Table | Columns |
| --- | --- |
| `account` | `parent_id` |
| `account_code_history` | `account_id` |
| `audit_chain` | `scope_entity_id` (1) |
| `audit_log` | `principal_id` |
| `balance_cache` | `account_id`, `book_layer_id`, `entity_id`, `period_id` |
| `dimension` | `due_from_account_id`, `due_to_account_id` |
| `dimension_value` | `dimension_id` |
| `dimension_value_remap` | `from_value_id`, `to_value_id` |
| `document` | `created_by`, `entity_id` |
| `document_version` | `document_id`, `saved_by` |
| `entity` | `fiscal_calendar_id`, `realized_fx_account_id`, `rounding_account_id` |
| `entity_chain` | `entity_id` (1) |
| `fiscal_period` | `calendar_id` |
| `item` | `expense_account_id`, `income_account_id` |
| `number_sequence` | `entity_id` |
| `open_item_due_date` | `item_id` (2), `(document_id, document_version)` (2), `posting_id` |
| `party` | `parent_id` |
| `party_default_recipient` | `(party_id, contact_id)` to `party_contact` (3) |
| `period_status` | `book_layer_id`, `entity_id`, `lock_holder`, `period_id` |
| `posting` | `principal_id` |
| `principal` | `owner_principal_id` |
| `proposal` | `proposed_by` |
| `reopen_request` | `book_layer_id`, `decided_by`, `entity_id`, `lock_holder_id`, `period_id`, `requested_by` |
| `tax_entry` | `document_id`, `entity_id`, `journal_id`, `posting_id` |
| `tax_return` | `entity_id`, `filed_by`, `remittance_posting_id` |
| `tax_return_carried` | `carried_return_id`, `return_id` |
| `tax_return_entry` | `entry_id`, `return_id` |
| `tax_return_reported` | `entry_id`, `return_id` |

1. The application role can't write `entity_chain` or `audit_chain` (0022). Their rows come from triggers that run as
   the owner: the journal trigger checks the entity's organization itself, and the audit trigger copies the scope of
   an `audit_log` row, whose key is composite since 0043.
2. 0025's trigger checks that the item is of the row's own organization and document, and the item's key to its
   document is composite. Nothing checks `posting_id`.
3. Covered through the row's own key to its party, `(party_id, org_id)`, and the contact's key to its party.

The services take these IDs from the organization's own setup, so what is left is hand-written SQL as the application
role, which can insert into every table above except the two chain tables. `posting.principal_id` matters most: the "named poster" promise (invariant 8) leans on it.

To close the rest, follow 0021: add `unique (org_id, id)` on each parent that lacks one, and swap each key for a
composite one in a new migration. Then widen F4 to every table.

```sql
select con.conrelid::regclass as tbl, con.conname
  from pg_constraint con
 where con.contype = 'f' and con.confrelid <> 'organization'::regclass
   and exists (select 1 from pg_attribute a where a.attrelid = con.confrelid and a.attname = 'org_id' and not a.attisdropped)
   and not exists (select 1 from pg_attribute a
                    where a.attrelid = con.conrelid and a.attname = 'org_id' and a.attnum = any (con.conkey))
 order by 1, 2;
```

## An account's control flag (#119)

A line is checked against its account's control flag (`account.control_subledger`) as the flag stands when the line is
written: a line on a control account names its open item, and a line on any other account names none (CLS-11). So the
flag is fixed once the account has any posted line or any open item:

- `account.update` refuses a change of `controlSubledger`, in either direction or to another subledger, with
  `CONTROL_FLAG_LOCKED`, on both stores. An account nothing has posted to can still change.
- Migration `0071` refuses the same in the database, for any writer. Inserting a line or an open item takes a share
  lock on its account's row, so a flag change and a line in two transactions at once wait for each other: the one that
  comes second sees the first. The flag changes only in a READ COMMITTED transaction, as the stores' commits are.

A line that already contradicts its account's flag can't be removed, and `0071` doesn't look for one.
`checkInvariants` reports each such line.

## No index on the child side (#100 item 3)

Most composite keys from 0020, 0021 and 0043 have no index on their child columns, and neither did the single-column
keys they replaced; 0019's indexes on a settlement's two journals are the exception. Postgres searches a key's child
table only when a parent row is deleted or its key changes, and the services do neither. Journals, postings,
settlements, open items and documents are append-only, and the application role deletes only from `party_role`,
`account_entity`, `account_dimension_rule` and the party contact tables, which are children. If a delete or purge path
is ever added, index the child columns of the keys it touches first.

## A dimension set's ID and its members (#100 item 5)

A set's ID is the SHA-256 of its sorted `dimensionId=valueId` pairs (`dimensionSetId` in `packages/ledger`). The engine
computes it and the stores write it, so the two always agree. Hand-written SQL can still give a set row an ID that
isn't its members' hash, such as another organization's non-empty set ID with no members.

Decision: the database doesn't refuse it, for now.

- Since 0020 each organization owns its own set rows. A made-up set row in organization A changes nothing for B.
- In its own organization, the application role gains nothing from it: it can already post any balanced journal on
  the empty set. Lines on a set with no members read back with no dimensions, as on the empty set.
- A check that only refuses a non-empty ID with no members is easy to get around: add one member of the
  organization's own, and the ID still isn't the members' hash.

The check that would hold is a deferred trigger on `dimension_set` and `dimension_set_member` that recomputes each new
set's ID from its members at commit, as `dimensionSetId` does: the pairs sorted by dimension ID in byte order (collation
`"C"`), joined by `;`, the empty set as the hash of the empty string. Before adding it, change the SQL tests that use
made-up set IDs (002, 003, 005_amount_caps and 005_link_tables). Rows written before it would not be checked again.
