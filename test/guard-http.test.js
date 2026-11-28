const test = require('node:test')
const assert = require('node:assert/strict')
const bcrypt = require('bcryptjs')
const { createGuard } = require('../plugins/protected-urls/src/guard')
const session = require('../plugins/protected-urls/src/session')
const { createLimiter } = require('../loginguard')

const EDITOR = { username: 'admin', password: 'editor-pass' }
const T0 = 1_000_000_000_000

function memoryStore (initial = null) {
    const store = {
        data: initial === null ? null : JSON.parse(JSON.stringify(initial)),
        saves: 0,
        failLoads: 0,
        failSave: false,
        async load () {
            if (store.failLoads > 0) {
                store.failLoads--
                throw new Error('db down')
            }
            return store.data === null ? null : JSON.parse(JSON.stringify(store.data))
        },
        async save (config) {
            if (store.failSave) throw new Error('save failed')
            store.saves++
            store.data = JSON.parse(JSON.stringify(config))
        }
    }
    return store
}

const quietLog = { warn () {}, error () {}, info () {} }

function makeGuard (opts = {}) {
    const clock = { t: T0 }
    const store = opts.store || memoryStore(opts.config === undefined ? null : opts.config)
    const limiter = opts.limiter || createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 })
    const editorLimiter = opts.editorLimiter || createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 })
    let editor = opts.editor === undefined ? EDITOR : opts.editor
    const sleeps = []
    const guard = createGuard({
        store,
        limiter,
        editorLimiter,
        adminRoot: '/red',
        editorAccount: () => (typeof editor === 'function' ? editor() : editor),
        now: () => clock.t,
        failDelayMs: opts.failDelayMs === undefined ? 0 : opts.failDelayMs,
        bcryptCost: 4,
        sleep: async ms => { sleeps.push(ms) },
        log: opts.log || quietLog
    })
    return { guard, store, limiter, editorLimiter, clock, sleeps, setEditor: e => { editor = e } }
}

async function readyGuard (opts = {}) {
    const ctx = makeGuard(opts)
    await ctx.guard.load()
    return ctx
}

async function protectedGuard (opts = {}) {
    const ctx = await readyGuard(opts)
    const r = await ctx.guard.update({
        enabled: true,
        paths: opts.paths || ['/dashboard'],
        viewer: opts.viewer === undefined ? { username: 'class', password: 'viewer-pass' } : opts.viewer
    })
    assert.deepEqual(r, { ok: true })
    return ctx
}

function basic (user, pass) {
    return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64')
}

// Runs a middleware with a plain mock req/res and resolves when it calls next() or ends the response.
function run (mw, { method = 'GET', path = '/', url, headers = {}, ip = '10.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
        const req = {
            method,
            path,
            url: url || path,
            originalUrl: url || path,
            baseUrl: '',
            headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
            socket: { remoteAddress: ip }
        }
        const res = {
            statusCode: 200,
            headers: {},
            setHeader (k, v) { this.headers[k.toLowerCase()] = v },
            getHeader (k) { return this.headers[k.toLowerCase()] },
            end (body) {
                resolve({ next: false, status: this.statusCode, headers: this.headers, body: body ? String(body) : '' })
            }
        }
        try {
            mw(req, res, err => resolve({ next: true, err }))
        } catch (err) {
            reject(err)
        }
    })
}

const page = { Accept: 'text/html,application/xhtml+xml' }

// ---------------------------------------------------------------- startup

test('createGuard refuses an empty or root adminRoot', () => {
    for (const adminRoot of ['', '/', undefined]) {
        assert.throws(() => createGuard({ store: memoryStore(), limiter: createLimiter({ maxFails: 3, maxTotalFails: 9, lockMs: 1 }), adminRoot, editorAccount: () => null }))
    }
})

test('before load: node routes get 503 starting page, static passes through', async () => {
    const { guard } = makeGuard()
    assert.equal(guard.ready, false)
    const r = await run(guard.httpMiddleware, { path: '/anything', headers: page })
    assert.equal(r.status, 503)
    assert.match(r.body, /starting/i)
    assert.match(r.headers['content-type'], /text\/html/)
    const s = await run(guard.staticMiddleware, { path: '/index.html', headers: page })
    assert.equal(s.next, true)
})

test('before load: the editor root still passes', async () => {
    const { guard } = makeGuard()
    const r = await run(guard.httpMiddleware, { path: '/red/settings' })
    assert.equal(r.next, true)
})

test('load: first run generates and saves a secret, protection off', async () => {
    const { guard, store } = await readyGuard()
    assert.equal(guard.ready, true)
    assert.equal(typeof store.data.secret, 'string')
    assert.ok(store.data.secret.length > 20)
    assert.equal(store.data.enabled, false)
    assert.equal(guard.getPublicConfig().enabled, false)
})

