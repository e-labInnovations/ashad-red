const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createGuard } = require('../plugins/protected-urls/src/guard')
const session = require('../plugins/protected-urls/src/session')
const { createLimiter } = require('../loginguard')

const EDITOR = { username: 'admin', password: 'editor-pass' }
const T0 = 1_000_000_000_000
const quietLog = { warn () {}, error () {}, info () {} }

function memoryStore () {
    const store = {
        data: null,
        failLoads: 0,
        async load () {
            if (store.failLoads > 0) {
                store.failLoads--
                throw new Error('db down')
            }
            return store.data === null ? null : JSON.parse(JSON.stringify(store.data))
        },
        async save (config) { store.data = JSON.parse(JSON.stringify(config)) }
    }
    return store
}

function makeGuard (opts = {}) {
    const store = memoryStore()
    let editor = opts.editor === undefined ? EDITOR : opts.editor
    const guard = createGuard({
        store,
        limiter: opts.limiter || createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 }),
        adminRoot: '/red',
        httpNodeRoot: opts.httpNodeRoot,
        editorAccount: () => editor,
        now: () => T0,
        failDelayMs: 0,
        bcryptCost: 4,
        sleep: async () => {},
        log: quietLog
    })
    return { guard, store, setEditor: e => { editor = e } }
}

const VIEWER = { username: 'class', password: 'viewer-pass' }

async function protectedGuard (opts = {}) {
    const ctx = makeGuard(opts)
    await ctx.guard.load()
    const r = await ctx.guard.update({
        enabled: opts.enabled === undefined ? true : opts.enabled,
        paths: opts.paths || ['/dashboard'],
        viewer: opts.viewer === undefined ? VIEWER : opts.viewer
    })
    assert.deepEqual(r, { ok: true })
    return ctx
}

function cookieFor (store, account, material) {
    const secret = store.data.secret
    const token = session.sign({ account, exp: T0 + session.MAX_AGE_MS, fp: session.fingerprint(material, secret) }, secret)
    return `${session.COOKIE_NAME}=${token}`
}
const editorCookie = store => cookieFor(store, 'editor', 'admin:editor-pass')
const viewerCookie = store => cookieFor(store, 'viewer', store.data.viewer.passwordHash)

function basic (user, pass) {
    return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64')
}

let nextId = 1
function fakeSocket ({ url = '/dashboard/socket.io/?EIO=4&transport=polling', headers = {}, xdomain = false, ip = '10.0.0.5', connUrl } = {}) {
    // client.conn models the engine.io connection: an emitter with readyState.
    const conn = new EventEmitter()
    conn.request = { url: connUrl || url }
    conn.readyState = 'open'
    conn.close = () => {
        socket.closed = true
        conn.readyState = 'closed'
        conn.emit('close', 'forced close')
    }
    const socket = {
        id: 's' + nextId++,
        handlers: {},
        closed: false,
        connected: false,
        disconnected: null,
        handshake: { headers, xdomain, url, address: ip },
        request: { headers, socket: { remoteAddress: ip } },
        client: { conn },
        disconnect (close) {
            socket.disconnected = close
            const wasConnected = socket.connected
            socket.connected = false
            if (wasConnected && socket.handlers.disconnect) socket.handlers.disconnect('server namespace disconnect')
        },
        on (event, fn) { socket.handlers[event] = fn }
    }
    return socket
}

// Resolves with { next: [args] } when next is called, or { ended: true } when the
// middleware closes / disconnects the socket instead.
function connect (guard, socket) {
    return new Promise(resolve => {
        const origClose = socket.client.conn.close
        socket.client.conn.close = () => { origClose(); resolve({ ended: 'close' }) }
        const origDisconnect = socket.disconnect
        socket.disconnect = close => {
            socket.disconnect = origDisconnect
            origDisconnect(close)
            resolve({ ended: 'disconnect' })
        }
        guard.ioMiddleware(socket, (...args) => {
            if (args.length === 0) socket.connected = true
            resolve({ next: args })
        })
    })
}

function verify (guard, req) {
    return new Promise(resolve => {
        guard.verifyClient({ origin: 'x', secure: false, req }, (result, code) => resolve({ result, code }))
    })
}

// ---------------------------------------------------------------- default checks

test('keeps the dashboard default: first connect over websocket transport is closed', async () => {
    const { guard } = await protectedGuard()
    const s = fakeSocket({ connUrl: '/dashboard/socket.io/?EIO=4&transport=websocket' })
    const r = await connect(guard, s)
    assert.equal(r.ended, 'close')
    assert.equal(s.closed, true)
})

