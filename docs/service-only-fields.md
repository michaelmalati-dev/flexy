# Service-only fields on `PostingRequest`

`PostingRequest` (`packages/ledger/src/model.ts`) is the engine's input. Today only our own services build it: the document, payment and tax services. Four of its fields exist for those services and must never come from outside.

| Field | What the engine does with it | What an outside caller could do with it |
| --- | --- | --- |
| `intentHash` | Uses it as the request hash, in place of a hash of the content (LED-12). | Replay someone else's posting by sending its key and intent with any content, or dodge IDEMPOTENCY_CONFLICT. |
| `response` | Stores it with the posting and returns it on every replay. | Store an answer of their choosing (item and settlement IDs) that later replays repeat. |
| `keyScope: "natural"` | Scopes the key to the organization, not to the principal. | Take or collide with keys the services derive, such as `doc:<id>:<n>:approve`, and block or replay document events. |
| `returnAgentProposal` | Lets a person's posting return an AI agent's waiting proposal under the same key and go ahead. | Throw away an agent's proposal that a person was meant to decide on. |

The same goes for `keyScope: "natural"` on `CommandRequest`.

These four are the fields added for the services' own replay and races. The rest of a `PostingRequest` is trusted in the same way: `documentEvent` (a caller who could send it could set any document's status, version, number or due date), `openItems`, `settlements`, `taxEntries`, `taxReturn` and `correctionId`. So a boundary should not be written as "reject these four". `revaluation` belongs to the revaluation service too: the engine rechecks a run against the ledger under the locks, but only that service starts runs.

`paysParties` is the other way round: the engine refuses a posting while a party it names is on payment hold (CTL-7), so a client gains nothing by sending it and could skip the check by leaving it out. A boundary sets it from what the posting does (money out names its payee), never from what the client sends. Settlements need no such field: the engine reads each settled item's party under the locks. Nor does a payee the lines show: the engine finds the parties a posting pays from its lines on cash, bank and card accounts and money in transit (`partiesPaid`), so a boundary that forgets the field still can't pay a held party there. The field covers what the lines can't show, such as money paid from an account whose kind says nothing about money.

The same goes for two inputs of a draft line that say where its values came from, `DraftLineInput.origin` (a bank rule or a template) and `DraftLineInput.aiSuggestions`: the accuracy count (AI-1) trusts them. A client that could send them could claim a rule's or an agent's accuracy for values a person typed, and so earn an AI policy autonomy it hasn't. Only the adapters that apply bank rules and templates, and the agents' own adapters, send them; a boundary drops them from what a person's client sends. A captured bill's provenance never travels in a request at all: the capture service hands it to `saveDraft` as `SaveInternals`, which no boundary passes on.

## Rule for any API boundary

When an HTTP or RPC layer first accepts a posting from a client, it must build the `PostingRequest` itself from a short list of fields it accepts (for a manual journal: `mode`, `key`, `token`, `source`, `module` and `journals`), and leave everything else unset. Accepting a short list fails closed when a new trusted field is added; rejecting a list of named fields does not.

If a boundary ever does pass a client's object through, it must at least **reject** a request where `intentHash`, `response` or `returnAgentProposal` is present, or `keyScope` is anything but `"caller"` or absent, and tell the client.

The services keep setting them after that boundary. Requests to the services themselves (`MoneyRequest`, `SaveDraftRequest` and so on) don't carry these fields, so nothing needs stripping there.

There is no such boundary yet (`apps/demo` calls the services in process). Add a test with the boundary: a client-sent `intentHash`, `response`, `returnAgentProposal`, `keyScope: "natural"` or `documentEvent` never reaches the engine.
