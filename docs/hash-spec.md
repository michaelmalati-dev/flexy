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

Setup commands (CTL-6) write one audit entry each, chained the same way: the organization has one chain for the chart, dimensions, rates and tax codes, and each entity has its own for period status. The hashed content is `v`, `prevHash`, `id`, `scopeEntityId`, `sequenceNo`, `principalId`, `command`, `targetType`, `targetId`, `oldValue`, `newValue`, `recordedAt`, `keyScope`, `key` and `requestHash`, in canonical JSON as above.

Reference implementation: `auditHash()` in `packages/ledger/src/commands.ts`; verifier: `verifyAuditChains()` in `packages/ledger/src/verify.ts`.

## Not yet built

- Copying chain heads to an append-only log outside the database, and timestamping them.
- A standalone verifier script that reads an export.