test('keeps the dashboard default: cross-domain handshake is disconnected', async () => {
    const { guard } = await protectedGuard()
    const s = fakeSocket({ xdomain: true })
    const r = await connect(guard, s)
    assert.equal(r.ended, 'disconnect')
    assert.equal(s.disconnected, true)
})

// ---------------------------------------------------------------- auth

test('protected dashboard base: no auth → Unauthorized; cookie or Basic → next()', async () => {
    const { guard, store } = await protectedGuard({ paths: ['/dashboard/grades'] })
    guard.setDashboardBases(['/dashboard'])

    const r1 = await connect(guard, fakeSocket())
    assert.equal(r1.next.length, 1)
    assert.ok(r1.next[0] instanceof Error)
    assert.equal(r1.next[0].message, 'Unauthorized')

    for (const headers of [{ cookie: editorCookie(store) }, { cookie: viewerCookie(store) }, { authorization: basic('class', 'viewer-pass') }]) {
        const r = await connect(guard, fakeSocket({ headers }))
        assert.deepEqual(r.next, [])
    }

    const bad = await connect(guard, fakeSocket({ headers: { authorization: basic('class', 'wrong-pass') } }))
    assert.equal(bad.next[0].message, 'Unauthorized')
})

test('pattern covering the base, or /, also protects the socket', async () => {
    for (const p of ['/dashboard', '/', '/DASHBOARD/*']) {
        const { guard } = await protectedGuard({ paths: [p] })
        const r = await connect(guard, fakeSocket())
        assert.equal(r.next[0].message, 'Unauthorized', p)
    }
})

test('unrelated patterns and disabled protection let the socket through without auth', async () => {
    const a = await protectedGuard({ paths: ['/api'] })
    a.guard.setDashboardBases(['/dashboard'])
    assert.deepEqual((await connect(a.guard, fakeSocket())).next, [])
    const b = await protectedGuard({ paths: ['/dashboard'], enabled: false })
    assert.deepEqual((await connect(b.guard, fakeSocket())).next, [])
    const c = await protectedGuard({ paths: ['/dashboard2'] })
    c.guard.setDashboardBases(['/dashboard'])
    assert.deepEqual((await connect(c.guard, fakeSocket())).next, [])
})

test('socket base comes from the handshake path, with setDashboardBases as the source of truth', async () => {
    const { guard } = await protectedGuard({ paths: ['/ui/b'] })
    guard.setDashboardBases(['/ui/a', '/UI/B'])
    const a = await connect(guard, fakeSocket({ url: '/ui/a/socket.io/?EIO=4&transport=polling' }))
    assert.deepEqual(a.next, [])
    const b = await connect(guard, fakeSocket({ url: '/ui/b/socket.io/?EIO=4&transport=polling' }))
    assert.equal(b.next[0].message, 'Unauthorized')
})

test('httpNodeRoot is stripped from the socket path', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard'], httpNodeRoot: '/api/' })
    guard.setDashboardBases(['/dashboard', '/other'])
    const r = await connect(guard, fakeSocket({ url: '/api/dashboard/socket.io/?EIO=4&transport=polling' }))
    assert.equal(r.next[0].message, 'Unauthorized')
    const other = await connect(guard, fakeSocket({ url: '/api/other/socket.io/?EIO=4&transport=polling' }))
    assert.deepEqual(other.next, [])
})

test('extra segments after /socket.io/ cannot move the socket off its base', async () => {
    const { guard, store } = await protectedGuard({ paths: ['/dashboard/grades'] })
    guard.setDashboardBases(['/dashboard'])
    const urls = [
        '/dashboard/socket.io/x?EIO=4&transport=polling',
        '/dashboard/socket.io/socket.io/?EIO=4',
        '/DASHBOARD/Socket.IO/x?EIO=4&transport=polling',
        '/dashboard/socket.io/x/y?EIO=4&transport=polling'
    ]
    for (const url of urls) {
        assert.equal((await connect(guard, fakeSocket({ url }))).next[0].message, 'Unauthorized', url)
        assert.deepEqual((await connect(guard, fakeSocket({ url, headers: { cookie: viewerCookie(store) } }))).next, [], url)
    }
})

test('without a known base, the path is cut at the first socket.io segment', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard/grades'] })
    // No bases learned: an unknown base needs a login while protection is on.
    const r = await connect(guard, fakeSocket({ url: '/dashboard/socket.io/socket.io/?EIO=4' }))
    assert.equal(r.next[0].message, 'Unauthorized')
    const other = await connect(guard, fakeSocket({ url: '/elsewhere/socket.io/?EIO=4' }))
    assert.equal(other.next[0].message, 'Unauthorized')
})