test('load: keeps an existing secret without saving', async () => {
    const { store } = await readyGuard({ config: { enabled: false, paths: [], viewer: null, secret: 'kept' } })
    assert.equal(store.saves, 0)
    assert.equal(store.data.secret, 'kept')
})

test('load: retries with backoff 1s doubling, capped at 30s', async () => {
    const store = memoryStore()
    store.failLoads = 7
    const { guard, sleeps } = makeGuard({ store })
    await guard.load()
    assert.equal(guard.ready, true)
    assert.deepEqual(sleeps, [1000, 2000, 4000, 8000, 16000, 30000, 30000])
})

test('load: hand-edited config is sanitised, never crashes', async () => {
    const { guard } = await readyGuard({
        config: { enabled: 'yes', paths: ['/ok', 'bad', '/a b', '/also-ok'], viewer: { username: 'x' }, secret: 's' }
    })
    const c = guard.getPublicConfig()
    assert.equal(c.enabled, false)
    assert.deepEqual(c.paths, ['/ok', '/also-ok'])
    assert.equal(c.viewer, null)

    const g2 = (await readyGuard({ config: { enabled: true, paths: 'nope', viewer: 'x', secret: 's' } })).guard
    assert.deepEqual(g2.getPublicConfig().paths, [])
    assert.equal(g2.getPublicConfig().viewer, null)

    const g3 = (await readyGuard({ config: 'garbage' })).guard
    assert.equal(g3.ready, true)
    assert.equal(g3.getPublicConfig().enabled, false)
})

// ---------------------------------------------------------------- routing

test('protection off, or path not listed → next()', async () => {
    const off = (await readyGuard()).guard
    assert.equal((await run(off.httpMiddleware, { path: '/dashboard', headers: page })).next, true)
    const { guard } = await protectedGuard()
    assert.equal((await run(guard.httpMiddleware, { path: '/public', headers: page })).next, true)
    assert.equal((await run(guard.httpMiddleware, { path: '/dashboards', headers: page })).next, true)
})

test('listed path, browser GET without auth → 302 to login', async () => {
    const { guard } = await protectedGuard()
    const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: page })
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/_auth/login?next=%2Fdashboard')
    const h = await run(guard.httpMiddleware, { method: 'HEAD', path: '/dashboard/p1', headers: page })
    assert.equal(h.status, 302)
})

test('listed path, POST JSON without auth → 401 with WWW-Authenticate', async () => {
    const { guard } = await protectedGuard()
    const r = await run(guard.httpMiddleware, {
        method: 'POST', path: '/dashboard', headers: { 'Content-Type': 'application/json', Accept: 'text/html' }
    })
    assert.equal(r.status, 401)
    assert.equal(r.headers['www-authenticate'], 'Basic realm="Protected"')
    const x = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Accept: 'application/json' } })
    assert.equal(x.status, 401)
})

// Browsers send Sec-Fetch-Mode on every request; curl and scripts don't. A Basic
// challenge on a browser's background request opens the browser's own login popup
// on top of our login page, so browsers get a plain 401 (the dashboard reloads
// itself on a 401 from _setup and the reload is redirected to the login page).
test('browser background request → 401 without the Basic challenge', async () => {
    const { guard } = await protectedGuard()
    const r = await run(guard.httpMiddleware, {
        path: '/dashboard/_setup', headers: { Accept: '*/*', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }
    })
    assert.equal(r.status, 401)
    assert.equal(r.headers['www-authenticate'], undefined)
    const s = await run(guard.staticMiddleware, {
        path: '/dashboard/manifest.webmanifest', headers: { Accept: '*/*', 'Sec-Fetch-Mode': 'no-cors' }
    })
    assert.equal(s.headers['www-authenticate'], undefined)
})

test('browser navigation without text/html Accept → 302 to login', async () => {
    const { guard } = await protectedGuard()
    const r = await run(guard.httpMiddleware, {
        path: '/dashboard/home', headers: { Accept: '*/*', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }
    })
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/_auth/login?next=%2Fdashboard%2Fhome')
})

test('static middleware applies the same rules after load', async () => {
    const { guard } = await protectedGuard({ paths: ['/images'] })
    const r = await run(guard.staticMiddleware, { path: '/images/favicon-64.png', headers: page })
    assert.equal(r.status, 302)
    assert.equal((await run(guard.staticMiddleware, { path: '/index.html', headers: page })).next, true)

    const root = (await protectedGuard({ paths: ['/'] })).guard
    assert.equal((await run(root.staticMiddleware, { path: '/', headers: page })).status, 302)
})

