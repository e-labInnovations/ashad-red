# Context storage in the database: design

Date: 2026-11-28

## Intent

Today every `flow.set`, `global.set` (and node `context.set`) value lives in memory and is lost
whenever Node-RED restarts. On Render that happens on every deploy, every env-var change and
every free-tier sleep/wake. Node-RED's own `localfilesystem` store doesn't help here because
Render wipes the disk on restart.

Students should be able to keep context values across restarts by saving them in the same
Turso/Postgres database that already stores their flows, without writing code or editing
`settings.js`.

## Goals

- Two named context stores are always available:
  - `memory`: today's behaviour.
  - `db`: values saved in the database and restored on start.
- Per call, a student can pick the store: `flow.set('x', 1, 'db')`, `flow.get('x', 'db')`,
  and the store dropdown in Change / Inject / Switch nodes. This is Node-RED's built-in
  multi-store feature; nothing custom per flow.
- The store used when no store is named (plain `flow.set('x', 1)`) is chosen by:
  1. a **Context storage** tab in the editor's Settings (menu → Settings), if set there;
  2. otherwise the `CONTEXT_STORAGE` env var (`memory` or `db`);
  3. otherwise `memory`.
- Choosing a different default takes effect after a restart, and the tab says so clearly.
- `flow.get` without a callback (synchronous, used in most function nodes) keeps working for
  both stores.

## Non-goals

- A per-flow switch (decided: per-call store name is enough).
- Moving values between stores when the default changes.
- Sharing context between two instances (different `APP_NAME`s stay separate).
- Saving values that can't be turned into JSON (functions, sockets, class instances): the same
  limits as Node-RED's `localfilesystem` store.

## Anti-goals

- Existing flows behave differently by default after upgrading (default must stay `memory`).
- Context writes slow down flows (every `set` must not wait for a database round trip).
- A database outage crashes Node-RED or loses values that were already in memory.
- A student can't tell which store is in use, or thinks a change applied when it hasn't.

## Constraints and facts found in the code

- `settings.js:327` sets `contextStorage: { default: { module: "memory" } }`.
- Node-RED (5.0.9, `@node-red/runtime/lib/nodes/context/index.js`) loads each entry in
  `contextStorage`, calls `open()` on each (it waits for the returned promise), and uses
  `default` when no store is named. `default` may be a store config or a string alias to
  another store name. The alias is resolved once at start.
- A store module implements `open()`, `close()`, `get(scope,key[,cb])`, `set(scope,key,value[,cb])`,
  `keys(scope[,cb])`, `delete(scope)`, `clean(activeNodes)`. `localfilesystem.js` is the
  model to copy: a `memory` store as a cache, loaded in `open()`, written back on an interval
  (`flushInterval`, default 30 s) and on `close()`. It serialises with `json-stringify-safe`
  and warns once per scope about circular references.
- Scopes Node-RED passes to stores: `global`, a flow id (flow context), or `nodeId:flowId`
  (node context).
- `settings.js` runs synchronously before the database is reachable, so the editor tab's
  saved choice can't be read there. `open()` *can* wait for the database.
- The database layer (`db.js` → `tursoutil.js` / `pgutil.js`) has config rows per `APP_NAME`
  in `eConfigs`, created/migrated in `createTable`.
- **Verified start order** (`@node-red/runtime/lib/index.js` `start()`): `storage.init` (so
  `dbstorage.init` → `db.init()` + `db.createTable()`) runs before `loadContextsPlugin()` calls
  each store's `open()`, which runs before flows start. So the new table goes into `createTable`
  in both `tursoutil.js` and `pgutil.js`, and the stores can rely on the client being ready.
  This only holds when a DB is set (`storageModule = dbstorage`); tests with a fake db must
  create what they need themselves. A database that is down at boot already stops Node-RED in
  `createTable`, so the "DB unreachable" cases below are about queries failing *after* that.
