// The protected-URL guard: holds the current rules in memory, checks accounts,
// and answers HTTP requests for node routes (httpNodeAuth) and static files
// (the middleware on each httpStatic entry). One instance is shared by settings.js and the editor plugin.
const bcrypt = require('bcryptjs')
const paths = require('./paths')
const session = require('./session')
const { createAccounts } = require('./accounts')
const { createLoginRoutes, safeNext } = require('./login')
const { createSockets } = require('./sockets')
const pages = require('./pages')
const loginGuard = require('../../../loginguard')

const BCRYPT_COST = 10
const MIN_PASSWORD = 8
const REALM = 'Basic realm="Protected"'
const BACKOFF_START_MS = 1000
const BACKOFF_MAX_MS = 30000
// The first load attempts usually fail only because the database client isn't
// created yet at boot; those are logged at debug level.
const QUIET_LOAD_FAILS = 3

// Used when no editor limiter is passed in (tests); apply() passes the real one.
const NO_LIMIT = { check: () => ({ blocked: false, retryAfter: 0 }), fail () {}, succeed () {} }

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function createGuard ({
    store,
    limiter,
    editorLimiter = NO_LIMIT,
    adminRoot,
    httpNodeRoot = '/',
    editorAccount,
    now = Date.now,
    failDelayMs = loginGuard.FAIL_DELAY_MS,
    bcryptCost = BCRYPT_COST,
    sleep = defaultSleep,
    log = console
}) {
    if (typeof adminRoot !== 'string' || paths.normalizePattern(adminRoot) === '/' || paths.normalizePattern(adminRoot) === '') {
        throw new Error('protected-urls: adminRoot must be a path below / (e.g. /red)')
    }

    // ------------------------------------------------------------ state

    let config = null // { enabled, paths, viewer: { username, passwordHash } | null, secret }
    let dashboardBases = []
    let queue = Promise.resolve()
    const listeners = []

    // Turns whatever the store returned (possibly hand-edited) into a valid config.
    function sanitize (raw) {
        const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
        if (raw !== null && c !== raw) log.warn('protected-urls: stored config is not an object; ignoring it')

        let enabled = c.enabled
        if (typeof enabled !== 'boolean') {
            if (enabled !== undefined) log.warn('protected-urls: stored "enabled" is not true/false; using false')
            enabled = false
        }

        let list = []
        if (Array.isArray(c.paths)) {
            const strings = c.paths.filter(p => typeof p === 'string')
            const checked = paths.validatePatterns(strings)
            if (strings.length !== c.paths.length || checked.errors.length) {
                log.warn('protected-urls: ignoring invalid stored paths: ' +
                    checked.errors.map(e => JSON.stringify(strings[e.index]) + ' (' + e.message + ')').join(', '))
            }
            list = checked.patterns
        } else if (c.paths !== undefined) {
            log.warn('protected-urls: stored "paths" is not a list; ignoring it')
        }

        let viewer = null
        const v = c.viewer
        if (v && typeof v === 'object' && typeof v.username === 'string' && v.username &&
            typeof v.passwordHash === 'string' && v.passwordHash) {
            viewer = { username: v.username, passwordHash: v.passwordHash }
        } else if (v !== null && v !== undefined) {
            log.warn('protected-urls: stored viewer login is incomplete; ignoring it')
        }

        const secret = typeof c.secret === 'string' && c.secret ? c.secret : null
        return { enabled, paths: list, viewer, secret }
    }

    async function load () {
        let delay = BACKOFF_START_MS
        let fails = 0
        for (;;) {
            try {
                const next = sanitize(await store.load())
                if (!next.secret) {
                    next.secret = session.newSecret()
                    await store.save(next)
                }
                config = next
                return
            } catch (err) {
                const message = `protected-urls: could not load config (${err.message}); retrying in ${delay / 1000}s`
                if (++fails > QUIET_LOAD_FAILS) log.error(message)
                else if (typeof log.debug === 'function') log.debug(message)
                await sleep(delay)
                delay = Math.min(delay * 2, BACKOFF_MAX_MS)
            }
        }
    }

    // ------------------------------------------------------------ accounts

    const accounts = createAccounts({ editorAccount, getConfig: () => config, limiter, editorLimiter, now })
    const { currentEditor } = accounts
    const login = createLoginRoutes({ accounts, limiter, failDelayMs, sleep })

    function parseBasic (header) {
        const m = /^Basic\s+(\S+)\s*$/i.exec(header)
        if (!m) return null
        const text = Buffer.from(m[1], 'base64').toString('utf8')
        const colon = text.indexOf(':')
        if (colon === -1) return null
        return { username: text.slice(0, colon), password: text.slice(colon + 1) }
    }

    // ------------------------------------------------------------ request checks

    // Decides what to do with a request. Results:
    //   public | ok | unready | bad-path | blocked (+retryAfter) | bad-credentials | no-auth
    async function evaluate (rawPath, headers, ip) {
        // Protection off: pass everything through untouched, odd spellings included.
        if (config && config.secret && !config.enabled) return { result: 'public' }
        const path = paths.cleanRequestPath(rawPath)
        if (path === null) return { result: 'bad-path' }
        if (paths.isAlwaysPublic(path, adminRoot)) return { result: 'public' }
        if (!config || !config.secret) return { result: 'unready' }
        if (!config.enabled) return { result: 'public' }
        if (!paths.matches(config.paths, path) && !isDashboardDebug(path)) return { result: 'public' }
        return checkAuth(headers, ip)
    }

    // The dashboard's debug endpoints (<base>/_debug/...) follow its socket: they need a
    // login when any pattern overlaps the dashboard base. Only known bases count.
    function isDashboardDebug (path) {
        const lower = path.toLowerCase()
        return dashboardBases.some(b => {
            const prefix = (b === '/' ? '' : b.toLowerCase()) + '/_debug'
            return (lower === prefix || lower.startsWith(prefix + '/')) &&
                config.paths.some(p => paths.overlaps(p, b))
        })
    }

    // The credential part of a check: a valid cookie, or a Basic header under the rate
    // limit. Results: ok (+account) | blocked (+retryAfter) | bad-credentials | no-auth
    async function checkAuth (headers, ip) {
        const account = accounts.cookieAccount(headers)
        if (account) return { result: 'ok', account }

        const auth = headers.authorization
        if (typeof auth !== 'string' || !auth) return { result: 'no-auth' }
        return checkBasic(auth, ip)
    }

    async function checkBasic (auth, ip) {
        const a = await accounts.attempt(ip, parseBasic(auth))
        if (a.blocked) return { result: 'blocked', retryAfter: a.retryAfter }
        if (a.account) return { result: 'ok', account: a.account }
        if (failDelayMs > 0) await sleep(failDelayMs)
        return { result: 'bad-credentials' }
    }

    // Shared by the HTTP, socket.io and ws checks. Resolves to 'public' | 'ok' | 'denied'.
    // Throws synchronously if ip is missing.
    function checkRequest ({ path, headers }, ip) {
        if (typeof ip !== 'string' || !ip) throw new TypeError('protected-urls: checkRequest needs the client ip')
        return evaluate(path, headers || {}, ip)
            .then(({ result }) => (result === 'public' || result === 'ok' ? result : 'denied'))
    }

    // Who a request's login cookie belongs to: { account, username } or null. Synchronous
    // (for the dashboard hooks), so it reads only the nr_auth cookie, never Basic headers.
    // Works whether or not protection is on; null until the config has loaded.
    function identify (headers) {
        if (!config || !config.secret) return null
        const account = accounts.cookieAccount(headers && typeof headers === 'object' ? headers : {})
        if (account === 'editor') {
            const e = currentEditor()
            return e ? { account, username: e.username } : null
        }
        if (account === 'viewer') {
            return config.viewer ? { account, username: config.viewer.username } : null
        }
        return null
    }

    // ------------------------------------------------------------ sockets

    const sockets = createSockets({
        getConfig: () => config,
        getDashboardBases: () => dashboardBases,
        adminRoot,
        httpNodeRoot,
        evaluate,
        checkAuth,
        fingerprintFor: accounts.fingerprintFor,
        log
    })
    listeners.push(sockets.recheck)

    // ------------------------------------------------------------ HTTP replies

    function reply (res, status, headers, body) {
        res.statusCode = status
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
        res.end(body)
    }

    const text = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }

    function isPageLoad (req) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return false
        const h = req.headers || {}
        return /text\/html/i.test(h.accept || '') || /^navigate$/i.test(h['sec-fetch-mode'] || '')
    }

    // Browsers send Sec-Fetch-Mode on every request; curl, scripts and webhooks
    // don't. Only those get the Basic challenge: on a browser's background request
    // it would open the browser's own login popup on top of our login page.
    function unauthorizedHeaders (req) {
        return (req.headers || {})['sec-fetch-mode'] ? text : { ...text, 'WWW-Authenticate': REALM }
    }

    // next is relative to the mount (req.url); the login POST adds req.baseUrl back.
    function loginRedirect (req) {
        const original = req.url || req.path
        return (req.baseUrl || '') + '/_auth/login?next=' + encodeURIComponent(original)
    }

    // The cleaned path when it is /_auth or below, else null.
    function authPath (rawPath) {
        const path = paths.cleanRequestPath(rawPath)
        return path !== null && /^\/_auth(\/|$)/i.test(path) ? path : null
    }

    // Login and logout work whenever the guard is ready, even with protection off,
    // so a logout link never breaks.
    function handleAuth (req, res, path) {
        if (!config || !config.secret) return replyStarting(res)
        return login.handle(req, res, path).catch(err => {
            log.error('protected-urls: login route failed: ' + (err && err.stack ? err.stack : err))
            if (res.headersSent) return
            if (typeof res.removeHeader === 'function') res.removeHeader('Set-Cookie')
            reply(res, 500, text, 'Internal error')
        })
    }

    // Always 200, even before the config loads or when protection is off, so the
    // host's health check (render.yaml healthCheckPath) never depends on the rules.
    function replyHealth (req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return reply(res, 405, { ...text, Allow: 'GET, HEAD' }, 'Method not allowed')
        }
        return reply(res, 200, text, 'ok')
    }

    function replyStarting (res) {
        return reply(res, 503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5' }, pages.renderStarting())
    }

    function middleware ({ staticFiles }) {
        return (req, res, next) => {
            Promise.resolve()
                .then(() => {
                    const auth = staticFiles ? null : authPath(req.path)
                    if (auth) return { result: 'auth', path: auth }
                    if (staticFiles && !config) return { result: 'public' }
                    return evaluate(req.path, req.headers || {}, loginGuard.clientIp(req))
                })
                .then(({ result, retryAfter, path }) => {
                    switch (result) {
                    case 'auth':
                        if (path.toLowerCase() === '/_auth/health') return replyHealth(req, res)
                        return handleAuth(req, res, path)
                    case 'public':
                    case 'ok':
                        return next()
                    case 'bad-path':
                        return reply(res, 400, text, 'Bad request')
                    case 'unready':
                        return replyStarting(res)
                    case 'blocked':
                        return reply(res, 429, { ...text, 'Retry-After': String(retryAfter) }, 'Too many failed logins. Try again later.')
                    default:
                        if (result === 'no-auth' && isPageLoad(req)) {
                            return reply(res, 302, { Location: loginRedirect(req), 'Cache-Control': 'no-store' }, '')
                        }
                        return reply(res, 401, unauthorizedHeaders(req), 'Login required')
                    }
                }, err => {
                    log.error('protected-urls: request check failed: ' + (err && err.stack ? err.stack : err))
                    if (!res.headersSent) reply(res, 500, text, 'Internal error')
                })
                .catch(err => log.error('protected-urls: error after the request check: ' + (err && err.stack ? err.stack : err)))
        }
    }

    // ------------------------------------------------------------ config API

    // Addresses that are always public and so can't be protected.
    function reservedMessage (pattern) {
        if (paths.matches([paths.normalizePattern(adminRoot)], pattern)) return "This is the editor's own address and can't be protected here"
        if (paths.matches(['/_auth'], pattern)) return 'This address is used by the login page'
        return null
    }

    function validateUpdate (input) {
        const errors = []
        const i = input && typeof input === 'object' ? input : {}
        if (typeof i.enabled !== 'boolean') errors.push({ field: 'enabled', message: 'Must be true or false' })

        let list = []
        if (!Array.isArray(i.paths)) {
            errors.push({ field: 'paths', message: 'Must be a list of URLs' })
        } else {
            i.paths.forEach((p, index) => {
                if (typeof p !== 'string') errors.push({ field: 'paths', index, message: 'Must be text' })
            })
            const checked = paths.validatePatterns(i.paths.map(p => (typeof p === 'string' ? p : '')))
            for (const e of checked.errors) {
                if (typeof i.paths[e.index] === 'string') errors.push({ field: 'paths', index: e.index, message: e.message })
            }
            const bad = new Set(checked.errors.map(e => e.index))
            i.paths.forEach((p, index) => {
                if (typeof p !== 'string' || bad.has(index)) return
                const message = reservedMessage(paths.normalizePattern(p))
                if (message) errors.push({ field: 'paths', index, message })
            })
            list = checked.patterns
        }

        let viewer = null
        let password = null
        if (i.viewer !== null && i.viewer !== undefined) {
            if (typeof i.viewer !== 'object' || Array.isArray(i.viewer)) {
                errors.push({ field: 'viewer', message: 'Must be a username and password, or empty' })
            } else {
                const username = typeof i.viewer.username === 'string' ? i.viewer.username.trim() : ''
                if (!username) errors.push({ field: 'viewer.username', message: 'Enter a username' })
                else if (username.includes(':')) errors.push({ field: 'viewer.username', message: 'Cannot contain :' })
                const pw = i.viewer.password
                if (pw !== undefined && pw !== null && typeof pw !== 'string') {
                    errors.push({ field: 'viewer.password', message: 'Must be text' })
                } else if (typeof pw === 'string' && pw !== '') {
                    if (pw.length < MIN_PASSWORD) errors.push({ field: 'viewer.password', message: `Use at least ${MIN_PASSWORD} characters` })
                    else password = pw
                } else if (!config.viewer) {
                    errors.push({ field: 'viewer.password', message: 'Set a password for the viewer login' })
                }
                viewer = { username }
            }
        } else if (i.viewer === undefined) {
            errors.push({ field: 'viewer', message: 'Missing viewer' })
        }

        if (i.enabled === true && !viewer && !currentEditor()) {
            errors.push({ field: 'enabled', message: 'No login is set up: add a viewer login, or set NODE_RED_USERNAME and NODE_RED_PASSWORD' })
        }
        return { errors, enabled: i.enabled, list, viewer, password }
    }

    async function applyUpdate (input) {
        if (!config) throw new Error('protected-urls: config is not loaded yet')
        const v = validateUpdate(input)
        if (v.errors.length) return { ok: false, errors: v.errors }
        let viewer = null
        if (v.viewer) {
            const passwordHash = v.password !== null
                ? await bcrypt.hash(v.password, bcryptCost)
                : config.viewer.passwordHash
            viewer = { username: v.viewer.username, passwordHash }
        }
        const next = { enabled: v.enabled, paths: v.list, viewer, secret: config.secret }
        await store.save(next)
        config = next
        for (const fn of listeners) {
            try {
                fn()
            } catch (err) {
                log.error('protected-urls: change listener failed: ' + err.message)
            }
        }
        return { ok: true }
    }

    // A second call waits for the first, so saves never interleave.
    function update (input) {
        const run = queue.then(() => applyUpdate(input))
        queue = run.catch(() => {})
        return run
    }

    function getPublicConfig () {
        const c = config || { enabled: false, paths: [], viewer: null }
        const lowerBases = dashboardBases.map(b => b.toLowerCase())
        return {
            enabled: c.enabled,
            paths: [...c.paths],
            viewer: c.viewer ? { username: c.viewer.username, hasPassword: true } : null,
            editorLoginConfigured: !!currentEditor(),
            dashboardBases: [...dashboardBases],
            sharedConnectionWarnings: c.paths.filter(p =>
                dashboardBases.some((b, n) => paths.overlaps(p, b) && p.toLowerCase() !== lowerBases[n]))
        }
    }

    function setDashboardBases (bases) {
        dashboardBases = (Array.isArray(bases) ? bases : [])
            .filter(b => typeof b === 'string' && b.trim().startsWith('/'))
            .map(paths.normalizePattern)
    }

    return {
        load,
        get ready () { return !!(config && config.secret) },
        httpNodeRoot,
        getPublicConfig,
        update,
        setDashboardBases,
        checkRequest,
        identify,
        httpMiddleware: middleware({ staticFiles: false }),
        staticMiddleware: middleware({ staticFiles: true }),
        ioMiddleware: sockets.ioMiddleware,
        verifyClient: sockets.verifyClient,
        onChange (fn) { listeners.push(fn) }
    }
}

module.exports = { createGuard, safeNext }
