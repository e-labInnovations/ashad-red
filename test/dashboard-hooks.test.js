const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { createGuard } = require('../plugins/protected-urls/src/guard')
const { createDashboardHooks } = require('../plugins/protected-urls/src/dashboard-hooks')
const session = require('../plugins/protected-urls/src/session')
const { createLimiter } = require('../loginguard')

const EDITOR = { username: 'admin', password: 'editor-pass' }
const VIEWER = { username: 'class', password: 'viewer-pass' }
const T0 = 1_000_000_000_000
const quietLog = { warn () {}, error () {}, info () {} }

function memoryStore () {
    const store = {
        data: null,
        async load () { return store.data === null ? null : JSON.parse(JSON.stringify(store.data)) },
        async save (config) { store.data = JSON.parse(JSON.stringify(config)) }
    }
    return store
}

// A loaded guard with a viewer login. enabled: false by default, because the hooks
// must work whether or not protection is on.
async function makeGuard ({ enabled = false, httpNodeRoot = '/', load = true } = {}) {
    const store = memoryStore()
    let editor = EDITOR
    let clock = T0
    const guard = createGuard({
        store,
        limiter: createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 }),
        adminRoot: '/red',
        httpNodeRoot,
        editorAccount: () => editor,
        now: () => clock,
        failDelayMs: 0,
        bcryptCost: 4,
        sleep: async () => {},
        log: quietLog
    })
    if (load) {
        await guard.load()
        assert.deepEqual(await guard.update({ enabled, paths: ['/dashboard'], viewer: VIEWER }), { ok: true })
    }
    return { guard, store, setEditor: e => { editor = e }, setClock: t => { clock = t } }
}

function cookieFor (store, account, material, exp = T0 + session.MAX_AGE_MS) {
    const secret = store.data.secret
    const token = session.sign({ account, exp, fp: session.fingerprint(material, secret) }, secret)
    return `${session.COOKIE_NAME}=${token}`
}
const editorCookie = store => cookieFor(store, 'editor', 'admin:editor-pass')
const viewerCookie = store => cookieFor(store, 'viewer', store.data.viewer.passwordHash)

const VIEWER_USER = { userId: 'viewer', username: 'class', name: 'class', account: 'viewer' }

// The socket.io path exactly as @flowfuse/node-red-dashboard 1.37.0 computes it.
function dashboardSocketPath (httpNodeRoot, basePath) {
    let p = path.posix.join(httpNodeRoot, basePath, 'socket.io')
    if (!p.startsWith('/')) p = '/' + p
    return p
}

// ---------------------------------------------------------------- guard.identify

test('identify: a valid viewer or editor cookie names the account', async () => {
    const { guard, store } = await makeGuard()
    assert.deepEqual(guard.identify({ cookie: viewerCookie(store) }), { account: 'viewer', username: 'class' })
    assert.deepEqual(guard.identify({ cookie: 'a=b; ' + editorCookie(store) }), { account: 'editor', username: 'admin' })
})

test('identify: works with protection on too', async () => {
    const { guard, store } = await makeGuard({ enabled: true })
    assert.deepEqual(guard.identify({ cookie: viewerCookie(store) }), { account: 'viewer', username: 'class' })
})

test('identify: no cookie, odd headers or a tampered cookie → null', async () => {
    const { guard, store } = await makeGuard()
    assert.equal(guard.identify({}), null)
    assert.equal(guard.identify(undefined), null)
    assert.equal(guard.identify(null), null)
    assert.equal(guard.identify({ cookie: 42 }), null)
    assert.equal(guard.identify({ authorization: 'Basic ' + Buffer.from('class:viewer-pass').toString('base64') }), null,
        'Basic headers are not used')
    const good = viewerCookie(store)
    const tampered = good.slice(0, -2) + (good.endsWith('AA') ? 'BB' : 'AA')
    assert.equal(guard.identify({ cookie: tampered }), null)
    assert.equal(guard.identify({ cookie: cookieFor(store, 'admin', 'x') }), null, 'unknown account names')
})