- Node-RED keeps `stores["_"] = stores["default"]`, and `close()`, `clean()` and
  `deleteContext('global')` loop over **every** entry in `stores`. So the switch store must not
  forward `close`, `clean` or `delete` (the real `memory` and `db` entries get those calls
  directly), otherwise the `db` store would be closed and cleaned three times.
- On a Render stop, `red.js` handles SIGTERM with `RED.stop()` → `closeContextsPlugin`, so the
  `db` store's `close()` flush does run.
- During a Render deploy the old and new instance run side by side until the new one passes
  its health check; both use the same `APP_NAME` rows.
- Without a database (`db` is `null`), the app uses local files.
- The Protected URLs plugin (`plugins/protected-urls/`) shows how to add an editor Settings
  tab + admin API behind `settings.write`, and how to persist a small config in `eConfigs`.
- Render restarts the service automatically when an env var changes, and its dashboard has a
  "Restart service" button.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Env var only (`CONTEXT_STORAGE`) | Least code; no UI; restart happens automatically on Render. |
| B | Editor tab only | Easy to find; change needs a manual restart. |
| **C** | **Both; the editor tab overrides the env var** | **Picked by the user.** Most flexible, most to explain. |

Per-flow override: dropped in favour of Node-RED's per-call store name (user's choice).

How the editor choice reaches Node-RED (my call): the `default` entry becomes a small
**switch store** whose `open()` reads the saved choice from the database (falling back to the
env var, then `memory`) and then delegates every call to the `memory` or `db` store instance.
The other option, an alias string chosen in `settings.js`, can only see the env var.

## Design

### Stores in settings.js

```js
contextStorage: {
    default: { module: require('./context/switch-store'), config: { ... } },
    memory:  { module: 'memory' },
    db:      { module: require('./context/db-store'), config: { ... } }
}
```

- `memory` and `db` are the real stores. `default` delegates to one of them, chosen once in
  `open()`. Exact wiring (how the switch store gets hold of the other two instances, since
  Node-RED creates them separately) is the builder's call; sharing instances through a small
  module is fine.
- The editor's Context sidebar will list `default`, `memory` and `db`. That's acceptable; the
  tab explains that `default` means "whichever you picked".

### db store

- Same shape as `localfilesystem`: an in-memory cache; `open()` loads all saved scopes for this
  `APP_NAME`; `set`/`delete`/`clean` mark scopes dirty; dirty scopes are written every
  `flushInterval` (default **5 s**, env `CONTEXT_FLUSH_SECONDS`) and on `close()`.
- Storage (my call): a new table with **one row per key**: (`appname`, `scope`, `key`, `value`
  JSON), unique on (`appname`, `scope`, `key`). Created idempotently in `createTable` for both
  Turso and Postgres. Flushes write only the keys that changed (upsert) and delete keys that
  were deleted. Why per key: during a Render deploy the old and new instances overlap; with
  per-key rows they only overwrite each other when both change the *same* key in that window,
  instead of whole flows' worth of values. That remaining same-key, last-write-wins case is
  accepted and documented in the README ("values changed in the last few seconds before a
  restart or during a deploy can be lost").
- `delete(scope)` removes that scope's rows; `clean(activeNodes)` follows `localfilesystem`'s
  rule exactly (it removes node scopes *and* flow scopes whose id is no longer active).
- `get` / `keys` are served from the cache, so synchronous `flow.get('x', 'db')` works.
- Serialisation: `json-stringify-safe`, a one-time warning per scope for circular values;
  `undefined` values deleted. Buffers and Dates: same behaviour as `localfilesystem` (they
  round-trip as JSON).
- No database configured: the `db` store behaves like `memory` and logs one warning at start
  ("No database set: the db context store keeps values in memory only").
- Database error on flush: log it, keep the scope dirty, retry on the next interval. Never
  throw into a flow. On `close()` (shutdown) try once, with a timeout, then give up with a log.
- Size guard (my call): checked **at flush**, per key, so `set` never serialises anything. A
  key whose JSON exceeds 1 MB stays in memory (flows keep working) but is not saved; the store
  logs one warning naming the scope and key, and does not retry it until that key is set again.
  The tab and README mention the limit.

### switch store (`default`)

- `open()`: read the saved choice (see below). Use it if it is `memory` or `db`; otherwise the
  `CONTEXT_STORAGE` env var if valid; otherwise `memory`. Log one line: "Default context store:
  db (from editor settings)". Remember which one was chosen and why, for the tab.
- Every other method calls the chosen store.

### Saved choice and the editor tab

- Stored with this app's config in the database (a new `eConfigs` column, or reuse a JSON
  column pattern like `protection`), or in a gitignored `.config.context.json` without a DB.