test('/red/... and /_auth/... are never redirected or challenged', async () => {
    const { guard } = await protectedGuard({ paths: ['/'] })
    for (const path of ['/red', '/red/flows', '/RED/x', '/_auth/login', '/_auth/logout']) {
        // the node-route middleware answers /_auth itself (see guard-login.test.js)
        const mws = path.startsWith('/_auth') ? [guard.staticMiddleware] : [guard.httpMiddleware, guard.staticMiddleware]
        for (const mw of mws) {
            const r = await run(mw, { path, headers: page })
            assert.equal(r.next, true, path)
            const p = await run(mw, { method: 'POST', path, headers: { 'Content-Type': 'application/json' } })
            assert.equal(p.next, true, path)
        }
    }
})

test('encoded and odd spellings are matched after cleaning; malformed escape → 400', async () => {
    const { guard } = await protectedGuard()
    for (const path of ['/%64ashboard', '//dashboard', '/dashboard//x', '/DashBoard']) {
        const r = await run(guard.httpMiddleware, { path, headers: page })
        assert.equal(r.status, 302, path)
    }
    for (const path of ['/x/../dashboard', '/dashboard/./x']) {
        assert.equal((await run(guard.httpMiddleware, { path, headers: page })).status, 400, path)
    }
    const bad = await run(guard.httpMiddleware, { path: '/%E0%A4%A', headers: page })
    assert.equal(bad.status, 400)
    const badStatic = await run(guard.staticMiddleware, { path: '/%E0%A4%A', headers: page })
    assert.equal(badStatic.status, 400)
})

// ---------------------------------------------------------------- Basic auth

test('valid Basic for editor or viewer → next(); wrong → 401, counted on the protected limiter only for a non-editor username', async () => {
    const { guard, limiter } = await protectedGuard()
    const req = auth => ({ path: '/dashboard', headers: { Authorization: auth, 'Content-Type': 'application/json' } })
    assert.equal((await run(guard.httpMiddleware, req(basic('admin', 'editor-pass')))).next, true)
    assert.equal((await run(guard.httpMiddleware, req(basic('class', 'viewer-pass')))).next, true)
    const r = await run(guard.httpMiddleware, req(basic('class', 'wrong-pass')))
    assert.equal(r.status, 401)
    assert.equal(r.headers['www-authenticate'], 'Basic realm="Protected"')
    assert.equal(limiter.check('10.0.0.1', T0).blocked, false)

    // spy limiters show the failure counts globally on the protected limiter, never on the editor's
    const calls = []
    const spy = name => ({
        check: () => ({ blocked: false, retryAfter: 0 }),
        fail: (ip, o) => calls.push([name, ip, o]),
        succeed () {}
    })
    const g2 = (await protectedGuard({ limiter: spy('protected'), editorLimiter: spy('editor') })).guard
    await run(g2.httpMiddleware, req(basic('class', 'nope')))
    assert.deepEqual(calls, [['protected', '10.0.0.1', { global: true }]])
})

test('wrong Basic header is delayed by failDelayMs before the 401', async () => {
    const { guard, sleeps } = await protectedGuard({ failDelayMs: 60 })
    const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'x') } })
    assert.equal(r.status, 401)
    assert.deepEqual(sleeps, [60])
    await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'editor-pass') } })
    assert.deepEqual(sleeps, [60], 'no delay on success')
})

test('after the per-IP limit → 429 with Retry-After, even with good credentials', async () => {
    const { guard } = await protectedGuard()
    const bad = { path: '/dashboard', headers: { Authorization: basic('admin', 'x') } }
    for (let i = 0; i < 3; i++) assert.equal((await run(guard.httpMiddleware, bad)).status, 401)
    const r = await run(guard.httpMiddleware, bad)
    assert.equal(r.status, 429)
    assert.equal(r.headers['retry-after'], '60')
    const good = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'editor-pass') } })
    assert.equal(good.status, 429)
    // another IP is unaffected
    const other = await run(guard.httpMiddleware, { ...bad, headers: { Authorization: basic('admin', 'editor-pass') }, ip: '10.0.0.2' })
    assert.equal(other.next, true)
})

test('malformed Basic headers never throw; they are 401', async () => {
    const { guard } = await protectedGuard()
    const headers = ['Basic', 'Basic !!!notbase64', 'Basic ' + Buffer.from('nocolon').toString('base64'), 'Bearer abc', 'Basic a b']
    for (const [n, a] of headers.entries()) {
        const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: a }, ip: '10.1.0.' + n })
        assert.equal(r.status, 401, a)
    }
})

test('password containing a colon works', async () => {
    const { guard } = await protectedGuard({ viewer: { username: 'class', password: 'pa:ss:word' } })
    const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('class', 'pa:ss:word') } })
    assert.equal(r.next, true)
})