test('identify: an expired cookie → null', async () => {
    const { guard, store } = await makeGuard()
    assert.equal(guard.identify({ cookie: cookieFor(store, 'viewer', store.data.viewer.passwordHash, T0 - 1) }), null)
})

test('identify: a removed viewer or a changed viewer password → null', async () => {
    const { guard, store } = await makeGuard()
    const old = viewerCookie(store)
    assert.deepEqual(await guard.update({ enabled: false, paths: [], viewer: { username: 'class', password: 'another-pass' } }), { ok: true })
    assert.equal(guard.identify({ cookie: old }), null, 'changed password')
    const fresh = viewerCookie(store)
    assert.deepEqual(guard.identify({ cookie: fresh }), { account: 'viewer', username: 'class' })
    assert.deepEqual(await guard.update({ enabled: false, paths: [], viewer: null }), { ok: true })
    assert.equal(guard.identify({ cookie: fresh }), null, 'removed viewer')
})

test('identify: a removed or changed editor login → null', async () => {
    const { guard, store, setEditor } = await makeGuard()
    const cookie = editorCookie(store)
    setEditor({ username: 'admin', password: 'new-pass' })
    assert.equal(guard.identify({ cookie }), null)
    setEditor(null)
    assert.equal(guard.identify({ cookie }), null)
})

test('identify: null before the guard has loaded', async () => {
    const { guard } = await makeGuard({ load: false })
    assert.equal(guard.ready, false)
    assert.equal(guard.identify({ cookie: 'nr_auth=x.y' }), null)
})

// ---------------------------------------------------------------- onSetup

test('onSetup: logged in → socket path and user; no cookie → {}', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    assert.deepEqual(hooks.onSetup({ path: '/dashboard' }, { headers: { cookie: viewerCookie(store) } }, {}), {
        socketio: { path: '/dashboard/socket.io', auth: { user: VIEWER_USER } }
    })
    assert.deepEqual(hooks.onSetup({ path: '/dashboard' }, { headers: {} }, {}), {})
    assert.deepEqual(hooks.onSetup({ path: '/dashboard' }, {}, {}), {})
})

test('onSetup: the editor login gives the editor username', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    assert.deepEqual(hooks.onSetup({ path: '/dashboard' }, { headers: { cookie: editorCookie(store) } }).socketio.auth.user,
        { userId: 'editor', username: 'admin', name: 'admin', account: 'editor' })
})

test('onSetup: the user object holds nothing but the four fields', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const user = hooks.onSetup({ path: '/dashboard' }, { headers: { cookie: viewerCookie(store) } }).socketio.auth.user
    assert.deepEqual(Object.keys(user).sort(), ['account', 'name', 'userId', 'username'])
})

test('onSetup: httpNodeRoot /api → /api/dashboard/socket.io', async () => {
    const { guard, store } = await makeGuard({ httpNodeRoot: '/api' })
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/api' })
    const r = hooks.onSetup({ path: '/dashboard' }, { headers: { cookie: viewerCookie(store) } }, {})
    assert.equal(r.socketio.path, '/api/dashboard/socket.io')
})

test('onSetup: socket path matches the dashboard formula', async () => {
    for (const root of ['/', '/api', '/api/']) {
        const { guard, store } = await makeGuard({ httpNodeRoot: root })
        const hooks = createDashboardHooks({ guard, httpNodeRoot: root })
        for (const base of ['/dashboard', '/school/', 'kiosk', '/']) {
            const r = hooks.onSetup({ path: base }, { headers: { cookie: viewerCookie(store) } }, {})
            assert.equal(r.socketio.path, dashboardSocketPath(root, base), `root ${root}, base ${base}`)
        }
    }
})

test('onSetup: never throws on odd input', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/', log: quietLog })
    const req = { headers: { cookie: viewerCookie(store) } }
    assert.deepEqual(hooks.onSetup(undefined, req), {})
    assert.deepEqual(hooks.onSetup({}, req), {})
    assert.deepEqual(hooks.onSetup({ path: '/dashboard' }, undefined), {})
})

