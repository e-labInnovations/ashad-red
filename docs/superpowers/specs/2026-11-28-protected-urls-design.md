# Protected URLs: design

Date: 2026-11-28

## Intent

This project is a Node-RED template that beginners (students) deploy to Render. They build
dashboards (`@flowfuse/node-red-dashboard`) and `http in` endpoints, and today those are public to
anyone who knows the URL. The editor itself is already behind a login.

Students should be able to put chosen URLs behind a login **from inside the editor**, with no env
vars and no editing of `settings.js`. The target user has never written Express middleware.

## Goals

- A **Protected URLs** tab in the editor's User Settings dialog (the gear / `Settings` menu).
- In it: a list of URL patterns, e.g. `/dashboard`, `/something`, `/someotherurls/*`.
- Any request matching a pattern needs a login. Everything else stays public.
- Two accounts can log in:
  - **Editor account**: `NODE_RED_USERNAME` / `NODE_RED_PASSWORD`, always accepted.
  - **Viewer account** (optional): username + password set in the panel, so a student can share
    the dashboard with classmates or a teacher without giving away the editor password.
- Login is a **styled login page** (not the browser Basic Auth popup), with a session cookie and
  a logout link.
- Scripts and API callers (`curl`, webhooks) can still reach protected paths with an
  `Authorization: Basic` header.
- Changes apply immediately, without a restart, and survive restarts and redeploys.

## Non-goals

- Several viewer accounts, or a different account per path.
- Roles or per-user permissions inside the dashboard.
- OAuth / SSO / "Log in with Google".
- Protecting the editor or its admin API (`/red`); it already has its own login.

## Anti-goals (a failure even if it works)

- A student locks themselves out of the **editor** through this feature.
- The viewer password is stored or sent back in plain text.
- A protected dashboard page shows the login, but its live data socket still streams to anyone.
- A typo in the panel crashes Node-RED or makes every URL public without saying so.
- Beginners need to understand cookies, CSRF, or bcrypt to use it.

## Constraints and facts found in the code

- Node-RED 5.0.9, started with `node-red/red.js --settings ./settings.js`. `userDir` is the repo
  root. Editor is at `httpAdminRoot: '/red'`. `httpNodeRoot` is the default `/`.
  `httpStatic` serves `public/` at `/`.
- **`httpNodeMiddleware` does not cover the dashboard.** In Node-RED 5 it is only applied by the
  `http in` node (`@node-red/nodes/core/network/21-httpin.js`).
- **`httpNodeAuth` written as a function does.** `red.js` mounts it with
  `app.use(settings.httpNodeRoot, settings.httpNodeAuth)` before `RED.httpNode`, so it runs first
  for every node route, including dashboard routes and `http in`. It is set once at startup, so it
  must read the current rules from memory on each request.
- `httpStatic` routes (`public/`) are mounted after the node routes and are not covered by
  `httpNodeAuth`. Node-RED 5.0.9 has no `httpStaticMiddleware` setting. The guard is attached as `middleware`
  on each `httpStatic` entry instead (`red.js` applies `httpStatic[i].middleware`).
- **The dashboard's socket.io server is attached straight to the HTTP server, not to Express.**
  Express middleware never sees it. Dashboard 1.37.0 (`nodes/config/ui_base.js`) reads
  `settings.dashboard.ioMiddleware`. If it is set, it **replaces** the dashboard's default socket
  check: reject `transport=websocket` on first connect, and reject cross-domain handshakes. Our
  ioMiddleware must keep both checks and add the cookie check. Browsers send same-origin cookies
  on the socket.io handshake, so cookie auth works there.
- Storage: Turso, Postgres, or local files ([db.js](../../../db.js)). The `eConfigs` row per
  `appName` already holds `settings` and `sessions` columns, written column by column by
  `saveConfig`. Node-RED owns the `settings` column, so this feature must not write into it.
  With no database, Node-RED falls back to files in `userDir`.