test('viewer username equal to editor username: either password works', async () => {
    const { guard } = await protectedGuard({ viewer: { username: 'admin', password: 'viewer-pass' } })
    const go = pass => run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', pass) } })
    assert.equal((await go('editor-pass')).next, true)
    assert.equal((await go('viewer-pass')).next, true)
    assert.equal((await go('neither-one')).status, 401)
})

test('editorAccount is read per request', async () => {
    const ctx = await protectedGuard()
    const go = () => run(ctx.guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'editor-pass') } })
    assert.equal((await go()).next, true)
    ctx.setEditor({ username: 'admin', password: 'changed-pass' })
    assert.equal((await go()).status, 401)
    ctx.setEditor(null)
    assert.equal((await go()).status, 401)
})

// ---------------------------------------------------------------- cookies

function cookieFor (store, account, material, exp = T0 + session.MAX_AGE_MS) {
    const secret = store.data.secret
    const token = session.sign({ account, exp, fp: session.fingerprint(material, secret) }, secret)
    return `other=1; ${session.COOKIE_NAME}=${token}`
}

test('valid nr_auth cookie → next(), for editor and viewer', async () => {
    const { guard, store } = await protectedGuard()
    const editorCookie = cookieFor(store, 'editor', 'admin:editor-pass')
    const viewerCookie = cookieFor(store, 'viewer', store.data.viewer.passwordHash)
    for (const cookie of [editorCookie, viewerCookie]) {
        const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: cookie } })
        assert.equal(r.next, true)
    }
})

test('cookie is rejected when expired, for an unknown account, or with a wrong fp', async () => {
    const { guard, store, clock } = await protectedGuard()
    const go = cookie => run(guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: cookie } })
    assert.equal((await go(cookieFor(store, 'admin', 'admin:editor-pass'))).status, 302)
    assert.equal((await go(cookieFor(store, 'editor', 'admin:old-pass'))).status, 302)
    assert.equal((await go(`${session.COOKIE_NAME}=garbage`)).status, 302)
    const c = cookieFor(store, 'editor', 'admin:editor-pass', T0 + 1000)
    clock.t = T0 + 2000
    assert.equal((await go(c)).status, 302)
})

test('viewer cookie stops working after the viewer password changes or the viewer is removed', async () => {
    const { guard, store } = await protectedGuard()
    const cookie = cookieFor(store, 'viewer', store.data.viewer.passwordHash)
    const go = () => run(guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: cookie } })
    assert.equal((await go()).next, true)
    assert.deepEqual(await guard.update({ enabled: true, paths: ['/dashboard'], viewer: { username: 'class', password: 'new-viewer-pass' } }), { ok: true })
    assert.equal((await go()).status, 302)

    const ctx2 = await protectedGuard()
    const cookie2 = cookieFor(ctx2.store, 'viewer', ctx2.store.data.viewer.passwordHash)
    await ctx2.guard.update({ enabled: true, paths: ['/dashboard'], viewer: null })
    const r = await run(ctx2.guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: cookie2 } })
    assert.equal(r.status, 302)
})

test('editor cookie stops working when editor env vars are unset', async () => {
    const ctx = await protectedGuard()
    const cookie = cookieFor(ctx.store, 'editor', 'admin:editor-pass')
    ctx.setEditor(null)
    const r = await run(ctx.guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: cookie } })
    assert.equal(r.status, 302)
})

// ---------------------------------------------------------------- checkRequest

test('checkRequest returns public / ok / denied', async () => {
    const { guard } = await protectedGuard()
    const ip = '10.0.0.9'
    assert.equal(await guard.checkRequest({ path: '/open', headers: {} }, ip), 'public')
    assert.equal(await guard.checkRequest({ path: '/red/x', headers: {} }, ip), 'public')
    assert.equal(await guard.checkRequest({ path: '/dashboard/socket.io', headers: {} }, ip), 'denied')
    assert.equal(await guard.checkRequest({ path: '/dashboard', headers: { authorization: basic('admin', 'editor-pass') } }, ip), 'ok')
    assert.equal(await guard.checkRequest({ path: '/%E0%A4%A', headers: {} }, ip), 'denied')
    const notReady = makeGuard().guard
    assert.equal(await notReady.checkRequest({ path: '/open', headers: {} }, ip), 'denied')
})

test('checkRequest requires an ip and counts failures against it', async () => {
    const { guard, limiter } = await protectedGuard()
    for (const ip of [undefined, '', null, 5]) {
        assert.throws(() => guard.checkRequest({ path: '/dashboard', headers: {} }, ip), TypeError)
    }
    const bad = { path: '/dashboard', headers: { authorization: basic('class', 'nope') } }
    for (let i = 0; i < 3; i++) assert.equal(await guard.checkRequest(bad, '10.9.9.9'), 'denied')
    assert.equal(limiter.check('10.9.9.9', T0).blocked, true)
})

