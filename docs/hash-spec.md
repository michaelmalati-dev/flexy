# Journal hash specification (hash version 1)

Each entity's journals form a chain (LED-2). A journal's hash is

```
hash = SHA-256( canonicalJson(content) )   // lowercase hex
```

where `content` includes the previous journal's hash, so changing any journal breaks every hash after it. The first journal in an entity links to 64 zeros.

## Canonical JSON

- Object keys sorted by UTF-16 code unit order (JavaScript's default sort).
- Fields whose value is undefined are left out. `null` is not used.
- Integers that are amounts or quantities are written as decimal strings (`"-120000"`), never as JSON numbers, so no reader loses precision.
- Other numbers (the version, scales, sequence numbers, line numbers, a source's version) are JSON numbers. All are whole.
- Strings are written as JavaScript's `JSON.stringify` writes them: only `"`, `\` and control characters are escaped. Other characters, non-ASCII ones included, are written as they are.
- No whitespace. UTF-8.

For this content, that is exactly RFC 8785 (the JSON Canonicalization Scheme), so a JCS library gives the same bytes.

## Content (version 1)

The content is one JSON object. A member whose value is undefined is left out.

| Member | Value |
| --- | --- |
| `v` | Hash version: `1` |
| `prevHash` | The previous journal's hash in this entity; 64 zeros for the first |
| `id`, `entityId`, `layerId`, `sequenceNo` | Identity and position; sequence numbers start at 1 |
| `effectiveDate`, `periodId` | The accounting date, a real calendar date written `YYYY-MM-DD`, and its period |
| `recordedAt` | When it posted, in UTC to the millisecond: `YYYY-MM-DDTHH:MM:SS.sssZ` (LED-11) |
| `type`, `module` | Journal type and close module |
| `source` | Its source as an object with `type` (text), `id` (text) and `version` (a whole number from 1). A member the source doesn't have is left out, and nothing else is hashed |
| `postingGroupId` | The posting's ID when one posting wrote two or more journals; left out otherwise |
| `reversesJournalId`, `correctionId` | Links between journals |
| `postedBy`, `approvedBy` | Principals (CTL-6). Approvers in the order they approved; `[]` for none |
| `functionalCurrency`, `reportingCurrency` | Currencies at posting |
| `descriptionDigest` | SHA-256 of `salt:text`; the words and salt sit in a side table and can be redacted |
| `lines` | The lines sorted by line number, whatever order they are read in. Each line is an object: |

| Member | Value |
| --- | --- |
| `lineNo` | The line number, from 1 |
| `accountId`, `partyId` | The account, and the party when the line names one |
| `dimensionSetId` | The ID of the line's dimension set, derived from its pairs (below) |
| `txCurrency`, `txScale`, `txAmount` | The transaction amount in minor units, and its currency and scale |
| `functionalRate`, `functionalScale`, `functionalAmount` | The amount in the entity's currency. The rate is its decimal alone; its type, source and date aren't hashed |
| `reportingRate`, `reportingScale`, `reportingAmount` | The same, in the reporting currency |
| `taxCode` | The tax code |
| `quantity`, `quantityScale`, `unit` | A quantity in minor units of its scale, and its unit |
| `descriptionDigest` | As for the journal |
| `engineLine` | `rounding` or `balancing` on a line the engine added |
| `subledgerKind`, `subledgerRecordId` | On a control-account line: the subledger, and the open item the line moves (invariant 10) |

Not hashed in version 1: the journal's `postingId` and each line's `id`.

A dimension set's ID is the SHA-256, in lowercase hex, of its `dimensionId=valueId` pairs sorted by dimension ID and joined with `;` (`dimensionSetId()` in `packages/ledger/src/setup.ts`). The set with no pairs is the hash of the empty string. The journal hash covers the set's ID, not the pairs stored under it, so the pairs are held to the ID in two other ways (#116):

- the database refuses a commit that leaves a set whose ID isn't the hash of its stored pairs (migration `0070`). A set and all its pairs are written in one transaction, and no pair is added later;
- the chain verifier recomputes each line's set ID from the dimensions it reads back, and `checkInvariants` recomputes every stored set's ID from its stored pairs. A mismatch is reported as `line N carries dimensions that do not give its dimension set ID` and `dimension set … does not match its stored members`.

In SQL the ID is `encode(sha256(convert_to(string_agg(dimension_id::text || '=' || value_id::text, ';' order by dimension_id::text collate "C"), 'UTF8')), 'hex')`, with the empty string for a set with no pairs. A UUID is written in lowercase with hyphens, as Postgres prints it.

The engine refuses a posting whose source, dates or units aren't in forms the database keeps exactly, so a journal always reads back as it was hashed:

- a source type or ID that isn't plain text on one line, up to 200 characters: blank, or holding a control character such as NUL, or an unpaired surrogate, which Postgres stores as U+FFFD (`SOURCE_INVALID`);
- a source version that isn't a whole number from 1 to 2,147,483,647 (`SOURCE_INVALID`);
- a date that isn't a real calendar date written `YYYY-MM-DD` (`DATE_INVALID`);
- a quantity's unit that isn't plain text on one line, up to 100 characters (`QUANTITY_INVALID`).

A reversal or a correction keeps its original's stored source and units, which already read back as they were hashed, so a journal posted before these checks can still be reversed. The store reads dates in ISO form whatever the server's `DateStyle`.

Rates are the exact decimals used, in shortest form, so a rate read back from a `numeric` column hashes the same: no trailing fractional zeros (`"0.835"` for a rate entered as `0.8350`), no point when nothing follows it (`"1"` for `1.000`), and no leading zeros (`"1.5"` for `01.5`, though `"0.5"` keeps its one zero).

Review state, bank matches and payment status sit beside the line and are not hashed. A later version adds fields under a new `v`, so old hashes still verify.

Reference implementation: `journalHash()` in `packages/ledger/src/engine.ts` (`journalHashContent()` gives the content as an object); verifier: `verifyChains()` in `packages/ledger/src/verify.ts`.

## Example (version 1)

A UK entity's invoice for EUR 120.00 at 0.8350 (GBP 100.20) and 1.0599 (USD 127.19). The receivables line names its open item; the other line has none of the optional members. The content, with whitespace added for reading (the hashed bytes are the same JSON with none):

```json
{
  "approvedBy": [],
  "effectiveDate": "2026-12-03",
  "entityId": "0193a1b2-0000-7000-8000-0000000000e1",
  "functionalCurrency": "GBP",
  "id": "0193a1b2-0000-7000-8000-000000000002",
  "layerId": "0193a1b2-0000-7000-8000-0000000000b1",
  "lines": [
    {
      "accountId": "0193a1b2-0000-7000-8000-0000000000f1",
      "dimensionSetId": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "functionalAmount": "10020",
      "functionalRate": "0.835",
      "functionalScale": 2,
      "lineNo": 1,
      "partyId": "0193a1b2-0000-7000-8000-0000000000a9",
      "reportingAmount": "12719",
      "reportingRate": "1.0599",
      "reportingScale": 2,
      "subledgerKind": "receivables",
      "subledgerRecordId": "0193a1b2-0000-7000-8000-0000000000c2",
      "taxCode": "OUT_OF_SCOPE",
      "txAmount": "12000",
      "txCurrency": "EUR",
      "txScale": 2
    },
    {
      "accountId": "0193a1b2-0000-7000-8000-0000000000f2",
      "dimensionSetId": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "functionalAmount": "-10020",
      "functionalRate": "0.835",
      "functionalScale": 2,
      "lineNo": 2,
      "reportingAmount": "-12719",
      "reportingRate": "1.0599",
      "reportingScale": 2,
      "taxCode": "OUT_OF_SCOPE",
      "txAmount": "-12000",
      "txCurrency": "EUR",
      "txScale": 2
    }
  ],
  "module": "receivables",
  "periodId": "0193a1b2-0000-7000-8000-0000000000d1",
  "postedBy": "0193a1b2-0000-7000-8000-0000000000a1",
  "prevHash": "9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f",
  "recordedAt": "2026-12-03T19:00:00.000Z",
  "reportingCurrency": "USD",
  "sequenceNo": 2,
  "source": {
    "id": "0193a1b2-0000-7000-8000-0000000000c1",
    "type": "invoice",
    "version": 1
  },
  "type": "standard",
  "v": 1
}
```

`hash = 249add629bcc64b302d1a073adfa43a762858b21522db3805b7423988b470514`

`packages/ledger/test/hash-spec.test.ts` reads this file: it checks that the tables above list exactly the members `journalHash()` covers, and that the code gives this content and this hash.

## Audit entries (hash version 1)

Setup commands (CTL-6) write one audit entry each, chained the same way: the organization has one chain for the chart, dimensions, rates and tax codes, and each entity has its own for period status. A person's posting that returns an AI agent's waiting proposal (`returnAgentProposal`) writes one entry to the organization's chain in the same commit: command `proposal.return`, target the proposal, the person as principal, the agent and the old status in `oldValue`, and the replacing posting and the reason in `newValue`. Its key is `proposal.return:` and the posting's key, in the posting's key scope. The hashed content is `v`, `prevHash`, `id`, `scopeEntityId`, `sequenceNo`, `principalId`, `command`, `targetType`, `targetId`, `oldValue`, `newValue`, `recordedAt`, `keyScope`, `key` and `requestHash`, in canonical JSON as above.

Reference implementation: `auditHash()` in `packages/ledger/src/commands.ts`; verifier: `verifyAuditChains()` in `packages/ledger/src/verify.ts`.

A command's `requestHash` is `SHA-256(canonicalJson({ keyScope, command }))` over the command as sent (`requestHashInput()` in `commands.ts`). It sits in the audit entry, where anyone who reads the log can try inputs against it, so it holds nothing the entry masks. A bank-detail proposal (`bankDetails.propose`, CTL-7) is hashed with its details tidied and masked as its `newValue` shows them: account numbers and IBANs to their last four characters. A retry under the same key is then also compared, in full, with the request it names, which holds the details; other hidden digits are `IDEMPOTENCY_CONFLICT` (review of #129, B1).

## Verifying a chain

`verifyChains(journals, heads)` and `verifyAuditChains(entries, heads)` recompute every chain from the stored rows and check it against the heads stored beside them (`entity_chain` and `audit_chain`), read in the same snapshot. A chain passes when:

- its sequence numbers run from 1 with no gap and no number used twice;
- each row's `prevHash` is the hash of the row before it (64 zeros for the first);
- each row's hash matches its content;
- its last row is exactly its head: the same sequence number and the same hash. A chain with no rows has no head, or a head at 0 with 64 zeros.

The rows alone can't show a deleted tail, a deleted chain, or a chain whose every hash was recomputed after an edit. The head can. Someone who can also rewrite the head can still hide an edit; catching that needs the heads copied outside the database (below).

## Not yet built

- Copying chain heads to an append-only log outside the database, and timestamping them.
- A standalone verifier script that reads an export.
- Version 2, with each line's `id` and the journal's `postingId`. Nothing points at a line ID yet. Once something does (a bank match, BNK), a swapped line ID should break the hash. Adding them changes every hash, so they need a new `v`: journals hashed as version 1 keep verifying under version 1's members, and the verifier picks the members by `v`.

## Request hashes (form 1)

Every posting and proposal is stored under its request key with a request hash (LED-12). A retry with the same key and the same hash replays the stored answer. The same key with another hash is refused with `IDEMPOTENCY_CONFLICT`. The code is `requestHashOf` in `packages/ledger/src/engine.ts`.

```
requestHash = SHA-256( canonicalJson(content) )   // lowercase hex
```

There are two cases.

**A request with an intent hash.** A service that builds its posting from the ledger's state (documents, payments, tax returns) sends `intentHash`: a hash of what its caller asked for. Then `content` is `{ "intentHash": <that hash> }` and nothing else. The journals it built are not hashed, because they depend on state that moves. A `null` intent hash counts as none.

**Any other request.** `content` is the request without `mode` and `token` (so validate, propose and post share one key), with every default filled in, so that a retry which spells a default out hashes the same as one which leaves it out:

| Field | Filled in when left out |
|---|---|
| `keyScope` | `"caller"` |
| `module` | `"gl"` |
| `openItems`, `settlements`, `taxEntries` | `[]` |
| journal `layerId` | the organization's base layer |
| journal `type` | `"reversal"` if it names a journal to reverse, otherwise `"standard"` |
| line `currency` | the journal's entity's functional currency |
| line `taxCode` | `"OUT_OF_SCOPE"` |
| line `dimensions` | `{}` |

A stated line `rate` is written in its shortest form (`"1.06"` for `1.060`), as rates are in the journal hash. A rate that isn't a valid decimal is left as sent; the request is refused anyway.

`otherModules` is hashed only when it names a module: an empty list is the same as none, and a request that names none hashes exactly as it did before the field existed, so no stored hash changes. `paysParties` (the parties a posting pays, CTL-7) is treated the same way.

Not treated as the same: a `periodId` left out and the period the date falls in, because a stated period can name the adjustment period.

An organization has one base layer and an entity's functional currency never changes, so a stored hash stays valid.

### Changing the form

A stored hash is compared with the hash of the retry, so changing this form makes every retry of a key stored under the old form conflict. It fails closed: an honest retry is refused, never posted twice.

- The form changed in #52 (intent hashes) and in #79 (defaults filled in). No production data existed at either change, so neither kept the older form. A bank-detail proposal's command hash took its masked form in #129, before any was stored.
- **Once there is production data, a change of form keeps the old form as a fallback:** on a mismatch, hash the retry in each older form and accept a match. Each form's hash covers the whole request, so this needs no stored version number. It does need the old form to stay in the code, and this section to list every form.
