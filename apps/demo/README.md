# Ledger demo

One page that runs the real posting engine, command engine, document service
and payment service from `packages/ledger` and `packages/documents` in the
browser, against an in-memory store and a sample company. Every refusal,
number, hash and balance on the page comes from those packages.

Views: invoices and bills (with receipts, payments, discounts, undoing a
settlement, money on account and payments in transit, and one-click worked
examples 1 to 3 of the documents design), manual journals, the trial balance,
periods, and the audit trail.

```sh
pnpm demo:build   # writes apps/demo/dist/index.html, one self-contained file
```

The only swap is `node:crypto`: `src/crypto-shim.ts` provides SHA-256 and
random bytes for the browser, and its SHA-256 matches Node's on every input
tested.

Published copy: https://claude.ai/artifact/N8yQN5x83c2v1f9iEqsbfu