// ---------------------------------------------------------------- update / config

test('update: refuses enabling with no account at all', async () => {
    const { guard, store } = await readyGuard({ editor: null })
    const r = await guard.update({ enabled: true, paths: ['/x'], viewer: null })
    assert.equal(r.ok, false)
    assert.ok(r.errors.some(e => e.field === 'enabled'))
    assert.equal(store.saves, 1) // only the first-run secret save
    assert.deepEqual(await guard.update({ enabled: false, paths: ['/x'], viewer: null }), { ok: true })
})

test('update: editor with empty password counts as no editor account', async () => {
    const { guard } = await readyGuard({ editor: { username: 'admin', password: '' } })
    const r = await guard.update({ enabled: true, paths: ['/x'], viewer: null })
    assert.equal(r.ok, false)
    assert.equal(guard.getPublicConfig().editorLoginConfigured, false)
})

test('update: field errors for short viewer password and bad patterns', async () => {
    const { guard } = await readyGuard()
    const r = await guard.update({ enabled: true, paths: ['/ok', 'bad'], viewer: { username: 'v', password: '1234567' } })
    assert.equal(r.ok, false)
    assert.ok(r.errors.some(e => e.field === 'viewer.password'))
    assert.ok(r.errors.some(e => e.field === 'paths' && e.index === 1 && typeof e.message === 'string'))
    const u = await guard.update({ enabled: true, paths: ['/ok'], viewer: { username: '', password: '12345678' } })
    assert.ok(u.errors.some(e => e.field === 'viewer.username'))
    const colon = await guard.update({ enabled: true, paths: ['/ok'], viewer: { username: 'a:b', password: '12345678' } })
    assert.ok(colon.errors.some(e => e.field === 'viewer.username'))
    const types = await guard.update({ enabled: 'yes', paths: 'x', viewer: 5 })
    assert.equal(types.ok, false)
    assert.deepEqual(types.errors.map(e => e.field).sort(), ['enabled', 'paths', 'viewer'])
})

test('update: new viewer needs a password; omitted password keeps the existing hash', async () => {
    const { guard, store } = await readyGuard()
    const r = await guard.update({ enabled: false, paths: [], viewer: { username: 'class' } })
    assert.ok(r.errors.some(e => e.field === 'viewer.password'))
    await guard.update({ enabled: false, paths: [], viewer: { username: 'class', password: 'viewer-pass' } })
    const hash = store.data.viewer.passwordHash
    assert.match(hash, /^\$2[aby]\$/)
    assert.ok(await bcrypt.compare('viewer-pass', hash))
    await guard.update({ enabled: true, paths: ['/d'], viewer: { username: 'renamed' } })
    assert.equal(store.data.viewer.passwordHash, hash)
    assert.equal(store.data.viewer.username, 'renamed')
    await guard.update({ enabled: true, paths: ['/d'], viewer: { username: 'renamed', password: '' } })
    assert.equal(store.data.viewer.passwordHash, hash)
})

test('update: production bcrypt cost is 10', async () => {
    const store = memoryStore()
    const guard = createGuard({
        store,
        limiter: createLimiter({ maxFails: 3, maxTotalFails: 9, lockMs: 1000 }),
        adminRoot: '/red',
        editorAccount: () => null,
        log: quietLog
    })
    await guard.load()
    await guard.update({ enabled: false, paths: [], viewer: { username: 'v', password: 'password1' } })
    assert.equal(bcrypt.getRounds(store.data.viewer.passwordHash), 10)
})

test('update: normalises patterns and keeps the secret', async () => {
    const { guard, store } = await readyGuard()
    const secret = store.data.secret
    await guard.update({ enabled: true, paths: [' /api/* ', '/dash/'], viewer: null })
    assert.deepEqual(store.data.paths, ['/api', '/dash'])
    assert.equal(store.data.secret, secret)
})

test('update: state only changes after save succeeds', async () => {
    const { guard, store } = await readyGuard()
    store.failSave = true
    await assert.rejects(guard.update({ enabled: true, paths: ['/x'], viewer: null }))
    assert.equal(guard.getPublicConfig().enabled, false)
    assert.equal((await run(guard.httpMiddleware, { path: '/x', headers: page })).next, true)
})