// ---------------------------------------------------------------- onAddConnectionCredentials

test('onAddConnectionCredentials: sets _client.user and keeps other _client fields', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const msg = { payload: 1, _client: { socketId: 'abc', socketIp: '10.0.0.5' } }
    const out = hooks.onAddConnectionCredentials({ handshake: { headers: { cookie: viewerCookie(store) } } }, msg)
    assert.strictEqual(out, msg)
    assert.deepEqual(out, { payload: 1, _client: { socketId: 'abc', socketIp: '10.0.0.5', user: VIEWER_USER } })
})

test('onAddConnectionCredentials: creates _client when missing', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const out = hooks.onAddConnectionCredentials({ handshake: { headers: { cookie: viewerCookie(store) } } }, { payload: 1 })
    assert.deepEqual(out, { payload: 1, _client: { user: VIEWER_USER } })
})

test('onAddConnectionCredentials: no cookie → msg unchanged', async () => {
    const { guard } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const msg = { payload: 1, _client: { socketId: 'abc' } }
    const out = hooks.onAddConnectionCredentials({ handshake: { headers: {} } }, msg)
    assert.strictEqual(out, msg)
    assert.deepEqual(out, { payload: 1, _client: { socketId: 'abc' } })
})

test('onAddConnectionCredentials: never throws', async () => {
    const { guard } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/', log: quietLog })
    const msg = { payload: 1 }
    assert.strictEqual(hooks.onAddConnectionCredentials({}, msg), msg)
    assert.strictEqual(hooks.onAddConnectionCredentials(undefined, msg), msg)
    assert.strictEqual(hooks.onAddConnectionCredentials(null, msg), msg)
    assert.deepEqual(msg, { payload: 1 })
    assert.equal(hooks.onAddConnectionCredentials({}, undefined), undefined)
    assert.equal(hooks.onAddConnectionCredentials({}, 'text'), 'text')

    const broken = createDashboardHooks({ guard: { identify () { throw new Error('boom') } }, httpNodeRoot: '/', log: quietLog })
    const m = { payload: 2 }
    assert.strictEqual(broken.onAddConnectionCredentials({ handshake: { headers: {} } }, m), m)
    assert.deepEqual(m, { payload: 2 })
    assert.deepEqual(broken.onSetup({ path: '/dashboard' }, { headers: {} }), {})
})

test('onAddConnectionCredentials: a forged _client.user without a cookie is removed', async () => {
    const { guard } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const msg = { payload: 1, _client: { socketId: 'abc', user: { account: 'editor', username: 'admin' } } }
    const out = hooks.onAddConnectionCredentials({ handshake: { headers: {} } }, msg)
    assert.strictEqual(out, msg)
    assert.deepEqual(out, { payload: 1, _client: { socketId: 'abc' } })
})

test('onAddConnectionCredentials: a forged _client.user is replaced by the real login', async () => {
    const { guard, store } = await makeGuard()
    const hooks = createDashboardHooks({ guard, httpNodeRoot: '/' })
    const msg = { payload: 1, _client: { socketId: 'abc', user: { account: 'editor', username: 'admin', extra: 1 } } }
    hooks.onAddConnectionCredentials({ handshake: { headers: { cookie: viewerCookie(store) } } }, msg)
    assert.deepEqual(msg, { payload: 1, _client: { socketId: 'abc', user: VIEWER_USER } })
})

test('onAddConnectionCredentials: on an error any existing user is dropped', () => {
    const broken = createDashboardHooks({ guard: { identify () { throw new Error('boom') } }, httpNodeRoot: '/', log: quietLog })
    const msg = { payload: 1, _client: { socketId: 'abc', user: { account: 'editor' } } }
    assert.strictEqual(broken.onAddConnectionCredentials({ handshake: { headers: {} } }, msg), msg)
    assert.deepEqual(msg, { payload: 1, _client: { socketId: 'abc' } })
})