test('unknown base needs a login while protection is enabled, even with unrelated patterns', async () => {
    const { guard, store } = await protectedGuard({ paths: ['/api'] })
    guard.setDashboardBases(['/dashboard'])
    const url = '/unknown/socket.io/?EIO=4&transport=polling'
    assert.equal((await connect(guard, fakeSocket({ url }))).next[0].message, 'Unauthorized')
    assert.deepEqual((await connect(guard, fakeSocket({ url, headers: { cookie: editorCookie(store) } }))).next, [])
    const off = await protectedGuard({ paths: ['/api'], enabled: false })
    assert.deepEqual((await connect(off.guard, fakeSocket({ url }))).next, [])
})

test('odd socket paths are refused when protection is on', async () => {
    const { guard } = await protectedGuard({ paths: ['/dashboard'] })
    const r = await connect(guard, fakeSocket({ url: '/x/..%2Fdashboard/socket.io/?EIO=4' }))
    assert.equal(r.next[0].message, 'Unauthorized')
})

test('guard not loaded yet → socket refused with Unavailable', async () => {
    const { guard } = makeGuard()
    const r = await connect(guard, fakeSocket())
    assert.equal(r.next[0].message, 'Unavailable')
})

test('an exception inside the check refuses the socket instead of escaping', async () => {
    const { guard } = await protectedGuard()
    const s = fakeSocket()
    Object.defineProperty(s.handshake, 'headers', { get () { throw new Error('boom') } })
    const r = await connect(guard, s)
    assert.equal(r.next[0].message, 'Unauthorized')
})

// ---------------------------------------------------------------- re-check on change

test('removing the viewer disconnects viewer sockets; editor sockets stay', async () => {
    const { guard, store } = await protectedGuard()
    const viewer = fakeSocket({ headers: { cookie: viewerCookie(store) } })
    const editor = fakeSocket({ headers: { cookie: editorCookie(store) } })
    assert.deepEqual((await connect(guard, viewer)).next, [])
    assert.deepEqual((await connect(guard, editor)).next, [])

    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: null })
    assert.equal(viewer.disconnected, true)
    assert.equal(editor.disconnected, null)
})

test('changing the viewer password disconnects viewer sockets', async () => {
    const { guard } = await protectedGuard()
    const viewer = fakeSocket({ headers: { authorization: basic('class', 'viewer-pass') } })
    assert.deepEqual((await connect(guard, viewer)).next, [])
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: { username: 'class' } })
    assert.equal(viewer.disconnected, null, 'same password kept → stays')
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: { username: 'class', password: 'new-password' } })
    assert.equal(viewer.disconnected, true)
})

test('editor sockets are dropped when the editor account vanishes', async () => {
    const ctx = await protectedGuard()
    const editor = fakeSocket({ headers: { cookie: editorCookie(ctx.store) } })
    assert.deepEqual((await connect(ctx.guard, editor)).next, [])
    ctx.setEditor(null)
    await ctx.guard.update({ enabled: true, paths: ['/dashboard'], viewer: { username: 'class' } })
    assert.equal(editor.disconnected, true)
})

test('anonymous sockets are dropped once their base becomes protected', async () => {
    const { guard } = await protectedGuard({ paths: ['/api'] })
    guard.setDashboardBases(['/dashboard', '/other'])
    const anon = fakeSocket()
    const other = fakeSocket({ url: '/other/socket.io/?EIO=4&transport=polling' })
    assert.deepEqual((await connect(guard, anon)).next, [])
    assert.deepEqual((await connect(guard, other)).next, [])
    await guard.update({ enabled: true, paths: ['/api', '/dashboard/grades'], viewer: { username: 'class' } })
    assert.equal(anon.disconnected, true)
    assert.equal(other.disconnected, null)
})

test('disconnected sockets are forgotten', async () => {
    const { guard, store } = await protectedGuard()
    const viewer = fakeSocket({ headers: { cookie: viewerCookie(store) } })
    assert.deepEqual((await connect(guard, viewer)).next, [])
    viewer.handlers.disconnect('transport close')
    let kicked = false
    viewer.disconnect = () => { kicked = true }
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: null })
    assert.equal(kicked, false, 'should not be disconnected again')
})