test('update: concurrent calls are serialised', async () => {
    const { guard, store } = await readyGuard()
    const order = []
    const save = store.save
    let active = 0
    store.save = async cfg => {
        active++
        assert.equal(active, 1, 'two saves ran at once')
        order.push(cfg.paths[0])
        await new Promise(resolve => setTimeout(resolve, 20))
        await save(cfg)
        active--
    }
    const a = guard.update({ enabled: true, paths: ['/a'], viewer: { username: 'v', password: 'password1' } })
    const b = guard.update({ enabled: true, paths: ['/b'], viewer: { username: 'v' } })
    assert.deepEqual(await Promise.all([a, b]), [{ ok: true }, { ok: true }])
    assert.deepEqual(order, ['/a', '/b'])
    assert.deepEqual(store.data.paths, ['/b'])
})

test('update before load is refused', async () => {
    const { guard } = makeGuard()
    await assert.rejects(guard.update({ enabled: false, paths: [], viewer: null }))
})

test('onChange is called after a successful update only', async () => {
    const { guard } = await readyGuard()
    let calls = 0
    guard.onChange(() => { calls++ })
    await guard.update({ enabled: true, paths: ['bad'], viewer: null })
    assert.equal(calls, 0)
    await guard.update({ enabled: true, paths: ['/ok'], viewer: null })
    assert.equal(calls, 1)
})

test('getPublicConfig never leaks passwordHash or secret', async () => {
    const { guard, store } = await protectedGuard()
    guard.setDashboardBases(['/dashboard'])
    const c = guard.getPublicConfig()
    const text = JSON.stringify(c)
    assert.ok(!text.includes('passwordHash'))
    assert.ok(!text.includes(store.data.secret))
    assert.ok(!text.includes(store.data.viewer.passwordHash))
    assert.deepEqual(c, {
        enabled: true,
        paths: ['/dashboard'],
        viewer: { username: 'class', hasPassword: true },
        editorLoginConfigured: true,
        dashboardBases: ['/dashboard'],
        sharedConnectionWarnings: []
    })
})

test('sharedConnectionWarnings lists patterns overlapping a dashboard base but not equal to it', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard/grades', '/Dashboard', '/api', '/'] })
    guard.setDashboardBases(['/dashboard'])
    assert.deepEqual(guard.getPublicConfig().sharedConnectionWarnings, ['/dashboard/grades', '/'])
})

test('an exception inside the check → 500, never next()', async () => {
    const ctx = await protectedGuard()
    ctx.setEditor(() => { throw new Error('boom') })
    const r = await run(ctx.guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'x') } })
    assert.equal(r.next, false)
    assert.equal(r.status, 500)
})

test('update: viewer password null keeps the existing hash', async () => {
    const { guard, store } = await protectedGuard()
    const hash = store.data.viewer.passwordHash
    assert.deepEqual(await guard.update({ enabled: true, paths: ['/d'], viewer: { username: 'class', password: null } }), { ok: true })
    assert.equal(store.data.viewer.passwordHash, hash)
    const n = await guard.update({ enabled: true, paths: ['/d'], viewer: { username: 'class', password: 12345678 } })
    assert.ok(n.errors.some(e => e.field === 'viewer.password'))
})

test('an exception thrown by next() is logged, not an unhandled rejection', async () => {
    const { guard } = await readyGuard()
    let thrown = 0
    await new Promise(resolve => {
        guard.httpMiddleware({ method: 'GET', path: '/x', url: '/x', headers: {}, socket: { remoteAddress: '1' } },
            { setHeader () {}, end () { throw new Error('should not reply') } },
            () => { thrown++; setImmediate(resolve); throw new Error('downstream') })
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(thrown, 1)
})

// ---------------------------------------------------------------- fix round 1

test('Express-unsafe spellings (dot segments, encoded slashes) → 400, never next()', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard', '/api'] })
    for (const path of ['/dashboard/../red', '/dashboard/..%2F..%2Fred', '/api/..%2F_auth', '/api/..', '/api/%5c..']) {
        for (const headers of [page, { Authorization: basic('admin', 'editor-pass') }, {}]) {
            for (const mw of [guard.httpMiddleware, guard.staticMiddleware]) {
                const r = await run(mw, { path, headers })
                assert.equal(r.next, false, path)
                assert.equal(r.status, 400, path)
            }
        }
    }
})

test('parallel wrong passwords from one IP: at most maxFails reach bcrypt, the rest 429', async () => {
    const { guard, limiter } = await protectedGuard({ editor: null })
    const original = bcrypt.compare
    let compares = 0
    bcrypt.compare = async (...args) => {
        compares++
        await new Promise(resolve => setTimeout(resolve, 5))
        return original(...args)
    }
    try {
        const req = { path: '/dashboard', headers: { Authorization: basic('class', 'wrong-pass') }, ip: '10.5.5.5' }
        const results = await Promise.all(Array.from({ length: 20 }, () => run(guard.httpMiddleware, req)))
        const statuses = results.map(r => r.status)
        assert.ok(compares <= 3, `compares: ${compares}`)
        assert.equal(statuses.filter(s => s === 401).length, compares)
        assert.equal(statuses.filter(s => s === 429).length, 20 - compares)
        for (const r of results.filter(r => r.status === 429)) assert.ok(Number(r.headers['retry-after']) >= 1)
    } finally {
        bcrypt.compare = original
    }
    // in-flight count returns to zero: a fresh IP is not affected, and the guard still works
    const ok = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('class', 'viewer-pass') }, ip: '10.5.5.6' })
    assert.equal(ok.next, true)
    assert.equal(limiter.check('10.5.5.6', T0).blocked, false)
})