- Render's disk is wiped on restart, so config must live in the DB when there is one.
- `bcryptjs` already ships with Node-RED. `cookie` and `cookie-parser` are also present in its
  dependency tree, but should not be relied on as transitive deps (see Builder's calls).
- [loginguard.js](../../../loginguard.js) rate-limits failed editor logins on
  `POST /red/auth/token` only. Its counting logic should be reused for the new login form.
- Lockfile must only reference registry.npmjs.org (existing project rule).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Browser Basic Auth popup | Least code, works for curl. No logout, can't be styled. |
| **B** | **Styled login page + signed session cookie, Basic Auth header still accepted** | **Picked.** Friendlier for students, has logout, and cookies flow to the dashboard socket. About 3× the code of A. |
| C | Reuse the editor's login session | Not possible: the editor keeps its token in localStorage, so plain page loads never send it. |

The user picked **B**. Accounts: editor account always works, plus an optional viewer account
(user chose "both").

Where the settings live: an editor plugin with a User Settings tab (user asked for editor UI,
for beginners), instead of env vars.

## Design

### Pieces

1. **Guard module** (runtime, plain Node): holds the current rules in memory, matches paths,
   checks credentials, signs and verifies cookies, serves the login and logout routes. Exports:
   - an Express middleware for `settings.httpNodeAuth`
   - a socket.io middleware for `settings.dashboard.ioMiddleware`
   - `load()` / `save(config)` for persistence
2. **Editor plugin** (a local Node-RED plugin package): the User Settings tab, plus admin API
   routes on `RED.httpAdmin` behind `RED.auth.needsPermission(...)` to read and save the config.
   It calls the guard module's `save()`, so changes apply at once.
3. **settings.js wiring**: `settings.httpNodeAuth = guard.httpMiddleware`,
   `settings.dashboard = { ioMiddleware: guard.ioMiddleware }`, and `guard.load()` at startup.

Both the plugin and `settings.js` must use **the same module instance** of the guard. The
plugin is installed from a local folder (`"file:..."` dependency, symlinked into
`node_modules`), and Node resolves symlinks to their real path, so requiring by real path from
both sides shares one instance. Verify this in a test.

### Config stored

```json
{
  "enabled": true,
  "paths": ["/dashboard", "/something", "/someotherurls/*"],
  "viewer": { "username": "class", "passwordHash": "$2a$10$..." },
  "secret": "<random 32 bytes, base64>"
}
```

- Stored in the DB in a new `eConfigs` column (e.g. `protection`), following the same pattern
  used to add `sessions`, including the migration for existing tables. Without a DB, stored in a
  gitignored JSON file in `userDir`.
- `secret` signs the session cookies. It is generated on first use, never shown in the panel,
  and never returned by the admin API.
- The admin API never returns `passwordHash`. It returns only whether a viewer password is set.

### Path matching

- Each pattern starts with `/` and is matched against `req.path` relative to `httpNodeRoot`.
- `/dashboard` matches `/dashboard` and anything under `/dashboard/`. It does not match
  `/dashboards`.
- A trailing `/*` means the same as no wildcard (`/someotherurls/*` = `/someotherurls`), kept
  because beginners will type it.
- Matching is case-insensitive, like Express routes (which ignore case by default). URLs with `.`/`..` segments or encoded `/` `\` get `400` while protection is on. Trailing slashes are ignored. Query strings
  are ignored.
- `/` alone means "protect everything under httpNodeRoot". Allowed, with a warning in the panel.
- The editor root (`/red`) and the login routes are never protected, even if a pattern matches,
  so the editor can't be locked out.

### Request flow (Express, `httpNodeAuth`)

1. Requests to the login routes (`/_auth/login`, `/_auth/logout`, plus the page's CSS) are
   handled by the guard and never reach flows.
2. If protection is off, or no pattern matches: `next()`.
3. A valid session cookie: `next()`.
4. A valid `Authorization: Basic` header for either account: `next()`.
5. Otherwise:
   - A browser page load (`GET` with `Accept: text/html`): redirect to
     `/_auth/login?next=<original path>`.
   - Anything else (API calls, XHR, `POST`): `401` with `WWW-Authenticate: Basic realm="..."`.

`/_auth/...` is namespaced so it won't collide with a student's own `http in` `/login`.

### Login page

- `GET /_auth/login` serves a small self-contained HTML page styled like the project: Node-RED
  icon, a heading showing the URL being opened, username, password, a submit button, and an
  error line.
- `POST /_auth/login` checks credentials against the editor account (constant-time compare,
  same as `settings.js`) or the viewer account (bcrypt compare). On success it sets the cookie
  and redirects to `next`.
- `next` must be a same-site relative path (starts with `/`, not `//`, no scheme), or the redirect
  goes to `/` (no open redirect).
- `GET /_auth/logout` clears the cookie and shows a "You are logged out" page.
- Failed logins go through the same per-IP and global rate limit as the editor
  (`loginguard.js`, refactored so both can use it). Locked out → `429` with a friendly message.
- **Failed `Authorization: Basic` headers on protected URLs (my call)** count toward the
  **per-IP** limit. When the username in the header is the editor's, they also count toward the
  global lock, so a protected URL can't be used as an unthrottled way to guess the editor
  password. A broken caller using a viewer or unknown username can't lock the student out.

### Session cookie

- Stateless, HMAC-signed with `secret`: holds the account (`editor` / `viewer`), an expiry, and a
  short fingerprint of that account's current password (hash). Changing the viewer password, or
  the editor password env var, invalidates existing cookies for that account.
- `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when the request came over HTTPS (Render sets
  `X-Forwarded-Proto`).
- Lifetime: 7 days.
- The login POST checks that the `Origin` header (when present) matches the host. Together with
  `SameSite=Lax`, that stops cross-site login forgery without a CSRF token.

### Dashboard socket (`dashboard.ioMiddleware`)

- Keeps the dashboard's default checks: reject a first connect with `transport=websocket`, and
  reject cross-domain handshakes.
- If the socket's path (the dashboard base path) matches a protected pattern, it requires a
  valid session cookie, or a valid Basic header, from `socket.handshake.headers`. Otherwise the
  socket is refused.
- If the dashboard isn't installed, this setting is simply unused.

- **Partial dashboard patterns (my call).** A dashboard has **one** socket for all its pages, at
  `<base>/socket.io`. So the socket requires login if any pattern **overlaps** the dashboard base
  in either direction: `/dashboard`, `/dashboard/grades`, or `/`. Protecting one page therefore
  locks the live data of the whole dashboard. Anonymous visitors to the other pages see the page
  shell with no live data. The panel shows a note under any pattern below a dashboard base:
  "This dashboard shares one live connection, so all its pages will need a login." The plugin
  learns the dashboard base path(s) from the `ui-base` config nodes in the deployed flows.
- **Open sockets after a change (my call).** The guard tracks each authenticated dashboard
  socket and the account it used. Saving the panel disconnects sockets that are no longer
  allowed: the viewer account removed or its password changed, protection now covering a path it
  didn't before. Browsers reconnect, then hit the login check. Logout does not kick other
  devices. A logged-out browser's own page reloads to the login page.

### `websocket in` nodes (my call)

`websocket in` / `websocket out` listeners use the HTTP server's `upgrade` event and bypass
Express. They are covered through `settings.webSocketNodeVerifyClient`, which runs the same path
match plus cookie / Basic check on the upgrade request. That makes it the third wiring point in
`settings.js`. Without this, a pattern like `/ws/live` would look saved but protect nothing.

### Editor panel (User Settings → "Protected URLs")

```
Protected URLs
─────────────────────────────────────────────
[x] Ask for a login on these URLs

  URL                                    
  [/dashboard              ] [🗑]
  [/api/*                  ] [🗑]
  [+ add URL]

  Tip: /dashboard also covers /dashboard/page1 …

Who can log in
  • Your editor login  (always)
  • Viewer login (optional, to share with others)
      Username [ class        ]
      Password [ ••••••••     ]  (set, leave blank to keep)
      [Remove viewer login]

Logged-in visitors see a "Log out" link at /_auth/logout
                                   [Save]
─────────────────────────────────────────────
```

- Built with `RED.userSettings.add({ id, title, get, close })` and plain jQuery, like the
  built-in tabs. Uses the editor's own CSS classes so it fits light and dark themes.
- Saving validates and shows clear inline errors: pattern must start with `/`, no spaces,
  no duplicates, viewer password at least 8 characters. Errors also come back from the server,
  which re-validates.
- If editor auth is not configured (`NODE_RED_USERNAME` / `NODE_RED_PASSWORD` unset), the panel
  shows a warning that the editor itself is public, and protection only works with a viewer login.
  If neither account exists, the "enable" box cannot be turned on.
- Saving sends one notification on success, e.g. "Protected URLs saved".
- Admin API: `GET` and `PUT` under the plugin's admin path, requiring
  `RED.auth.needsPermission("settings.write")` (or `"*"`).

### Failure behaviour

- Fail closed while the config is unknown: until `load()` has succeeded, every node route
  (and socket) answers `503`, except static files in `public/` (the home page keeps loading
  during a slow DB start) and `/_auth/health`, Render's health check path (see R23). The
  `503` with a short "starting up" page, never public content. A failed load is logged
  and retried with backoff. (Node-RED's own flows load from the same DB, so a DB outage already
  stops flows from serving; this only makes sure protected pages can't leak in that window.)
- No config stored yet (first run): protection is off, and that is the expected state.
- Invalid stored config (hand-edited): log it, ignore the bad entries, keep the valid ones.
- An exception inside the guard returns `500` for that request. It never falls through to `next()`.

## Builder's calls (left open on purpose)

- File and folder names (suggested: `plugins/protected-urls/` with `lib/guard.js`,
  `protected-urls.js`, `protected-urls.html`).
- Whether to add `cookie` as a direct dependency or parse/sign cookies with `crypto` by hand.
  Do not rely on transitive deps. `bcryptjs` likewise should be a direct dependency.
- Exact login page markup and copy, within "small, friendly, matches the project look".
- How `loginguard.js` is refactored to share counting between the editor and the new form.
- Whether the guard should also run on the `httpStatic` entry so files in `public/` can be
  protected. Suggested yes, it is cheap.

## Testing expectations

- Unit tests for path matching, cookie sign/verify/expiry/invalidation, `next` redirect
  sanitising, and credential checks.
- An integration test that boots Node-RED with this `settings.js` (file storage, no DB) and checks:
  a protected `http in` route returns 401 without auth, 200 with Basic auth; browser GET redirects
  to login; login POST sets the cookie; cookie then gives 200; an unprotected route stays public;
  `/red` is never redirected; saving through the admin API takes effect without a restart.
- A check with the dashboard installed that the socket.io handshake is refused without the cookie
  and accepted with it, including when only a sub-page pattern like `/dashboard/grades` is set,
  and that removing the viewer account disconnects a viewer's open socket.
- A `websocket in` node on a protected path refuses the upgrade without auth.
- Failed Basic headers on a protected URL get `429` after the per-IP limit; ones that use the
  editor username also count toward the global editor lock.
- Plugin and `settings.js` share one guard module instance (save via admin API → middleware
  sees the new rules).
- README section for students: where the tab is, what each field means, how to log out.

## Changes during implementation

- Node-RED 5.0.9 has no `settings.httpStaticMiddleware`. The guard is attached as `middleware` on each `httpStatic` entry.
- Path matching is case-insensitive (Express routes are case-insensitive by default), not case-sensitive.
- URLs containing `.`/`..` segments or encoded `/` `\` get `400` while protection is on.
- The login redirect `next` value is relative to the mount (`httpNodeRoot`).
- Failed Basic headers that use the editor username count toward the global lock.
- The dashboard socket base is pinned to the known dashboard bases; unknown socket.io paths need a login while protection is on.
- R23: `GET`/`HEAD /_auth/health` always answers `200 ok` (even before load, protection off, or `/` protected); `render.yaml` health check and the Render keep-alive ping use it, and the panel warns under a `/` or `/*` row.
- R24: `clientIp` uses `True-Client-IP`, then `CF-Connecting-IP`, then the right-most `X-Forwarded-For` entry on Render (`RENDER` set), else the right-most `X-Forwarded-For` entry or the socket address; the first entry is client-controlled.
- R25: Protected-URL logins have their own limiter (same env settings); only editor-username failures also count on (and are refused by) the editor's limiter, so viewer typos never lock out the editor.
