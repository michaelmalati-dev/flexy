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
- Other numbers (scales, sequence numbers, line numbers) are JSON numbers.
- No whitespace. UTF-8.

## Content (version 1)

| Field | Meaning |
| --- | --- |
| `v` | Hash version, `1` |
| `prevHash` | The previous journal's hash in this entity |
| `id`, `entityId`, `layerId`, `sequenceNo` | Identity and position |
| `effectiveDate`, `periodId`, `recordedAt` | The two dates (LED-11) |
| `type`, `module`, `source` | Journal type, close module, and `{type, id, version}` of its source |
| `postingGroupId`, `reversesJournalId`, `correctionId` | Links between journals |
| `postedBy`, `approvedBy` | Principals (CTL-6) |
| `functionalCurrency`, `reportingCurrency` | Currencies at posting |
| `descriptionDigest` | SHA-256 of `salt:text`; the words and salt sit in a side table and can be redacted |
| `lines` | In line-number order, each with: `lineNo`, `accountId`, `dimensionSetId`, `partyId`, `txCurrency`, `txScale`, `txAmount`, `functionalRate`, `functionalScale`, `functionalAmount`, `reportingRate`, `reportingScale`, `reportingAmount`, `taxCode`, `quantity`, `quantityScale`, `unit`, `descriptionDigest`, `engineLine` |

Rates are the exact decimals used, in shortest form: no trailing fractional zeros (`"0.835"` for a rate entered as `0.8350`), so a rate read back from a `numeric` column hashes the same.

Review state, bank matches and payment status sit beside the line and are not hashed. A later version adds fields under a new `v`, so old hashes still verify.

Reference implementation: `journalHash()` in `packages/ledger/src/engine.ts`; verifier: `verifyChains()` in `packages/ledger/src/verify.ts`.

## Audit entries (hash version 1)

Setup commands (CTL-6) write one audit entry each, chained the same way: the organization has one chain for the chart, dimensions, rates and tax codes, and each entity has its own for period status. A person's posting that returns an AI agent's waiting proposal (`returnAgentProposal`) writes one entry to the organization's chain in the same commit: command `proposal.return`, target the proposal, the person as principal, the agent and the old status in `oldValue`, and the replacing posting and the reason in `newValue`. Its key is `proposal.return:` and the posting's key, in the posting's key scope. The hashed content is `v`, `prevHash`, `id`, `scopeEntityId`, `sequenceNo`, `principalId`, `command`, `targetType`, `targetId`, `oldValue`, `newValue`, `recordedAt`, `keyScope`, `key` and `requestHash`, in canonical JSON as above.

Reference implementation: `auditHash()` in `packages/ledger/src/commands.ts`; verifier: `verifyAuditChains()` in `packages/ledger/src/verify.ts`.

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

- The form changed in #52 (intent hashes) and in #79 (defaults filled in). No production data existed at either change, so neither kept the older form.
- **Once there is production data, a change of form keeps the old form as a fallback:** on a mismatch, hash the retry in each older form and accept a match. Each form's hash covers the whole request, so this needs no stored version number. It does need the old form to stay in the code, and this section to list every form.