test('limiter.check pending argument; editor login behaviour unchanged without it', () => {
    const l = createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 })
    assert.equal(l.maxFails, 3)
    assert.equal(l.check('a', T0).blocked, false)
    assert.deepEqual(l.check('a', T0, 3), { blocked: true, retryAfter: 60 })
    l.fail('a', {}, T0)
    assert.equal(l.check('a', T0, 1).blocked, false)
    assert.equal(l.check('a', T0, 2).blocked, true)
    assert.equal(l.check('a', T0).blocked, false)
})

test('failed Basic with the editor username also counts on the editor limiter; other usernames only on the protected one', async () => {
    const calls = []
    const spy = name => ({
        check: () => ({ blocked: false, retryAfter: 0 }),
        fail: (ip, o) => calls.push([name, o]),
        succeed () {}
    })
    const spies = { limiter: spy('protected'), editorLimiter: spy('editor') }
    const { guard } = await protectedGuard({ ...spies, viewer: { username: 'class', password: 'viewer-pass' } })
    const go = (user, pass) => run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic(user, pass) } })
    assert.equal((await go('admin', 'wrong')).status, 401)
    assert.equal((await go('class', 'wrong')).status, 401)
    assert.equal((await go('someone', 'wrong')).status, 401)
    assert.deepEqual(calls, [
        ['protected', { global: true }], ['editor', { global: true }],
        ['protected', { global: true }],
        ['protected', { global: true }]
    ])

    // viewer sharing the editor username: a failure still counts on the editor limiter
    calls.length = 0
    const shared = (await protectedGuard({ ...spies, viewer: { username: 'admin', password: 'viewer-pass' } })).guard
    await run(shared.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'neither') } })
    assert.deepEqual(calls, [['protected', { global: true }], ['editor', { global: true }]])

    // the editor's global counter really locks after maxTotalFails editor-username failures from many IPs
    const editorLimiter = createLimiter({ maxFails: 3, maxTotalFails: 4, lockMs: 60_000 })
    const g = (await protectedGuard({ editorLimiter })).guard
    for (let i = 0; i < 4; i++) {
        await run(g.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'x') }, ip: '10.7.0.' + i })
    }
    assert.equal(editorLimiter.check('10.7.1.1', T0).blocked, true)
})

test('viewer-password failures from one IP block protected URLs but never the editor login for that IP', async () => {
    const { guard, limiter, editorLimiter } = await protectedGuard()
    const ip = '10.8.0.1'
    for (let i = 0; i < 10; i++) {
        await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('class', 'typo') }, ip })
    }
    // the protected limiter blocked after maxFails (3)
    assert.equal(limiter.check(ip, T0).blocked, true)
    const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('class', 'viewer-pass') }, ip })
    assert.equal(r.status, 429)
    // the editor limiter saw nothing
    assert.equal(editorLimiter.check(ip, T0).blocked, false)
    assert.deepEqual(editorLimiter.check(ip, T0, 2), { blocked: false, retryAfter: 0 })
})

test('a blocked editor login refuses editor-username attempts through protected URLs, but not viewer ones', async () => {
    const editorLimiter = createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 })
    const { guard, limiter } = await protectedGuard({ editorLimiter })
    const ip = '10.9.0.1'
    for (let i = 0; i < 3; i++) editorLimiter.fail(ip, { global: true }, T0)
    const r = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('admin', 'editor-pass') }, ip })
    assert.equal(r.status, 429)
    assert.ok(Number(r.headers['retry-after']) >= 1)
    assert.equal(limiter.check(ip, T0).blocked, false, 'the refused attempt is not counted as a failure')
    const v = await run(guard.httpMiddleware, { path: '/dashboard', headers: { Authorization: basic('class', 'viewer-pass') }, ip })
    assert.equal(v.next, true)
})

// ---------------------------------------------------------------- R15

