# Ledger demo

One page that runs the real posting engine and command engine from
`packages/ledger` in the browser, against an in-memory store and a sample
company. Every refusal, hash and balance on the page comes from the engine.

```sh
pnpm demo:build   # writes apps/demo/dist/index.html, one self-contained file
```

The only swap is `node:crypto`: `src/crypto-shim.ts` provides SHA-256 and
random bytes for the browser, and its SHA-256 matches Node's on every input
tested.

Published copy: https://claude.ai/artifact/N8yQN5x83c2v1f9iEqsbfu