- Admin API: `GET`/`PUT <httpAdminRoot>/context-storage/config`, `settings.write` permission.
  - `GET` → `{ active, activeSource: 'editor'|'env'|'built-in', saved: 'memory'|'db'|null,
    env: 'memory'|'db'|null, dbAvailable, restartNeeded }`.
  - `PUT { saved: 'memory'|'db'|null }` (`null` = "use the env var / built-in default").
- Tab: menu → Settings → **Context storage**:

```
Context storage
──────────────────────────────────────────
Where flow.set / global.set keep values when
no store is named:

 ( ) Memory – fast, lost on restart
 ( ) Database – kept across restarts
 ( ) Use the server setting (CONTEXT_STORAGE = memory)

Now using: Memory (from the server setting)
⚠ Restart Node-RED to use your new choice.   ← only when restartNeeded
   On Render: Dashboard → your service → Manual Deploy → Restart service

Tip: you can always pick a store per value:
  flow.set('count', 5, 'db')    flow.get('count', 'db')
                                            [Save]
──────────────────────────────────────────
```

- If no database is configured, the Database option is disabled with "Set TURSO_DATABASE_URL
  or DATABASE_URL to use this".
- Built as a second plugin in its own package folder (`plugins/context-storage/`) following the
  Protected URLs plugin's structure, or as a second tab in the existing plugin — builder's
  call; a separate folder is preferred so the two features stay independent.

### README

A short section for students: what context is, the two stores, how to pick per call and in
Change nodes, how to set the default (tab or `CONTEXT_STORAGE`), that the change needs a
restart, and the limits (JSON-only values, 5-second save window, 1 MB per flow/node).

## Failure behaviour

- First load fails (my call): `open()` retries the load for up to **10 seconds** before
  resolving, so in the normal case flows start with saved values in place. If it still fails,
  `open()` resolves anyway (Node-RED must start), logs an error, and the store keeps retrying in
  the background. Until a load succeeds:
  - no flush runs, so nothing saved is ever overwritten;
  - when the load finally succeeds, **saved values win** for any key that was set only before
    the load (this protects the common "inject once: if not set, set to 0" pattern from
    wiping a saved counter); keys never saved before keep their new value.
- Switch store can't read the saved choice: falls back to env var / `memory`, logs it, and the
  tab shows "Couldn't read your saved choice".

## Testing expectations

- Unit tests for the db store with a fake db: load, get/set sync and async, keys, delete,
  clean, flush timing, close flush, dirty tracking, DB error retry, no-overwrite-before-load,
  circular warning, size guard, no-DB fallback.
- Switch store: precedence (editor > env > built-in), invalid values ignored, delegation.
- Integration: boot Node-RED in-process (like `test/integration.test.js`) with file storage
  and a fake db layer; `flow.set('x', 1, 'db')` in a function node, stop/start, value is back;
  default switch takes effect only after restart.
- Admin API: permission, validation, response shape.

## Left to the builder

- Table name/schema details, how the switch store reaches the other store instances, plugin
  folder layout, exact copy.
