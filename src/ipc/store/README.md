# Store boundaries

`../store.ts` is the stable React/UI facade. `create.ts` creates an independent
store and wires domain factories through the typed, narrow ports in `ports.ts`.
Domain modules must not import the public singleton. Getters in the composition
root resolve mutual dependencies without module-import cycles.

| Module | Owns |
| --- | --- |
| `kernel.ts`, `state.ts` | Immutable snapshots, defaults and UI/turn-specific subscriptions |
| `bootstrap.ts` | Snapshot/event hydration, retryable initialization, subscription lifetime and SSH restoration |
| `stream.ts` | Frame batching and live trajectory deltas |
| `history.ts` | Paged history, LRU retention, in-flight read identities and diff badges |
| `drafts.ts` | Draft configuration, defaults, consent-preserving model choices and editor recovery |
| `threads.ts` | Project/thread CRUD, serialized edits, deletion, fork and recovery |
| `messages.ts` | Durable outbox ordering, first-send preparation, receipts, review, cancellation and steering |
| `settings.ts`, `agents.ts`, `accounts.ts` | Serialized preferences, discovery/catalogue requests and account actions |
| `controls.ts` | Browser/computer queries, scope saves and stale-reply guards |
| `navigation.ts`, `notifications.ts` | Workbench/view selection and UI notices |
| `events.ts` | Exhaustive typed event routing and lifecycle transitions |

The facade keeps `storeActions`, `getState`, subscription functions and React
hooks compatible. Only the application instance opts into the persistent
`composerDrafts` cache. Tests call `createOllieStore` with mock API/configuration
dependencies and get independent in-memory drafts and request maps.

`dispose()` detaches the event listener, cancels pending UI frames/timers and
invalidates pending reads. Late replies cannot publish to the disposed store,
and its guarded API cannot dispatch another operation. HMR disposes the old
application instance.

The fault tests use deferred promises rather than real clocks/model services:
out-of-order and forced reads, deletion during a scope read, duplicated starts,
subscription teardown/overflow, failed serialized writes and lost send receipts.
They are separate from the existing broad frontend regression suite.
