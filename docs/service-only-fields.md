# Service-only fields on `PostingRequest`

`PostingRequest` (`packages/ledger/src/model.ts`) is the engine's input. Today only our own services build it: the document, payment and tax services. Three of its fields exist for those services and must never come from outside.

| Field | What the engine does with it | What an outside caller could do with it |
| --- | --- | --- |
| `intentHash` | Uses it as the request hash, in place of a hash of the content (LED-12). | Replay someone else's posting by sending its key and intent with any content, or dodge IDEMPOTENCY_CONFLICT. |
| `response` | Stores it with the posting and returns it on every replay. | Store an answer of their choosing (item and settlement IDs) that later replays repeat. |
| `keyScope: "natural"` | Scopes the key to the organization, not to the principal. | Take or collide with keys the services derive, such as `doc:<id>:<n>:approve`, and block or replay document events. |

The same goes for `keyScope: "natural"` on `CommandRequest`.

## Rule for any API boundary

When an HTTP or RPC layer first accepts a `PostingRequest` (or a `CommandRequest`) from a client, it must do one of these before the engine sees it:

- **Reject** the request if `intentHash` or `response` is present, or `keyScope` is anything but `"caller"` or absent. This is the preferred choice: it fails closed and tells the client.
- **Strip** the three fields, so the request is hashed by its content under the caller's own key scope.

The services keep setting them after that boundary. Requests to the services themselves (`MoneyRequest`, `SaveDraftRequest` and so on) don't carry these fields, so nothing needs stripping there.

There is no such boundary yet (`apps/demo` calls the services in process). Add a test with the boundary: a client-sent `intentHash`, `response` or `keyScope: "natural"` is refused.
