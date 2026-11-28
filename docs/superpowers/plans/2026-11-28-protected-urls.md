# Protected URLs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a student protect chosen URLs (dashboard, `http in`, `websocket in`) behind a login page, managed from a "Protected URLs" tab in the Node-RED editor's User Settings.

**Architecture:** One guard module (shared instance) holds the rules in memory and exposes an Express middleware (`settings.httpNodeAuth`, plus `middleware` on each `httpStatic` entry, since Node-RED 5.0.9 has no `httpStaticMiddleware` setting), a socket.io middleware (`settings.dashboard.ioMiddleware`) and a ws `verifyClient` (`settings.webSocketNodeVerifyClient`). A local Node-RED plugin package adds the editor tab and admin API that read and save the rules through the guard. Rules persist in a new `protection` column of `eConfigs`, or in a gitignored file without a DB.

**Tech Stack:** Node.js ≥ 22.9, Node-RED 5.0.9, `node:test`, `bcryptjs` 3.0.3, jQuery (editor side), `@flowfuse/node-red-dashboard` 1.37.x (optional, not a dependency).

**Spec:** [docs/superpowers/specs/2026-11-28-protected-urls-design.md](../specs/2026-11-28-protected-urls-design.md)

## Global Constraints

- Node `>=22.9`. Tests use built-in `node:test` and `node:assert/strict`, run by `npm test` = `node --test test/`.
- Only new runtime dependency: `bcryptjs` pinned `3.0.3` (same as Node-RED, so it dedupes). Install with `--registry https://registry.npmjs.org`; `package-lock.json` must contain only registry.npmjs.org URLs.
- No folder named `lib/` anywhere (`.gitignore` ignores `lib/` at any depth). Plugin code lives in `plugins/protected-urls/src/`.
- Login routes: `GET|POST /_auth/login`, `GET /_auth/logout`, relative to `httpNodeRoot`.
- Cookie name `nr_auth`; `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when `X-Forwarded-Proto` is `https` or `req.secure`; lifetime 7 days.
- Viewer password minimum 8 characters; stored only as a bcrypt hash; never returned by any API.
- Editor account = `NODE_RED_USERNAME` / `NODE_RED_PASSWORD`, compared with `loginGuard.safeEqual`.
- The editor root (`httpAdminRoot`, `/red`) and `/_auth/*` are never protected.
- No-DB storage file: `<userDir>/.config.protection.json` (already gitignored by `.config.*.json`).
- Admin API: `GET` / `PUT` `<httpAdminRoot>/protected-urls/config`, guarded by `RED.auth.needsPermission("settings.write")`.
- Commits: personal repo identity (`git config user.email` = the personal address), **no** Co-Authored-By / AI footer (project memory overrides the default attribution).

## Review Focus

1. **Encoded or odd path spellings** (`/%64ashboard`, `//dashboard`, `/dashboard/./x`, `/dashboard/../open`): expected to be matched against the decoded, slash-collapsed path, so none of them slip past a `/dashboard` rule; paths with `.`/`..` segments, encoded `/` or `\`, or a malformed `%` escape get `400` (implemented that way: Express routes the raw path, so such URLs can't be judged safely). Test in Task 1 and Task 5.
2. **`next` redirect abuse** (`//evil.com`, `/\evil.com`, `https://evil.com`, `javascript:`): expected to redirect to `/`. Test in Task 6.
3. **Viewer username same as editor username**: expected to log in if the password matches either account, without telling which one failed. Test in Task 5.
4. **Enable with no account at all** (editor env vars unset, no viewer): server refuses `enabled: true` with a clear error, so nothing claims to be protected while it isn't. Test in Task 5.
5. **`POST` / JSON / XHR to a protected `http in` without auth**: expected `401` + `WWW-Authenticate`, never a `302` to an HTML page an API client can't use. Test in Task 5.

---

## File map

| File | Responsibility |
|---|---|
| `plugins/protected-urls/package.json` | Local Node-RED plugin package (`node-red-protected-urls`) |
| `plugins/protected-urls/src/paths.js` | Pattern normalise / validate / match / overlap; request path cleaning |
| `plugins/protected-urls/src/session.js` | Signed cookie tokens and password fingerprints |
| `plugins/protected-urls/src/store.js` | Load/save config in DB column or JSON file |
| `plugins/protected-urls/src/pages.js` | HTML for login, logged-out and starting-up pages |
| `plugins/protected-urls/src/guard.js` | State, credential checks, HTTP middleware, login routes, socket and ws checks |
| `plugins/protected-urls/src/index.js` | Singleton `getGuard()` + `apply(settings, opts)` wiring |
| `plugins/protected-urls/protected-urls.js` | Plugin runtime: admin API, dashboard base discovery |
| `plugins/protected-urls/protected-urls.html` | Editor User Settings tab |
| `loginguard.js` | Refactored: reusable limiter shared by editor and guard |
| `pgutil.js`, `tursoutil.js` | `protection` column |
| `settings.js`, `package.json`, `README.md` | Wiring, deps, student docs |
| `test/*.test.js` | Unit + integration tests |

---

### Task 1: Path rules + test setup

**Files:**
- Create: `plugins/protected-urls/package.json`, `plugins/protected-urls/src/paths.js`
- Modify: `package.json` (add `"test": "node --test test/"`)
- Test: `test/paths.test.js`

**Interfaces:**
- Produces:
  - `normalizePattern(p: string) -> string` (trim; strip one trailing `/*`; strip trailing `/` except root)
  - `validatePatterns(list: string[]) -> { patterns: string[], errors: { index: number, message: string }[] }`
  - `cleanRequestPath(raw: string) -> string | null` (percent-decode, collapse `//`; `null` on malformed escape, `.`/`..` segments, or encoded `/` `\`)
  - `matches(patterns: string[], path: string) -> boolean` (segment prefix match)
  - `overlaps(pattern: string, base: string) -> boolean` (either is a segment prefix of the other)
  - `isAlwaysPublic(path: string, adminRoot: string) -> boolean` (`adminRoot` and below, `/_auth` and below)

- [ ] **Step 1: Create `plugins/protected-urls/package.json`**: `{"name":"node-red-protected-urls","version":"1.0.0","private":true,"node-red":{"plugins":{"protected-urls":"protected-urls.js"}}}`. Add `"test": "node --test test/"` to root `package.json` scripts.
- [ ] **Step 2: Write failing tests** in `test/paths.test.js`:

```js
assert.equal(normalizePattern('/someotherurls/*'), '/someotherurls')
assert.equal(normalizePattern(' /dashboard/ '), '/dashboard')
assert.equal(normalizePattern('/'), '/')
assert.deepEqual(validatePatterns(['dashboard', '/a b', '/x', '/x/']).errors.map(e => e.index), [0, 1, 3]) // no leading /, space, duplicate after normalising
assert.equal(matches(['/dashboard'], '/dashboard'), true)
assert.equal(matches(['/dashboard'], '/dashboard/page1'), true)
assert.equal(matches(['/dashboard'], '/dashboards'), false)
assert.equal(matches(['/'], '/anything'), true)
assert.equal(cleanRequestPath('/%64ashboard'), '/dashboard')
assert.equal(cleanRequestPath('//dashboard/x'), '/dashboard/x')
assert.equal(cleanRequestPath('/dashboard/./x'), null)
assert.equal(cleanRequestPath('/dashboard/../open'), null)
assert.equal(cleanRequestPath('/%E0%A4%A'), null)
assert.equal(overlaps('/dashboard/grades', '/dashboard'), true)
assert.equal(overlaps('/', '/dashboard'), true)
assert.equal(overlaps('/api', '/dashboard'), false)
assert.equal(isAlwaysPublic('/red/settings', '/red'), true)
assert.equal(isAlwaysPublic('/_auth/login', '/red'), true)
assert.equal(isAlwaysPublic('/redirect', '/red'), false)
```

- [ ] **Step 3:** `npm test` → FAIL (module not found).
- [ ] **Step 4: Implement `paths.js`.** Matching is case-insensitive (Express routes are). Validation messages are short and beginner-readable, e.g. `"Must start with /"`, `"No spaces allowed"`, `"Already in the list"`.
- [ ] **Step 5:** `npm test` → PASS.
- [ ] **Step 6: Commit** `Add path rules for protected URLs`.

### Task 2: Signed session tokens

**Files:**
- Create: `plugins/protected-urls/src/session.js`
- Test: `test/session.test.js`

**Interfaces:**
- Produces:
  - `COOKIE_NAME = 'nr_auth'`, `MAX_AGE_MS = 7 * 24 * 3600 * 1000`
  - `fingerprint(material: string, secret: string) -> string` (HMAC-SHA256, base64url, first 16 chars)
  - `sign({ account: 'editor'|'viewer', exp: number, fp: string }, secret: string) -> string` (`base64url(json).base64url(hmac)`)
  - `verify(token: string, secret: string, now: number) -> { account, exp, fp } | null`
  - `newSecret() -> string` (32 random bytes, base64)

- [ ] **Step 1: Failing tests:** round-trip `sign`→`verify` returns the payload; tampered payload → `null`; wrong secret → `null`; `now > exp` → `null`; garbage strings (`''`, `'a.b'`, `'..'`) → `null` without throwing; `fingerprint('x', s) !== fingerprint('y', s)`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement** with `crypto.createHmac` and `crypto.timingSafeEqual` (compare equal-length buffers only).
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add signed session tokens for protected URLs`.

### Task 3: Shared login rate limiter

**Files:**
- Modify: `loginguard.js`
- Test: `test/loginguard.test.js`

**Interfaces:**
- Produces (added exports; existing `middleware` and `safeEqual` keep their behaviour):
  - `createLimiter({ maxFails, maxTotalFails, lockMs }) -> { check(ip, now) -> { blocked: boolean, retryAfter: number }, fail(ip, { global: boolean }, now), succeed(ip) }`
  - `limiter`: the single instance built from the existing env vars, used by `middleware` and by the guard
  - `clientIp(req) -> string`, `FAIL_DELAY_MS: number`

- [ ] **Step 1: Failing tests:** with `{maxFails:2,maxTotalFails:3,lockMs:1000}`: two `fail('a',{global:true})` → `check('a').blocked`; `check('b')` not blocked; a third global fail from `'c'` → `check('b').blocked`; `fail('d',{global:false})` ×3 from three IPs never blocks `'e'`; `succeed('a')` clears `'a'` only when not globally blocked; `check` after `lockMs` → not blocked; `retryAfter` is whole seconds > 0 when blocked.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Refactor** the existing middleware to use `limiter`. `LOGIN_GUARD=false` still sets `middleware` to `null` and makes `limiter.check` always unblocked.
- [ ] **Step 4:** `npm test` → PASS. Also `node -e "require('./loginguard')"` → no error.
- [ ] **Step 5: Commit** `Share the login rate limiter`.

### Task 4: Config storage

**Files:**
- Create: `plugins/protected-urls/src/store.js`
- Modify: `pgutil.js` (`ALTER TABLE "eConfigs" ADD COLUMN IF NOT EXISTS protection text;` next to `sessions`, and `'protection'` in `CONFIG_COLUMNS`), `tursoutil.js` (same pattern as `sessions` at line ~74, and `CONFIG_COLUMNS`)
- Test: `test/store.test.js`

**Interfaces:**
- Consumes: `db.loadConfig(appName) -> row|null`, `db.saveConfig(appName, { protection })` from `db.js`
- Produces: `createStore({ db: object|null, appName: string, filePath: string }) -> { load(): Promise<Config|null>, save(config: Config): Promise<void> }`
- `Config = { enabled: boolean, paths: string[], viewer: { username: string, passwordHash: string } | null, secret: string }`

- [ ] **Step 1: Failing tests:** file mode (temp dir): `load()` → `null` when no file; `save(c)` then `load()` deep-equals `c`; file written with mode `0o600`. DB mode with a fake `db` object: `save` calls `saveConfig(appName, { protection: c })` with no other keys; `load` returns `row.protection`; `load` returns `null` when row is `null` or has no `protection`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** File writes go to a temp file then `rename` (no half-written file on crash).
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Store protected-URL config in the database`.

### Task 5: Guard core: state, accounts, HTTP checks

**Files:**
- Create: `plugins/protected-urls/src/guard.js`, `plugins/protected-urls/src/pages.js` (only `renderStarting()` in this task)
- Modify: root `package.json` (`"bcryptjs": "3.0.3"`)
- Test: `test/guard-http.test.js`

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `createGuard({ store, limiter, adminRoot: string, editorAccount: () => ({ username, password }) | null, now?: () => number }) -> Guard` with:
  - `load(): Promise<void>`: retries with backoff 1 s doubling to max 30 s until success; generates and saves `secret` if missing.
  - `ready: boolean`
  - `getPublicConfig() -> { enabled, paths, viewer: { username, hasPassword: true } | null, editorLoginConfigured: boolean, dashboardBases: string[] }`
  - `update({ enabled: boolean, paths: string[], viewer: { username: string, password?: string } | null }) -> Promise<{ ok: true } | { ok: false, errors: { field: string, index?: number, message: string }[] }>` (omitted `password` keeps the existing hash; bcrypt cost 10)
  - `setDashboardBases(bases: string[])`
  - `checkRequest({ path: string, headers: object }) -> 'public' | 'ok' | 'denied'` (shared by HTTP, socket.io and ws checks)
  - `httpMiddleware(req, res, next)`, `staticMiddleware(req, res, next)`
  - `onChange(fn)`: called after a successful `update` (used in Task 7)

- [ ] **Step 1: Failing tests** (build `Guard` with an in-memory store and a fake clock; drive `httpMiddleware` with an `express()` app + `http` request helper, or plain mock req/res):
  - before `load()` resolves: any node route → `503` with the starting page; `staticMiddleware` → `next()`.
  - after load, `staticMiddleware` applies the same rules as `httpMiddleware`: with `/images` listed, `GET /images/favicon-64.png` (`Accept: text/html`) → `302`. With `/` listed, `GET /` → `302`; Render's health check treats 3xx as healthy, so this is allowed.
  - protection off, or path not listed → `next()`.
  - listed path, no auth, `GET` with `Accept: text/html` → `302` to `/_auth/login?next=%2Fdashboard`.
  - listed path, no auth, `POST` with `Content-Type: application/json` → `401`, header `WWW-Authenticate: Basic realm="Protected"`.
  - valid `Authorization: Basic` for editor → `next()`; for viewer → `next()`; wrong → `401` and counts as `limiter.fail(ip, { global: false })` per-IP, and also globally when the header's username is the editor's; after per-IP limit → `429` with `Retry-After`.
  - valid `nr_auth` cookie → `next()`; cookie whose `fp` no longer matches (viewer password changed via `update`) → treated as no auth.
  - viewer username equal to editor username: either password works.
  - `/%64ashboard` with `/dashboard` listed → treated as protected; `/%E0%A4%A` → `400`.
  - `/red/...` and `/_auth/...` → never `302`/`401` from the protection check.
  - `update({ enabled: true, paths: ['/x'], viewer: null })` with `editorAccount` returning `null` → `{ ok: false }` with a `field: 'enabled'` error; viewer password of 7 chars → `field: 'viewer.password'` error; bad pattern → `field: 'paths', index`.
  - `getPublicConfig()` never contains `passwordHash` or `secret` (assert on `JSON.stringify` output).
  - an exception inside the check → `500`, never `next()`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** Use `cleanRequestPath(req.path)`. A request counts as a browser page load when method is `GET`/`HEAD` and `Accept` includes `text/html`. `editorAccount` is called per request so env changes after start are seen. Fingerprint material: editor → `NODE_RED_USERNAME + ':' + NODE_RED_PASSWORD`; viewer → `passwordHash`.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add the protected-URL guard`.

### Task 6: Login page and logout

**Files:**
- Modify: `plugins/protected-urls/src/guard.js`, `plugins/protected-urls/src/pages.js`
- Test: `test/guard-login.test.js`

**Interfaces:**
- Consumes: `Guard` from Task 5.
- Produces: `pages.renderLogin({ next: string, error?: string }) -> string`, `pages.renderLoggedOut() -> string`; `safeNext(raw: string) -> string` exported from `guard.js`.

- [ ] **Step 1: Failing tests:**
  - `GET /_auth/login?next=/dashboard` → `200` HTML containing a form posting to `login` (relative, so it works under any `httpNodeRoot`) and a hidden `next` field with `/dashboard`, HTML-escaped.
  - `POST /_auth/login` (urlencoded `username`, `password`, `next`) with good creds → `302` to `next`, `Set-Cookie` with `nr_auth=`, `HttpOnly`, `SameSite=Lax`, `Max-Age=604800`; adds `Secure` when `X-Forwarded-Proto: https`.
  - bad creds → `401` page with error text "Wrong username or password", after `FAIL_DELAY_MS` (inject `0` in tests), and `limiter.fail(ip, { global: true })`; blocked → `429` page "Too many failed logins. Try again in N minutes."
  - `Origin` header present and not matching `Host` → `403`.
  - body larger than 4 KB → `413`.
  - `safeNext`: `'/dashboard?x=1'` → same; `'//evil.com'`, `'/\\evil.com'`, `'https://evil.com'`, `'javascript:alert(1)'`, `''` → `'/'`.
  - `GET /_auth/logout` → clears cookie (`Max-Age=0`) and returns the logged-out page with a "Log in again" link.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** Parse the body with `URLSearchParams` from the raw stream (no body-parser dependency). Pages are self-contained HTML (inline CSS, the Node-RED icon from `/images/node-red-icon.svg`), light and dark via `prefers-color-scheme`, readable at phone width.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add login and logout pages`.

### Task 7: Dashboard socket and `websocket in` checks

**Files:**
- Modify: `plugins/protected-urls/src/guard.js`
- Test: `test/guard-sockets.test.js`

**Interfaces:**
- Consumes: `checkRequest`, `onChange`, `setDashboardBases` from Task 5.
- Produces: `ioMiddleware(socket, next)`, `verifyClient(info, cb)` on `Guard`.

- [ ] **Step 1: Failing tests** (fake socket: `{ handshake: { headers, xdomain, url }, client: { conn: { request: { url }, close() } }, disconnect(), id }`):
  - default checks kept: request URL containing `transport=websocket` → `conn.close()` called, `next` not called; `xdomain: true` → `disconnect(true)`.
  - dashboard base `/dashboard`, patterns `['/dashboard/grades']`, no cookie → `next(err)` with `err.message === 'Unauthorized'`; with valid cookie → `next()`; patterns `['/api']` → `next()` without auth.
  - socket base taken from the handshake path (`/dashboard/socket.io/...` → `/dashboard`), with `setDashboardBases` as the source of truth when it lists more than one base.
  - after a viewer-authenticated socket connects, `update({ ..., viewer: null })` → that socket's `disconnect(true)` called; an editor-authenticated socket stays.
  - `verifyClient({ req: { url: '/ws/live', headers: {} } }, cb)` with `/ws/live` listed → `cb(false, 401)`; with valid cookie → `cb(true)`; not listed → `cb(true)`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** Keep a `Map<socket.id, { socket, account, base }>`, removing on `disconnect`. On `onChange`, re-run the check for each tracked socket with its stored account and disconnect those now denied.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Commit** `Protect dashboard sockets and websocket nodes`.

### Task 8: Plugin runtime, admin API and wiring

**Files:**
- Create: `plugins/protected-urls/src/index.js`, `plugins/protected-urls/protected-urls.js`
- Modify: `settings.js` (after the `adminAuth` block), root `package.json` (`"node-red-protected-urls": "file:plugins/protected-urls"`), `package-lock.json`
- Test: `test/integration.test.js`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `index.js`: `apply(settings, { db, userDir }) -> Guard` sets `settings.httpNodeAuth = guard.httpMiddleware`, each `settings.httpStatic[i].middleware = guard.staticMiddleware` (Node-RED 5.0.9 has no `httpStaticMiddleware` setting; `red.js` applies `httpStatic[i].middleware`), `settings.dashboard = Object.assign({}, settings.dashboard, { ioMiddleware: guard.ioMiddleware })`, `settings.webSocketNodeVerifyClient = guard.verifyClient`, then starts `guard.load()`; `getGuard() -> Guard` (throws a clear error if `apply` was never called).
  - `protected-urls.js`: `module.exports = function (RED) { ... }` registering plugin `protected-urls`, routes `GET`/`PUT` `/protected-urls/config` on `RED.httpAdmin` with `RED.auth.needsPermission('settings.write')`; `PUT` returns `400 { errors }` or `200 getPublicConfig()`; on `RED.events` `flows:started` → `guard.setDashboardBases(config.flows.filter(n => n.type === 'ui-base').map(n => n.path || '/dashboard'))`.
  - `settings.js`: `require('./plugins/protected-urls/src').apply(settings, { db, userDir: settings.userDir })`. Must run before `module.exports` is read by Node-RED; `appName` must already be set.

- [ ] **Step 1: Failing integration test.** Boot Node-RED in-process the way `red.js` does: temp `userDir` with a `flows.json` (`http in` `GET /secret` and `GET /open` → `http response`, and a `websocket in` on `/ws/live`), `node_modules/node-red-protected-urls` symlinked to `plugins/protected-urls`, `adminAuth` with a known user, `apply(settings, { db: null, userDir })`, then `app.use('/red', RED.httpAdmin)`, `app.use('/', settings.httpNodeAuth)`, `app.use('/', RED.httpNode)`. Assert:
  - `GET /secret` → `200` before any config.
  - get an admin token (`POST /red/auth/token`, `client_id=node-red-editor`, `grant_type=password`, `scope=*`); `PUT /red/protected-urls/config` with `{ enabled: true, paths: ['/secret'], viewer: { username: 'class', password: 'classpass1' } }` → `200`, body has no `passwordHash`.
  - without restart: `GET /secret` (`Accept: text/html`) → `302`; `GET /open` → `200`; `curl -u class:classpass1`-style Basic → `200`; login POST → cookie → `GET /secret` with cookie → `200`.
  - `PUT` without token → `401`.
  - ws upgrade to `/ws/live` after adding it → refused without cookie.
  - `require.resolve` of the guard from `settings.js` and from the symlinked plugin give the same real path, and `getGuard()` from both is `===`.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement**, then `npm install --registry https://registry.npmjs.org bcryptjs@3.0.3` (if not done in Task 5) and `npm install` to link the plugin. Check `grep -c "registry.npmjs.org" package-lock.json` > 0 and `grep -E "jfrog|artifactory" package-lock.json` → no output.
- [ ] **Step 4:** `npm test` → PASS. `npm start` with `.env` unset DB vars → log shows the plugin loaded and no errors.
- [ ] **Step 5: Commit** `Wire the protected-URL guard and admin API`.

### Task 9: Editor "Protected URLs" tab

**Files:**
- Create: `plugins/protected-urls/protected-urls.html`
- Test: manual (editor UI), checklist below

**Interfaces:**
- Consumes: admin API from Task 8 (`GET`/`PUT protected-urls/config`, relative URL so `$.ajax` uses the editor's auth header).

- [ ] **Step 1: Implement** `RED.plugins.registerPlugin('protected-urls', { onadd() { RED.userSettings.add({ id: 'protected-urls', title: 'Protected URLs', get: buildPane, close }) } })`. Layout and copy follow the spec's panel sketch: enable checkbox; URL list built with `RED.editableList` (add / delete rows); tip line; "Who can log in" with editor login (always) and viewer username / password (placeholder "leave blank to keep" when `hasPassword`), "Remove viewer login" button; Save button. Show server `errors` inline next to the field / row they name. Under any pattern that `overlaps` a `dashboardBases` entry but isn't equal to it, show: "This dashboard shares one live connection, so all its pages will need a login." When `editorLoginConfigured` is false, show the warning that the editor itself is public. When there's no editor login and no viewer, the enable checkbox is disabled. Success → `RED.notify('Protected URLs saved', 'success')`. Use editor CSS classes (`red-ui-settings-section`, `red-ui-button`) so light and dark both work.
- [ ] **Step 2: Manual check** with `npm start`, editor at `http://localhost:1880/red`, log in, open Settings → Protected URLs:
  - add `/secret`, save → notification; open `/secret` in a private window → login page; log in → page loads; `/_auth/logout` → logged-out page.
  - type `dashboard` (no `/`) → inline error on that row, nothing saved.
  - set a viewer with a 7-char password → inline error.
  - reopen the tab → saved values shown, password field empty with "leave blank to keep".
  - toggle editor theme to dark → panel readable.
- [ ] **Step 3: Commit** `Add the Protected URLs settings tab`.

### Task 10: Dashboard check and student docs

**Files:**
- Modify: `README.md`
- Test: manual with `@flowfuse/node-red-dashboard` installed from the palette

- [ ] **Step 1: Manual dashboard check:** install the dashboard from the palette, deploy a page with a gauge fed by an inject every second. Protect `/dashboard/page1` only → the panel shows the shared-connection note; open `/dashboard/page2` in a private window → page shell loads, no live data, browser devtools shows the socket.io handshake refused; log in → live data. Remove the viewer while a viewer is watching → their page drops to the login on reconnect.
- [ ] **Step 2: README section "Protecting your dashboard and URLs"** for beginners: where the tab is (menu → Settings → Protected URLs), what `/dashboard` vs `/dashboard/page1` means (with the shared-connection note), who can log in, how to log out (`/_auth/logout`), how scripts call a protected URL (`curl -u user:pass`), and that `websocket in` paths work too.
- [ ] **Step 3: Commit** `Document protected URLs for students`.

### Task 11: Show the logged-in account on dashboards

Added 2026-11-28 at the user's request (FlowFuse's `@flowfuse/node-red-dashboard-2-user-addon` only works inside FlowFuse). Runs after Task 10; depends on Tasks 5, 7 and 8.

**Files:**
- Create: `plugins/protected-urls/src/dashboard-hooks.js`
- Modify: `plugins/protected-urls/protected-urls.js` (register a second plugin), `plugins/protected-urls/protected-urls.html` (editor-side registration), `plugins/protected-urls/src/guard.js` (add `identify`), `README.md`
- Test: `test/dashboard-hooks.test.js`

**Interfaces:**
- Consumes: `Guard` (Tasks 5–7), `session.verify`, `COOKIE_NAME`.
- Produces:
  - `guard.identify(headers) -> { account: 'editor'|'viewer', username: string } | null`: **synchronous**, from a valid `nr_auth` cookie only (same validity rules as the request check: allowed account, account exists, fingerprint matches). Basic headers are not used here, because the dashboard hooks are synchronous and viewer checks need bcrypt.
  - `createDashboardHooks({ guard, httpNodeRoot }) -> { onSetup(config, req, res), onAddConnectionCredentials(conn, msg) }`
  - `user` object shape, matching the FlowFuse add-on's field names so its examples work: `{ userId: account, username, name: username, account }`.

Facts from `@flowfuse/node-red-dashboard` 1.37.0 (`nodes/config/ui_base.js`, `nodes/utils/index.js`, `ui_base.html`):
- Runtime plugins are found with `RED.plugins.getByType('node-red-dashboard-2')` and their `hooks` object is called synchronously.
- `onSetup(config, req, res)` result is **shallow-merged** into the `/_setup` response, so returning `socketio` replaces the dashboard's `socketio.path`. The hook must return `{ socketio: { path, auth: { user } } }` with `path` recomputed exactly as the dashboard does: `path.posix.join(httpNodeRoot, config.path, 'socket.io')`, with a leading `/` added if missing. With no logged-in user, return `{}`.
- `onAddConnectionCredentials(conn, msg)` must return the msg. It runs only when the `ui-base` has `includeClientData` (default true). It sets `msg._client.user` from `conn.handshake.headers`.
- The editor lists a plugin under the dashboard's "Client Data" sidebar when the editor-side plugin of type `node-red-dashboard-2` has `auth: true`; it shows `plugin.description`.

- [ ] **Step 1: Failing tests:**
  - `identify` with a valid viewer cookie → `{ account: 'viewer', username: 'class' }`; with no cookie, a tampered cookie, a removed viewer, or a changed viewer password → `null`.
  - `onSetup({ path: '/dashboard' }, req)` with a valid cookie, `httpNodeRoot: '/'` → `{ socketio: { path: '/dashboard/socket.io', auth: { user: { userId: 'viewer', username: 'class', name: 'class', account: 'viewer' } } } }`; with `httpNodeRoot: '/api'` → path `/api/dashboard/socket.io`; no cookie → `{}`.
  - `onAddConnectionCredentials(conn, { payload: 1 })` with a cookie in `conn.handshake.headers` → returns the same msg with `_client.user` set, keeping existing `_client` fields; without a cookie → msg unchanged apart from no `user`; never throws when `conn.handshake` is missing.
- [ ] **Step 2:** `npm test` → FAIL.
- [ ] **Step 3: Implement.** In `protected-urls.js` add `RED.plugins.registerPlugin('protected-urls-dashboard', { type: 'node-red-dashboard-2', hooks: createDashboardHooks({ guard: getGuard(), httpNodeRoot: RED.settings.httpNodeRoot || '/' }) })`. In `protected-urls.html` add the editor-side `RED.plugins.registerPlugin('protected-urls-dashboard', { type: 'node-red-dashboard-2', auth: true, description: 'Protected URLs login (msg._client.user)' })`.
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5: Manual check** with the dashboard installed: protect `/dashboard`, log in as the viewer, add a `ui-template` using the README snippet → the app bar shows "Logged in as class" and a working **Log out** link to `/_auth/logout`; a `ui-button` → `debug` (complete msg) shows `msg._client.user.account === 'viewer'`. The dashboard's Client Data sidebar lists the plugin.
- [ ] **Step 6: README:** add to the student section a ready-to-paste `ui-template` (Teleport to `#app-bar-actions`, shows `setup.socketio.auth.user.username` and a Log out link) and one line on `msg._client.user` in flows, plus the limit: it shows "editor" or the shared viewer name, not individual students.
- [ ] **Step 7: Commit** `Show the logged-in account on dashboards`.
