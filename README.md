# ashad-red

**Node-RED 5 for free cloud hosting.** It keeps your flows in a database, so restarts and redeploys don't wipe them, and it keeps itself awake on Render's free plan.

[![License](https://img.shields.io/github/license/e-labInnovations/ashad-red)](LICENSE)
[![Node-RED](https://img.shields.io/badge/Node--RED-5.x-8f0000)](https://nodered.org)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A522.9-339933)](https://nodejs.org)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/e-labInnovations/ashad-red)

![The ashad-red home page: links to the flow editor, deploying your own copy and the Node-RED docs, drawn as a Node-RED flow](docs/screenshot.png)

## Why

Free hosts like Render give you a server with no persistent disk. Plain Node-RED saves flows to files, so every restart or redeploy loses them, and the free plan also puts the app to sleep after 15 minutes of no traffic.

ashad-red is a ready-made Node-RED setup that fixes both:

- **Flows survive restarts.** Flows, credentials, settings, library entries and editor login sessions are stored in **Turso** (libSQL) or **PostgreSQL**, such as Neon.
- **Always on.** The app pings its own public URL every 10 minutes, so Render doesn't put it to sleep.
- **One-click deploy.** The Render button sets up the service and asks only for your database and login details.
- **Editor login** from two environment variables, with brute-force protection: failed logins are slowed down and repeat offenders are blocked.
- **System light/dark theme** in the editor, and a home page that links to it.

## Quick start: free deploy with Turso and Render

For a step-by-step walkthrough with screenshots, including the Neon option, read the tutorial:

[![Run Node-RED 24/7 for Free on Render with Turso or Neon](https://elabins.com/widgets/post/run-node-red-247-for-free-on-render-with-turso-or-neon.svg)](https://elabins.com/blog/run-node-red-247-for-free-on-render-with-turso-or-neon)

You need free accounts on [Turso](https://turso.tech) and [Render](https://render.com).

1. **Create a database.** In [app.turso.tech](https://app.turso.tech), create a database. Copy its URL (`libsql://<db>-<org>.turso.io`) and create a token for it. The token is shown only once.
2. **Deploy.** Click **Deploy to Render** above and fill in:

   | Variable | Value |
   |---|---|
   | `TURSO_DATABASE_URL` | Database URL from step 1 |
   | `TURSO_AUTH_TOKEN` | Token from step 1 |
   | `DATABASE_URL` | Leave blank. For Neon instead of Turso, put the Neon connection string here and leave the two Turso fields blank. |
   | `NODE_RED_USERNAME` | Editor login name you choose |
   | `NODE_RED_PASSWORD` | Editor password you choose |

3. **Sign in.** When the deploy finishes, open `https://<your-app>.onrender.com/red`.

That's all. Keep-alive starts on its own; the log shows `Keep-alive: pinging https://<your-app>.onrender.com every 10 min`.

Render's free plan gives 750 instance hours a month, and a 31-day month is 744 hours, so one always-on service fits. The hours are shared across your Render workspace. Free-plan limits change, so check Render's pricing page.

## Choosing a database

The first backend that's configured is used, and the startup log says which one, for example `Using turso storage`. Tables are created on first start.

| Backend | Set | Good for |
|---|---|---|
| [Turso](https://turso.tech) | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Free hosted SQLite. The recommended default. |
| PostgreSQL | `DATABASE_URL` | Any Postgres, including hosted ones like [Neon](https://neon.tech), Supabase or Render Postgres |
| Local files | neither | Running on your own machine. Flows go to `flows.json`. |

If both are set, Turso wins.

**Using Neon:** copy the connection string from the Neon console (direct or pooled) into `DATABASE_URL`. The free tier suspends the database when it's idle, so the first save or login after a quiet spell takes a moment longer while it wakes.

**Moving from PostgreSQL to Turso:** set `DATABASE_URL`, `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, then run `npm run migrate:turso`. It copies every row and stops if the Turso tables already contain data. Back up Postgres first.

## Running locally

Requires Node.js 22.9 or later (Node 24 recommended).

```sh
git clone https://github.com/e-labInnovations/ashad-red.git
cd ashad-red
npm install
cp .env.example .env   # fill in, or remove the database lines to use local files
npm start
```

Open <http://localhost:1880/red> for the editor and <http://localhost:1880> for the home page.

For a local SQLite database instead of files, set `TURSO_DATABASE_URL=file:local.db`.

## Configuration

Everything is set with environment variables. Locally they're read from `.env`; see [.env.example](.env.example).

| Variable | Default | Description |
|---|---|---|
| `TURSO_DATABASE_URL` | | Turso URL (`libsql://…`) or `file:local.db` |
| `TURSO_AUTH_TOKEN` | | Turso database token |
| `DATABASE_URL` | | PostgreSQL connection string. SSL is always on. |
| `NODE_RED_USERNAME` | | Editor login name |
| `NODE_RED_PASSWORD` | | Editor password |
| `APP_NAME` | `ashad-nodered` | Key for this instance's data. Use different values to run several instances on one database. |
| `PORT` | `1880` | HTTP port. Render sets this for you. |
| `KEEP_ALIVE` | on | Set to `false` to turn off the keep-alive ping |
| `KEEP_ALIVE_URL` | `RENDER_EXTERNAL_URL` + `/_auth/health` | URL to ping, used exactly as given. Set it to enable keep-alive on hosts other than Render. |
| `KEEP_ALIVE_INTERVAL` | `10` | Minutes between pings |
| `LOGIN_GUARD` | on | Set to `false` to turn off login rate limiting |
| `LOGIN_MAX_FAILS` | `5` | Failed logins from one IP before it's blocked |
| `LOGIN_MAX_TOTAL_FAILS` | `50` | Failed logins from all IPs before every login is blocked |
| `LOGIN_LOCK_MINUTES` | `15` | How far back failures count, and how long a block lasts |
| `LOGIN_FAIL_DELAY` | `1000` | Milliseconds each failed login waits before replying |
| `CONTEXT_STORAGE` | `memory` | `memory` or `db`: where `flow` and `global` values are kept when no store is named. The editor's **Context storage** tab overrides it. |
| `CONTEXT_FLUSH_SECONDS` | `5` | Seconds between saves of the `db` context store. Must be 1 or more. |
| `SECURE_LINK` | | Stored with the flows on each save |
| `UIBROOT` | project folder | Root folder for `node-red-contrib-uibuilder` |

> [!WARNING]
> If `NODE_RED_USERNAME` and `NODE_RED_PASSWORD` aren't both set, the editor has no login and anyone who finds the URL can change your flows. The home page shows a red "no login set" status when this happens.

## Protecting your dashboard and URLs

You can ask visitors for a login before they open a dashboard page or an HTTP endpoint.

1. Open the editor, then the menu (top right) → **Settings** → **Protected URLs**.
2. Tick **Ask for a login on these URLs**.
3. Click **add URL** and type a path, such as `/dashboard` or `/api/*`. `/dashboard` also covers `/dashboard/page1` and everything under it. Letter case doesn't matter.
4. Click **Save**. It works straight away, with no restart.

**Protecting `/`** asks for a login on every page, including your home page. Render's health check uses `/_auth/health`, which never asks for a login, so the app keeps running. If you created your service before this was added, open it in the Render dashboard → **Settings** → **Health Check Path** and set it to `/_auth/health`.

The editor (`/red`) and the login pages (`/_auth/...`) can't be protected here; the editor has its own login.

**One live connection:** a dashboard sends its live data over a single shared connection. If you protect one page, such as `/dashboard/page1`, the live data for the whole dashboard needs a login. The panel reminds you when this applies.

**Who can log in:**

- Your editor login (`NODE_RED_USERNAME` and `NODE_RED_PASSWORD`) always works.
- Optionally, add a **viewer login** under **Who can log in** to share with classmates or a teacher.

Visitors who aren't logged in see a login page. A login lasts 7 days. To log out, open `/_auth/logout`. If you change or remove the viewer password, that account is logged out everywhere.

**Scripts and webhooks** can't fill in a login page, so they send the login with the request:

```sh
curl -u user:pass https://<your-app>.onrender.com/api/thing
```

Paths used by `websocket in` nodes can be protected the same way.

**Show who is logged in on a dashboard:** add a `ui-template` node to any page and paste this in. It puts "Logged in as ..." and a **Log out** link in the top bar, and shows nothing when no one is logged in.

```html
<template>
    <Teleport v-if="loaded && setup?.socketio?.auth?.user" to="#app-bar-actions">
        <span>Logged in as {{ setup.socketio.auth.user.username }}</span>
        &nbsp;<a href="/_auth/logout">Log out</a>
    </Teleport>
</template>

<script>
export default {
    data () {
        return { loaded: false }
    },
    mounted () {
        this.loaded = true
    }
}
</script>
```

In your flows, messages from dashboard widgets (a button click, for example) carry the login in `msg._client.user`. `msg._client.user.username` is the name, and `msg._client.user.account` is `editor` or `viewer`. `msg._client.user` is only there when the person is logged in, so treat a missing value as "not logged in".

`msg._client.user` only works when **Include client data** is turned on in the dashboard's settings (it's on by default). If it's off, don't rely on `msg._client.user`.

It shows the account used to log in: your editor username or the shared viewer name. Everyone who uses the viewer login shows up with the same name, so it can't tell students apart.

> [!WARNING]
> If `NODE_RED_USERNAME` and `NODE_RED_PASSWORD` aren't set, your editor is public and anyone can change these settings. Set both in Render's **Environment** tab first.

**Pages that are already open** (a dashboard, a websocket) keep working after you log out or change these settings, until they reconnect, for example when the page is reloaded. One exception: removing the viewer login or changing its password disconnects dashboards that are open with it.

**If you get locked out:** after `LOGIN_MAX_FAILS` wrong passwords (5 by default), your IP is blocked for `LOGIN_LOCK_MINUTES` (15 by default). If all visitors together get `LOGIN_MAX_TOTAL_FAILS` wrong (50 by default), every protected-URL login is blocked for a while. Classmates mistyping the viewer password never lock you out of the editor; only wrong guesses with your editor username count there. Your flows keep running, and restarting the service clears all blocks.

## Keeping flow and global values across restarts

`flow` and `global` context is where your flows keep values between messages, with nodes like Change and Inject or `flow.set` in a function node. There are two places to keep them:

- **`memory`** is fast, but everything is lost when Node-RED restarts. This is the default, so existing flows behave as before.
- **`db`** saves values to your database, so they are still there after a restart. It needs a database (Turso or PostgreSQL). Without one, `db` acts like `memory`.

**Pick per value.** Name the store in a function node, or use the store dropdown in Change and Inject nodes:

```js
flow.set('count', 5, 'db')
flow.get('count', 'db')
```

**Pick the default.** Calls that don't name a store use the default, set in either place:

1. In the editor: menu (top right) → **Settings** → **Context storage**. Choose **Memory**, **Database** or **Use the server setting**, then **Save**.
2. With `CONTEXT_STORAGE` set to `memory` or `db` (the **Use the server setting** option follows it).

A change needs a restart. Changing `CONTEXT_STORAGE` on Render restarts the service by itself. A choice made in the editor tab needs a manual restart: Dashboard → your service → **Manual Deploy** → **Restart service**. The tab shows what is in use now.

The editor's **Context** sidebar shows the chosen store's values twice, under `default` and under `memory` or `db`, because `default` points to whichever store you chose.

**Limits of `db`:**

- Values must be JSON-friendly (text, numbers, true/false, lists, objects). Functions can't be saved. Dates come back as text, and a value that refers to itself is saved with `[Circular]` in place of the loop.
- Values are saved every 5 seconds (`CONTEXT_FLUSH_SECONDS` changes this). Changes in the last few seconds before a restart, or while a deploy is running, can be lost.
- A value over 1 MB keeps working in memory but isn't saved, and a warning is logged. After a restart its last saved value comes back.

## Good to know

- **Context is kept in memory by default,** so it is lost on restart. See [Keeping flow and global values across restarts](#keeping-flow-and-global-values-across-restarts) to save it in the database.
- **Credentials aren't encrypted** (`credentialSecret: false`). They're stored in your database as plain text, so keep database access private.
- **All core nodes are enabled,** including `exec`, `file` / `file in`, `watch`, `tcp` and `udp`. On Render, files you write are wiped on every restart, and TCP/UDP servers can't be reached from outside (outbound connections work). `exec` runs shell commands on the server, so always set an editor login. To turn these nodes off, uncomment `nodesExcludes` in `settings.js`.
- **Extra nodes:** install from **Manage palette**. A Render rebuild wipes them, but Node-RED reinstalls any your flows use at the next start, which makes that start slower. Add the package to `package.json` to avoid this.
- **Function nodes** can `require` npm modules (`functionExternalModules`).
- **Login lockout:** after 5 failed logins an IP is blocked for 15 minutes. After 50 failures from any IPs, every login is blocked for up to 15 minutes, including yours; flows keep running. Restarting the service clears all blocks.
- **CORS:** HTTP-in endpoints accept requests from any origin (`httpNodeCors`).
- **Theme:** the editor follows the OS light/dark setting until a user picks one in *User Settings*.
- **Restarts:** Render can still restart a free service now and then. Your data is safe in the database; only in-memory context (the `memory` store) is lost.

<details>
<summary>Optional: an outside keep-alive with Google Apps Script</summary>

The built-in ping can't wake the app if it has stopped for another reason. For an outside check:

1. Create a project at [script.google.com](https://script.google.com) and paste in [scripts/keep-alive.gs](scripts/keep-alive.gs).
2. In **Project Settings → Script properties**, add `APP_URL` with your app's URL.
3. Run `setupTrigger` and approve the permissions prompt. It pings every 10 minutes; run `removeTrigger` to stop.

</details>

## How it works

```
settings.js ─┬─ db.js ── picks tursoutil.js, pgutil.js, or none (local files)
             ├─ dbstorage.js ── Node-RED storage API → selected database
             ├─ keepalive.js ── pings RENDER_EXTERNAL_URL/_auth/health every 10 min
             ├─ loginguard.js ── rate-limits failed editor logins
             └─ editor/default-theme.js ── editor theme defaults to System
public/ ── home page at /        editor at /red
```

[dbstorage.js](dbstorage.js) implements Node-RED's [storage API](https://nodered.org/docs/api/storage/). All data for one instance is a row in `eConfigs`, keyed by `APP_NAME`; library entries are in `eLibs`.

| Path | Purpose |
|---|---|
| `settings.js` | Node-RED settings: storage, login, theme |
| `db.js` | Chooses the database from the environment |
| `dbstorage.js` | Node-RED storage module |
| `tursoutil.js`, `pgutil.js` | Turso and PostgreSQL queries |
| `keepalive.js` | Self-ping that keeps free hosts awake |
| `loginguard.js` | Rate limiting for failed editor logins |
| `render.yaml` | Render Blueprint behind the deploy button |
| `scripts/` | Postgres → Turso migration and the Apps Script pinger |
| `public/` | Home page |

## Contributing

Issues and pull requests are welcome.

1. Fork the repo and create a branch.
2. Run it locally (see [Running locally](#running-locally)). Test your change with no database, and with `TURSO_DATABASE_URL=file:local.db`.
3. If you touch storage, check that flows, login and library entries survive a restart.
4. Open a pull request describing what changed and how you tested it.

Found a bug or have an idea? [Open an issue](https://github.com/e-labInnovations/ashad-red/issues).

## License

[Apache 2.0](LICENSE)

Node-RED is a project of the [OpenJS Foundation](https://openjsf.org). ashad-red is an independent project and isn't affiliated with or endorsed by Node-RED or the OpenJS Foundation.