test('a handshake whose connection closes without a disconnect event is forgotten', async () => {
    const { guard, store } = await protectedGuard()
    const viewer = fakeSocket({ headers: { cookie: viewerCookie(store) } })
    assert.deepEqual((await connect(guard, viewer)).next, [])
    // socket.io cleans up a socket whose conn closed before connect, without 'disconnect'.
    viewer.connected = false
    viewer.client.conn.readyState = 'closed'
    viewer.client.conn.emit('close', 'transport close')
    let kicked = false
    viewer.disconnect = () => { kicked = true }
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: null })
    assert.equal(kicked, false, 'should have been untracked')
})

test('recheck prunes tracked sockets that are no longer connected', async () => {
    const { guard, store } = await protectedGuard()
    const viewer = fakeSocket({ headers: { cookie: viewerCookie(store) } })
    assert.deepEqual((await connect(guard, viewer)).next, [])
    viewer.connected = false
    viewer.client.conn.readyState = 'closed'
    viewer.client.conn.removeAllListeners('close')
    let kicked = false
    viewer.disconnect = () => { kicked = true }
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: null })
    assert.equal(kicked, false, 'should have been pruned')
})

test('repeated connect / disconnect over one engine.io connection does not pile up close listeners', async () => {
    const { guard, store } = await protectedGuard({ paths: ['/api'] })
    guard.setDashboardBases(['/dashboard'])
    const conn = fakeSocket().client.conn
    for (let i = 0; i < 15; i++) {
        const s = fakeSocket({ headers: { cookie: viewerCookie(store) } })
        s.client.conn = conn
        assert.deepEqual((await connect(guard, s)).next, [])
        assert.ok(conn.listenerCount('close') <= 1, 'after connect ' + i)
        s.disconnect(true)
        assert.equal(conn.listenerCount('close'), 0, 'after disconnect ' + i)
    }
    // Sockets forgotten by a recheck also drop their listener.
    const s = fakeSocket()
    s.client.conn = conn
    assert.deepEqual((await connect(guard, s)).next, [])
    assert.equal(conn.listenerCount('close'), 1)
    await guard.update({ enabled: true, paths: ['/dashboard'], viewer: { username: 'class' } })
    assert.equal(s.disconnected, true)
    assert.equal(conn.listenerCount('close'), 0)
})

// ---------------------------------------------------------------- websocket in

test('verifyClient declares two parameters (ws async form)', async () => {
    const { guard } = makeGuard()
    assert.equal(guard.verifyClient.length, 2)
})

test('verifyClient: listed path needs auth, others pass', async () => {
    const { guard, store } = await protectedGuard({ paths: ['/ws/live'] })
    const sock = { remoteAddress: '10.0.0.9' }
    assert.deepEqual(await verify(guard, { url: '/ws/live', headers: {}, socket: sock }), { result: false, code: 401 })
    assert.deepEqual(await verify(guard, { url: '/ws/live?x=1', headers: { cookie: viewerCookie(store) }, socket: sock }), { result: true, code: undefined })
    assert.deepEqual(await verify(guard, { url: '/ws/live', headers: { authorization: basic('admin', 'editor-pass') }, socket: sock }), { result: true, code: undefined })
    assert.deepEqual(await verify(guard, { url: '/ws/other', headers: {}, socket: sock }), { result: true, code: undefined })
    assert.deepEqual(await verify(guard, { url: '/ws/%2e%2e/live', headers: {}, socket: sock }), { result: false, code: 400 })
})

test('verifyClient strips httpNodeRoot', async () => {
    const { guard } = await protectedGuard({ paths: ['/ws/live'], httpNodeRoot: '/api' })
    const sock = { remoteAddress: '10.0.0.9' }
    assert.equal((await verify(guard, { url: '/api/ws/live', headers: {}, socket: sock })).code, 401)
    assert.equal((await verify(guard, { url: '/API/ws/live', headers: {}, socket: sock })).code, 401)
    assert.equal((await verify(guard, { url: '/api/ws/other', headers: {}, socket: sock })).result, true)
})

test('verifyClient: rate limit → 429, not ready → 503, exception → 500', async () => {
    const { guard } = await protectedGuard({ paths: ['/ws/live'] })
    const sock = { remoteAddress: '10.0.0.7' }
    const bad = { url: '/ws/live', headers: { authorization: basic('class', 'nope-nope') }, socket: sock }
    for (let i = 0; i < 3; i++) assert.equal((await verify(guard, bad)).code, 401)
    assert.equal((await verify(guard, bad)).code, 429)

    const fresh = makeGuard()
    assert.deepEqual(await verify(fresh.guard, { url: '/ws/live', headers: {}, socket: sock }), { result: false, code: 503 })

    assert.deepEqual(await verify(guard, null), { result: false, code: 500 })
})
