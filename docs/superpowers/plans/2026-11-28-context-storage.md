# Context Storage in the Database Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `db` context store (saved in Turso/Postgres) next to `memory`, and let students choose the default store from an editor Settings tab, overridable by the `CONTEXT_STORAGE` env var.

**Architecture:** Three store factories registered in `settings.contextStorage`: `memory` (wraps Node-RED's built-in memory store), `db` (Node-RED memory store as cache + per-key rows in a new `eContext` table, flushed on an interval and on close), and `default` (a switch store that picks `memory` or `db` in `open()` and delegates). A shared registry lets the switch store reach the other two instances. A small Node-RED plugin adds the editor tab and admin API that save the choice.

**Tech Stack:** Node.js ≥ 22.9, Node-RED 5.0.9 context store API, `@libsql/client` / `pg` (existing), `node:test`.

**Spec:** [docs/superpowers/specs/2026-11-28-context-storage-design.md](../specs/2026-11-28-context-storage-design.md)

## Global Constraints

- Store names exactly `default`, `memory`, `db`. Built-in default when nothing is chosen: `memory` (existing flows unchanged after upgrade).
- Default store precedence: editor tab choice → `CONTEXT_STORAGE` env (`memory`|`db`, anything else ignored) → `memory`.
- Flush interval 5 s, overridable by `CONTEXT_FLUSH_SECONDS` (number ≥ 1).
- `db` store `open()` retries the first load for up to **10 s**, then resolves anyway.
- Size guard: 1 MB per key (JSON length 1 048 576), checked at flush, per key.
- No-DB: `db` store behaves like memory with one warning: `No database set: the db context store keeps values in memory only`.
- Admin API: `GET`/`PUT <httpAdminRoot>/context-storage/config`, `RED.auth.needsPermission('settings.write')`.
- No-DB choice file: `<userDir>/.config.context.json` (already gitignored by `.config.*.json`). DB choice: new `eConfigs` column `contextStore`.
- Editor tab id `context-storage`, title `Context storage`.
- No new runtime dependencies. Plugin files 4-space indent; repo-root files 2-space. Test script stays `node --test "test/**/*.test.js"`.
- Lockfile: npmjs URLs only. Commits: personal identity, **no** Co-Authored-By / AI footer.

## Review Focus

1. **Restart during a Render deploy with an inject-once "if not set, set 0" flow** — saved counter must survive (saved values win over pre-load writes). Test in Task 2.
2. **Nested key paths** (`flow.set('a.b', 1, 'db')`, `flow.set(['x','y'], [1,2], 'db')`) — saved and restored as top-level keys `a`, `x`, `y`. Test in Task 2.
3. **Deleting values** (`flow.set('x', undefined, 'db')`, editor Context sidebar delete, flow deleted from the workspace) — rows removed, value doesn't come back after restart. Test in Task 2 and Task 4.
4. **Database write fails mid-session** — flows keep running, values kept dirty and retried, nothing thrown into a flow. Test in Task 2.
5. **Switching default to `db` with no database configured** — refused by the API with a clear message, tab option disabled. Test in Task 4.

---

## File map

| File | Responsibility |
|---|---|
| `tursoutil.js`, `pgutil.js` | `eContext` table, `loadContext`, `saveContext`, `contextStore` column |
| `scripts/migrate-pg-to-turso.js` | copy `eContext` and the new column |
| `plugins/context-storage/package.json` | local Node-RED plugin package `node-red-context-storage` |
| `plugins/context-storage/src/registry.js` | shared store instances + chosen default info |
| `plugins/context-storage/src/memory-store.js` | factory wrapping Node-RED's memory store, registers itself |
| `plugins/context-storage/src/db-store.js` | the `db` store |
| `plugins/context-storage/src/switch-store.js` | the `default` store |
| `plugins/context-storage/src/choice.js` | load/save the editor choice (DB column or file) |
| `plugins/context-storage/src/index.js` | `contextStorage(settings, { db, userDir })` → config object for settings.js |
| `plugins/context-storage/context-storage.js` | plugin runtime: admin API |
| `plugins/context-storage/context-storage.html` | editor tab |
| `settings.js`, `package.json`, `README.md` | wiring, dependency link, docs |

---

### Task 1: Database layer

**Files:**
- Modify: `tursoutil.js`, `pgutil.js`, `scripts/migrate-pg-to-turso.js`
- Test: `test/context-db.test.js`

**Interfaces:**
- Produces (both `tursoutil` and `pgutil`):
  - table `eContext(appname, scope, key, value)` with a unique index on `(appname, scope, key)`; `value` is JSON text. Created in `createTable` (`CREATE TABLE IF NOT EXISTS` / `CREATE UNIQUE INDEX IF NOT EXISTS`).
  - `loadContext(appname) -> Promise<Array<{ scope: string, key: string, value: any }>>` (value JSON-parsed)
  - `saveContext(appname, { upserts: Array<{scope, key, json: string}>, deletes: Array<{scope, key}>, deleteScopes: string[] }) -> Promise<void>`: one transaction/batch; `json` is already a JSON string (the store serialises once, because it needs the length for the size guard); upsert = insert or replace on the unique key.
  - `'contextStore'` added to `CONFIG_COLUMNS`, with the same add-column migration as `protection`.
- `scripts/migrate-pg-to-turso.js`: add `contextStore` to the eConfigs column list and copy the `eContext` table.

- [ ] **Step 1: Failing test** using the real Turso module against a local SQLite file: set `process.env.TURSO_DATABASE_URL = 'file:' + tmpFile` before requiring `../tursoutil`, call `init()` and `createTable()` (twice, to prove idempotence), then:
  - `saveContext('app', { upserts: [{scope:'global',key:'a',json:'{"n":1}'}, {scope:'f1',key:'b',json:'"x"'}], deletes: [], deleteScopes: [] })` → `loadContext('app')` returns `[{scope:'global',key:'a',value:{n:1}}, {scope:'f1',key:'b',value:'x'}]` (any order); `loadContext('other')` returns `[]`.
  - upsert same key twice → one row, latest value.
  - `deletes: [{scope:'f1',key:'b'}]` removes it; `deleteScopes: ['global']` removes all `global` rows for that app only.
  - `saveConfig('app', { contextStore: 'db' })` then `loadConfig('app').contextStore === 'db'`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement** in `tursoutil.js` (use `client.batch(..., 'write')` with `withRetry`) and mirror in `pgutil.js` (one client, `BEGIN`/`COMMIT`, `INSERT ... ON CONFLICT (appname, scope, key) DO UPDATE`). Postgres can't be run here: state that in the report.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add the context table to the database layer`.

### Task 2: The db store

**Files:**
- Create: `plugins/context-storage/package.json` (`{"name":"node-red-context-storage","version":"1.0.0","private":true,"node-red":{"plugins":{"context-storage":"context-storage.js"}}}`), `plugins/context-storage/src/registry.js`, `plugins/context-storage/src/db-store.js`
- Test: `test/context-db-store.test.js`

**Interfaces:**
- Consumes: Task 1 `loadContext` / `saveContext`; Node-RED's memory store via `require(require.resolve('@node-red/runtime/lib/nodes/context/memory', { paths: [path.dirname(require.resolve('node-red/package.json'))] }))`; top-level key from a key path via `require('@node-red/util').util.normalisePropertyExpression(key)[0]` (resolved the same way).
- Produces:
  - `registry.js`: `register(name: 'memory'|'db', store)`, `get(name) -> store|undefined`, `setDefaultInfo({ active, source })`, `getDefaultInfo() -> { active, source } | null`, `_reset()` for tests.
  - `db-store.js`: `module.exports = createDbStore` where `createDbStore(config) -> store`. `config`: `{ db: object|null, appName: string, flushMs?: number = 5000, loadWindowMs?: number = 10000, maxValueBytes?: number = 1048576, log?: {info,warn,error}, setTimeout?/clearTimeout? (test seams) }`. Registers itself as `db`. Store methods follow Node-RED's API: `open() -> Promise`, `close() -> Promise`, `get(scope, key, cb?)`, `set(scope, key, value, cb?)`, `keys(scope, cb?)`, `delete(scope) -> Promise`, `clean(activeNodes) -> Promise`. Also `isLoaded() -> boolean` and `flush() -> Promise` (used by tests and close).

- [ ] **Step 1: Failing tests** with a fake db (`loadContext`/`saveContext` recording calls, programmable failures) and an injected fake clock:
  - `open()` loads rows into the cache; `get('f1','a')` sync returns the saved value; async `get(..., cb)` too; `keys('f1')` lists keys.
  - `set('f1','a.b',1)` then flush → one upsert for scope `f1` key `a` with the whole `a` object; `set('f1',['x','y'],[1,2])` → upserts `x` and `y`; `set('f1','x',undefined)` → a delete for `x`.
  - only changed keys are written; a flush with nothing dirty makes no `saveContext` call; flush timer runs every `flushMs`.
  - `close()` flushes pending changes and stops the timer; calling `close()` twice is safe.
  - `saveContext` rejects → error logged, keys stay dirty, next flush retries them; nothing thrown from `set`.
  - first `loadContext` fails twice then succeeds within the window → `open()` resolves after success with values loaded.
  - `loadContext` keeps failing past `loadWindowMs` → `open()` resolves, error logged; no `saveContext` call happens until a load succeeds; after the background load succeeds, a key set before the load **and present in the DB** keeps the **DB** value; a key set before the load and **not** in the DB keeps the new value and is flushed.
  - a key whose JSON exceeds `maxValueBytes` is not written, one warning names scope and key, and it isn't retried until set again; other keys in the same flush are written.
  - circular value → stored via `json-stringify-safe`-like handling (circular parts replaced), one warning per scope.
  - `delete('f1')` → `deleteScopes: ['f1']` on next flush and cache cleared; `clean(activeNodes)` removes node scopes (`n1:f1`) and flow scopes not in `activeNodes`, same rule as `@node-red/runtime/lib/nodes/context/localfilesystem.js` `clean`.
  - `db: null` → `open()` resolves immediately, warning `No database set: the db context store keeps values in memory only`, values work in memory, no flush calls.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** Dirty state: `Map<scope, Map<topKey, 'set'|'delete'>>` plus `Set` of deleted scopes. Use `JSON.stringify` with a circular-safe replacer (WeakSet) — `json-stringify-safe` is not a direct dependency. Flushes never overlap (skip a tick while one is running).
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add the db context store`.

### Task 3: Memory wrapper, switch store, choice and settings wiring

**Files:**
- Create: `plugins/context-storage/src/memory-store.js`, `plugins/context-storage/src/switch-store.js`, `plugins/context-storage/src/choice.js`, `plugins/context-storage/src/index.js`
- Modify: `settings.js` (replace the `contextStorage` block at ~L327 with a call after `settings.appName` is set), root `package.json` (`"node-red-context-storage": "file:plugins/context-storage"`), `package-lock.json`
- Test: `test/context-switch.test.js`

**Interfaces:**
- Consumes: Task 2 registry and `createDbStore`; Task 1 `loadConfig`/`saveConfig` (`contextStore`).
- Produces:
  - `memory-store.js`: `createMemoryStore(config) -> store` (Node-RED memory store instance, registered as `memory`).
  - `choice.js`: `createChoice({ db, appName, filePath }) -> { load(): Promise<'memory'|'db'|null>, save(value: 'memory'|'db'|null): Promise<void> }` (invalid stored values load as `null`).
  - `switch-store.js`: `createSwitchStore({ choice, env: () => string|undefined, log }) -> store`. `open()`: `saved = await choice.load()` (errors → logged, treated as `null`, and `source` reports `'error'`); `active = valid(saved) ? saved : valid(env()) ? env() : 'memory'`; `source = 'editor'|'env'|'built-in'`; logs `Default context store: <active> (from <editor settings|CONTEXT_STORAGE|built-in default>)`; calls `registry.setDefaultInfo({ active, source })`. `get`/`set`/`keys` delegate to `registry.get(active)`. `close`, `clean`, `delete` resolve without forwarding (Node-RED calls the real stores directly).
  - `index.js`: `contextStorage(settings, { db, userDir }) -> { default: {module}, memory: {module}, db: {module} }` with `module` set to the factory functions (closures over `db`, `settings.appName`, `CONTEXT_FLUSH_SECONDS`, the choice). Also exports `getChoice()` for the plugin and `_resetForTests()`.

- [ ] **Step 1: Failing tests:**
  - precedence table: saved `db` + env `memory` → `db/editor`; saved `null` + env `db` → `db/env`; saved `null` + env `bogus` → `memory/built-in`; `choice.load` rejects → `memory` (or env) with `source` reflecting env/built-in and an error logged.
  - delegation: after `open()` with active `db`, `switch.set('f','k',1)` is visible via `registry.get('db').get('f','k')`.
  - `switch.close()`/`clean()`/`delete()` do not call the db store's methods.
  - `choice` with `db: null` round-trips through the file; with a fake db uses `saveConfig(appName, { contextStore })`.
  - `contextStorage(settings, …)` returns exactly the keys `default`, `memory`, `db`, each with a `module` function.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement**, wire `settings.contextStorage = require('./plugins/context-storage/src').contextStorage(settings, { db, userDir: settings.userDir })` right after `settings.appName = ...` (before storage selection), delete the old block, add the `file:` dependency and run `npm install` (registry npmjs; check `grep -E "jfrog|artifactory" package-lock.json` is empty).
- [ ] **Step 4:** `npm test` → PASS; `TURSO_DATABASE_URL= DATABASE_URL= npm start` logs `Default context store: memory (from built-in default)` with no errors; stop it and leave no runtime files.
- [ ] **Step 5: Commit** `Add the default context store switch`.

### Task 4: Admin API, persistence end to end

**Files:**
- Create: `plugins/context-storage/context-storage.js`
- Test: `test/context-integration.test.js`

**Interfaces:**
- Consumes: Task 3 `getChoice()`, registry `getDefaultInfo()`, `index.js` knowledge of whether a db is set.
- Produces: plugin `context-storage`; `GET /context-storage/config` → `{ active, activeSource: 'editor'|'env'|'built-in', saved, env, dbAvailable, restartNeeded }` where `env` is the valid env value or `null` and `restartNeeded = (resolved choice from saved/env/built-in) !== active`; `PUT /context-storage/config` with `{ saved: 'memory'|'db'|null }` → `200` same shape; `400 { error }` for anything else; `400 { error: 'Set TURSO_DATABASE_URL or DATABASE_URL to use the database store' }` for `saved: 'db'` when no db; `500 { error: 'Could not save the context storage setting' }` on save failure (logged). Both routes `RED.auth.needsPermission('settings.write')`.

- [ ] **Step 1: Failing integration test.** Boot Node-RED in-process like `test/integration.test.js` (express resolved from node-red, temp userDir, plugin symlinked into `<userDir>/node_modules/node-red-context-storage`, `adminAuth` with a static token) but **with a real Turso file database**: `TURSO_DATABASE_URL=file:<tmp>/ctx.db`, `storageModule` = the repo's `dbstorage.js`, `settings.contextStorage` from Task 3. Flows: an inject → function `flow.set('count', (flow.get('count','db')||0)+1, 'db'); global.set('g', 'x', 'db'); return msg;`. Assert:
  - after one inject run and `RED.stop()` (close flushes), a second boot with the same DB file sees `flow.get('count','db') === 1` and `global.get('g','db') === 'x'` (read via the editor's context API `GET /red/context/global/g?store=db` or a function node writing to an http response — builder's choice).
  - `PUT /red/context-storage/config {saved:'db'}` → `200`, `restartNeeded: true`, `active: 'memory'`; after restart `active: 'db'`, `activeSource: 'editor'`, plain `flow.set('p', 1)` lands in the DB.
  - `PUT {saved:'nope'}` → `400`; without token → `401`.
  - with `db` unset (file storage boot): `PUT {saved:'db'}` → `400` with the message above; `dbAvailable: false`.
  - deleting the flow tab and deploying, then restart → its `db` values are gone (clean).
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement** the plugin runtime.
- [ ] **Step 4:** `npm test` → PASS (whole suite, no stray processes or files).
- [ ] **Step 5: Commit** `Add the context storage settings API`.

### Task 5: Editor tab

**Files:**
- Create: `plugins/context-storage/context-storage.html`
- Test: manual (no browser automation is guaranteed); syntax check via `node --check` on the extracted script; if `puppeteer-core` and Chrome are available, an optional headless check is welcome but not committed.

**Interfaces:**
- Consumes: Task 4 API (relative URL `context-storage/config`).

- [ ] **Step 1: Implement** with `RED.plugins.registerPlugin('context-storage', { onadd () { RED.userSettings.add({ id: 'context-storage', title: 'Context storage', get: buildPane, close () {} }) } })`, matching the spec's sketch and copy: three radio options (Memory – fast, lost on restart / Database – kept across restarts / Use the server setting (CONTEXT_STORAGE = <env or "not set">)), "Now using: <Memory|Database> (from <your choice|the server setting|the built-in default>)", the restart warning with the Render hint only when `restartNeeded`, the per-call tip (`flow.set('count', 5, 'db')`, `flow.get('count', 'db')`), Database option disabled with the API's message when `!dbAvailable`, Save disabled while saving, `RED.notify('Context storage saved', 'success')`, server errors shown inline, all text via `.text()`/`.val()`. Use the same editor CSS classes as `plugins/protected-urls/protected-urls.html`.
- [ ] **Step 2: Verify:** `node --check` on the extracted script; boot Node-RED, `curl` `GET /red/plugins` (with `Accept: text/html` and a token) contains the tab code; exercise GET/PUT with curl. Write the manual click-through checklist into the report.
- [ ] **Step 3: Commit** `Add the Context storage settings tab`.

### Task 6: Student docs

**Files:**
- Modify: `README.md`

- [ ] **Step 1:** Add a section "Keeping flow and global values across restarts" (README voice, no jargon) covering: what `flow`/`global` context is in one line; the two stores; per-call use (`flow.set('count', 5, 'db')`, `flow.get('count', 'db')`) and the store dropdown in Change/Inject nodes; choosing the default (menu → Settings → Context storage, or `CONTEXT_STORAGE`), that it needs a restart (Render: Manual Deploy → Restart service); limits: values must be JSON-friendly, saved every 5 s (`CONTEXT_FLUSH_SECONDS`), the last few seconds before a restart or during a deploy can be lost, 1 MB per value; needs a database (without one, `db` acts like memory). Add `CONTEXT_STORAGE` and `CONTEXT_FLUSH_SECONDS` to the README's Configuration table, matching its format.
- [ ] **Step 2:** Cross-check every name, path and number against the code (`grep`), run `npm test` once.
- [ ] **Step 3: Commit** `Document storing context in the database`.