test('protection off: every path passes untouched, even ones that would be 400 when on', async () => {
    const { guard } = await readyGuard()
    for (const path of ['/open%2Fx', '/dashboard/../red', '/%E0%A4%A', '/api/..']) {
        for (const mw of [guard.httpMiddleware, guard.staticMiddleware]) {
            assert.equal((await run(mw, { path, headers: page })).next, true, path)
        }
        assert.equal(await guard.checkRequest({ path, headers: {} }, '10.0.0.1'), 'public', path)
    }
    // still 400 when on, even for a path that is not listed
    const on = (await protectedGuard()).guard
    assert.equal((await run(on.httpMiddleware, { path: '/open%2Fx', headers: page })).status, 400)
})

// ---------------------------------------------------------------- R23 health check

test('/_auth/health answers 200 ok before load, with protection off, and with / protected', async () => {
    const health = async (guard, more = {}) => run(guard.httpMiddleware, { path: '/_auth/health', ...more })
    const check = r => {
        assert.equal(r.next, false)
        assert.equal(r.status, 200)
        assert.equal(r.body, 'ok')
        assert.match(r.headers['content-type'], /^text\/plain/)
        assert.equal(r.headers['cache-control'], 'no-store')
    }

    const unready = makeGuard().guard
    assert.equal(unready.ready, false)
    check(await health(unready))
    check(await health(unready, { method: 'HEAD' }))

    check(await health((await readyGuard()).guard))

    const all = (await protectedGuard({ paths: ['/'] })).guard
    check(await health(all))
    check(await health(all, { headers: page }))
    check(await health(all, { path: '/_AUTH/health/' }))
    // other pages are protected
    assert.equal((await run(all.httpMiddleware, { path: '/' })).status, 401)

    const post = await health(all, { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.allow, 'GET, HEAD')
})

// ---------------------------------------------------------------- R27

test('load: the first 3 failures are logged at debug level, later ones as errors', async () => {
    const lines = { debug: [], error: [] }
    const log = { warn () {}, info () {}, debug: m => lines.debug.push(m), error: m => lines.error.push(m) }
    const store = memoryStore()
    store.failLoads = 5
    const { guard } = makeGuard({ store, log })
    await guard.load()
    assert.equal(guard.ready, true)
    assert.equal(lines.debug.length, 3)
    assert.equal(lines.error.length, 2)
    assert.match(lines.error[0], /could not load config \(db down\); retrying in 8s/)

    // a log without debug just skips the quiet ones
    const store2 = memoryStore()
    store2.failLoads = 2
    const errors = []
    const g2 = makeGuard({ store: store2, log: { warn () {}, error: m => errors.push(m) } }).guard
    await g2.load()
    assert.deepEqual(errors, [])
})

test('update: patterns under the editor root or /_auth are refused', async () => {
    const { guard } = await readyGuard()
    const r = await guard.update({
        enabled: true,
        paths: ['/red', '/RED/x/*', '/_auth', '/_Auth/login', '/redder', '/', '/ok'],
        viewer: { username: 'v', password: '12345678' }
    })
    assert.equal(r.ok, false)
    const byIndex = Object.fromEntries(r.errors.filter(e => e.field === 'paths').map(e => [e.index, e.message]))
    assert.deepEqual(byIndex, {
        0: "This is the editor's own address and can't be protected here",
        1: "This is the editor's own address and can't be protected here",
        2: 'This address is used by the login page',
        3: 'This address is used by the login page'
    })
    const ok = await guard.update({ enabled: true, paths: ['/redder', '/'], viewer: { username: 'v', password: '12345678' } })
    assert.deepEqual(ok, { ok: true })
})

test('dashboard debug endpoints (<base>/_debug/...) need a login when a pattern overlaps the dashboard', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard/grades'] })
    guard.setDashboardBases(['/dashboard', '/other'])
    const status = async p => {
        const r = await run(guard.httpMiddleware, { path: p })
        return r.next ? 'next' : r.status
    }
    assert.equal(await status('/dashboard/_debug/x'), 401)
    assert.equal(await status('/Dashboard/_DEBUG'), 401)
    assert.equal(await status('/dashboard/page1'), 'next', 'other pages of the dashboard stay public')
    assert.equal(await status('/other/_debug/x'), 'next', 'a dashboard with no protected pattern stays public')
    assert.equal(await status('/unknown/_debug/x'), 'next', 'only known dashboard bases count')
    const ok = await run(guard.httpMiddleware, { path: '/dashboard/_debug/x', headers: { Authorization: basic('class', 'viewer-pass') } })
    assert.equal(ok.next, true)

    // dashboard at the root
    const root = (await protectedGuard({ paths: ['/grades'] })).guard
    root.setDashboardBases(['/'])
    assert.equal((await run(root.httpMiddleware, { path: '/_debug/x' })).status, 401)

    // protection off: public
    const off = (await readyGuard()).guard
    off.setDashboardBases(['/dashboard'])
    assert.equal((await run(off.httpMiddleware, { path: '/dashboard/_debug/x' })).next, true)
})
