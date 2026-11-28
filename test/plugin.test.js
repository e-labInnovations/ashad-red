const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
// Set before requiring: loginguard reads its env vars at load time (keeps failures fast)
process.env.LOGIN_FAIL_DELAY = '1'
delete process.env.LOGIN_GUARD
const index = require('../plugins/protected-urls/src')
const loginGuard = require('../loginguard')

const quietLog = { error () {}, warn () {}, info () {} }

function tempDir (t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-urls-plugin-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}

// Waits for load() to finish, so the temp dir isn't removed while it writes there
// (a failed load would retry forever and keep the test process alive).
async function settled (guard) {
    for (let i = 0; i < 200 && !guard.ready; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(guard.ready, true)
    return guard
}

function baseSettings (extra = {}) {
    return Object.assign({ httpAdminRoot: '/red', appName: 'test-app' }, extra)
}

test('apply wires the guard into the settings', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const userDir = tempDir(t)
    const settings = baseSettings({ dashboard: { middleware: 'keep-me' }, httpStatic: '/srv/public' })
    const guard = index.apply(settings, { db: null, userDir })

    assert.strictEqual(index.getGuard(), guard)
    assert.strictEqual(settings.httpNodeAuth, guard.httpMiddleware)
    assert.strictEqual(settings.webSocketNodeVerifyClient, guard.verifyClient)
    assert.equal(settings.webSocketNodeVerifyClient.length, 2)
    assert.deepEqual(settings.dashboard, { middleware: 'keep-me', ioMiddleware: guard.ioMiddleware })
    assert.deepEqual(settings.httpStatic, [{ path: '/srv/public', root: '', middleware: guard.staticMiddleware }])

    await settled(guard)
    assert.ok(fs.existsSync(path.join(userDir, '.config.protection.json')), 'stores in <userDir>/.config.protection.json')
})

// Runs a middleware with a plain mock req/res; resolves to { next } or { status }.
function runMw (mw, { method = 'GET', path = '/', headers = {}, ip }) {
    return new Promise(resolve => {
        const req = { method, path, url: path, headers, socket: { remoteAddress: ip } }
        const res = {
            statusCode: 200,
            setHeader () {},
            set () {},
            status (c) { this.statusCode = c; return this },
            json () { resolve({ next: false, status: this.statusCode }); return this },
            end () { resolve({ next: false, status: this.statusCode }) }
        }
        mw(req, res, () => resolve({ next: true }))
    })
}

test('apply gives protected URLs their own limiter: viewer typos never block the editor login', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const saved = { u: process.env.NODE_RED_USERNAME, p: process.env.NODE_RED_PASSWORD }
    process.env.NODE_RED_USERNAME = 'editor'
    process.env.NODE_RED_PASSWORD = 'editor-pass-1'
    t.after(() => {
        for (const [k, v] of [['NODE_RED_USERNAME', saved.u], ['NODE_RED_PASSWORD', saved.p]]) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
    })
    const guard = await settled(index.apply(baseSettings(), { userDir: tempDir(t) }))
    assert.deepEqual(await guard.update({ enabled: true, paths: ['/secret'], viewer: { username: 'class', password: 'classpass1' } }), { ok: true })
    const basic = (u, p) => ({ authorization: 'Basic ' + Buffer.from(u + ':' + p).toString('base64') })

    const ip = '172.16.0.1'
    for (let i = 0; i < 8; i++) await runMw(guard.httpMiddleware, { path: '/secret', headers: basic('class', 'typo'), ip })
    assert.equal((await runMw(guard.httpMiddleware, { path: '/secret', headers: basic('class', 'classpass1'), ip })).status, 429)
    // the real editor login middleware still lets this IP try
    const editor = await runMw(loginGuard.middleware, { method: 'POST', path: '/auth/token', ip })
    assert.equal(editor.next, true)
    assert.equal(loginGuard.limiter.check(ip).blocked, false)

    // editor-username failures through a protected URL do reach the editor limiter
    const ip2 = '172.16.0.2'
    for (let i = 0; i < 5; i++) await runMw(guard.httpMiddleware, { path: '/secret', headers: basic('editor', 'guess'), ip: ip2 })
    assert.equal(loginGuard.limiter.check(ip2).blocked, true)
})

test('apply keeps every httpStatic entry and adds the guard to each', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const settings = baseSettings({ httpStatic: [{ path: '/a', root: '/img/' }, '/b'] })
    const guard = await settled(index.apply(settings, { userDir: tempDir(t) }))
    assert.deepEqual(settings.httpStatic, [
        { path: '/a', root: '/img/', middleware: guard.staticMiddleware },
        { path: '/b', root: '', middleware: guard.staticMiddleware }
    ])
})

test('apply leaves httpStatic alone when it is not set', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const settings = baseSettings()
    await settled(index.apply(settings, { userDir: tempDir(t) }))
    assert.equal(settings.httpStatic, undefined)
})

test('a second apply throws', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const userDir = tempDir(t)
    await settled(index.apply(baseSettings(), { userDir }))
    assert.throws(() => index.apply(baseSettings(), { userDir }), /already/)
})

test('apply refuses to override a setting the user already set', t => {
    const userDir = tempDir(t)
    t.after(() => index._resetForTests())
    const cases = [
        { httpNodeAuth: { user: 'u', pass: 'p' } },
        { webSocketNodeVerifyClient: () => true },
        { dashboard: { ioMiddleware: () => {} } },
        { httpStatic: [{ path: '/a', middleware: () => {} }] }
    ]
    for (const extra of cases) {
        index._resetForTests()
        const settings = baseSettings(extra)
        assert.throws(() => index.apply(settings, { userDir }), /already/, JSON.stringify(Object.keys(extra)))
        assert.throws(() => index.getGuard(), /not set up/)
    }
})

test('getGuard throws a clear error before apply', () => {
    index._resetForTests()
    assert.throws(() => index.getGuard(), /settings\.js must call/)
})

test('editorAccount reads the environment on every call', t => {
    const saved = { u: process.env.NODE_RED_USERNAME, p: process.env.NODE_RED_PASSWORD }
    t.after(() => {
        for (const [k, v] of [['NODE_RED_USERNAME', saved.u], ['NODE_RED_PASSWORD', saved.p]]) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
    })
    process.env.NODE_RED_USERNAME = 'admin'
    process.env.NODE_RED_PASSWORD = ''
    assert.equal(index.editorAccount(), null)
    process.env.NODE_RED_PASSWORD = 'pw'
    assert.deepEqual(index.editorAccount(), { username: 'admin', password: 'pw' })
    delete process.env.NODE_RED_USERNAME
    assert.equal(index.editorAccount(), null)
})

test('collectDashboardBases reads ui-base nodes', () => {
    assert.deepEqual(index.collectDashboardBases([
        { id: 'a', type: 'tab' },
        { id: 'b', type: 'ui-base' },
        { id: 'c', type: 'ui-base', path: '/school/' },
        { id: 'd', type: 'ui-base', path: 'kiosk' },
        { id: 'e', type: 'ui-base', path: '  ' },
        { id: 'f', type: 'ui-base', path: '/School' },
        { id: 'g', type: 'ui-page', path: '/page1' },
        null
    ]), ['/dashboard', '/school', '/kiosk'])
    assert.deepEqual(index.collectDashboardBases(undefined), [])
    assert.deepEqual(index.collectDashboardBases([]), [])
})

// ------------------------------------------------------------ admin handlers

function fakeRes () {
    return {
        statusCode: 200,
        body: undefined,
        status (code) { this.statusCode = code; return this },
        json (body) { this.body = body; return this }
    }
}

function fakeGuard (over = {}) {
    return Object.assign({
        ready: true,
        getPublicConfig: () => ({ enabled: false, paths: [] }),
        update: async () => ({ ok: true })
    }, over)
}

test('GET answers 503 while loading, then the public config', () => {
    const g = fakeGuard({ ready: false })
    const h = index.createAdminHandlers(g, quietLog)
    let res = fakeRes()
    h.get({}, res)
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.body, { error: 'Protection settings are still loading, try again in a moment' })
    g.ready = true
    res = fakeRes()
    h.get({}, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { enabled: false, paths: [] })
})

test('PUT needs a JSON object', async () => {
    let called = false
    const h = index.createAdminHandlers(fakeGuard({ update: async () => { called = true; return { ok: true } } }), quietLog)
    for (const body of [undefined, null, 'text', 5, [1]]) {
        const res = fakeRes()
        await h.put({ body }, res)
        assert.equal(res.statusCode, 400, JSON.stringify(body))
        assert.ok(Array.isArray(res.body.errors))
    }
    assert.equal(called, false)
})

test('PUT maps validation errors to 400 and success to 200', async () => {
    const errors = [{ field: 'paths', message: 'Must be a list of URLs' }]
    let h = index.createAdminHandlers(fakeGuard({ update: async () => ({ ok: false, errors }) }), quietLog)
    let res = fakeRes()
    await h.put({ body: {} }, res)
    assert.equal(res.statusCode, 400)
    assert.deepEqual(res.body, { errors })

    h = index.createAdminHandlers(fakeGuard({ getPublicConfig: () => ({ enabled: true }) }), quietLog)
    res = fakeRes()
    await h.put({ body: { enabled: true } }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body, { enabled: true })
})

test('PUT maps a thrown update to 503 while loading, else 500', async () => {
    const throwing = async () => { throw new Error('boom') }
    let h = index.createAdminHandlers(fakeGuard({ ready: false, update: throwing }), quietLog)
    let res = fakeRes()
    await h.put({ body: {} }, res)
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.body, { error: 'Protection settings are still loading, try again in a moment' })

    const logged = []
    h = index.createAdminHandlers(fakeGuard({ update: throwing }), { error: m => logged.push(m) })
    res = fakeRes()
    await h.put({ body: {} }, res)
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.body, { error: 'Could not save protection settings' })
    assert.match(logged[0], /boom/)
})

// ------------------------------------------------------------ the plugin module

function fakeRED (runningNodes = []) {
    const routes = []
    const registered = []
    const defs = {}
    return {
        routes,
        registered,
        events: new EventEmitter(),
        log: { info () {}, warn () {}, error () {} },
        defs,
        plugins: { registerPlugin (id, def) { registered.push(id); defs[id] = def } },
        auth: { needsPermission: perm => Object.assign(() => {}, { perm }) },
        httpAdmin: {
            get: (p, ...h) => routes.push(['GET', p, ...h]),
            put: (p, ...h) => routes.push(['PUT', p, ...h])
        },
        nodes: { eachNode: cb => runningNodes.forEach(cb) }
    }
}

test('the plugin registers its routes and feeds dashboard bases from flows', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const guard = await settled(index.apply(baseSettings(), { userDir: tempDir(t) }))
    const seen = []
    const real = guard.setDashboardBases
    guard.setDashboardBases = bases => { seen.push(bases); real(bases) }

    const RED = fakeRED([{ id: 'x', type: 'ui-base', path: '/running' }])
    require('../plugins/protected-urls/protected-urls.js')(RED)

    assert.deepEqual(RED.registered, ['protected-urls', 'protected-urls-dashboard'])
    const dash = RED.defs['protected-urls-dashboard']
    assert.equal(dash.type, 'node-red-dashboard-2')
    assert.equal(typeof dash.hooks.onSetup, 'function')
    assert.equal(typeof dash.hooks.onAddConnectionCredentials, 'function')
    assert.deepEqual(RED.routes.map(r => [r[0], r[1], r[2].perm]), [
        ['GET', '/protected-urls/config', 'settings.write'],
        ['PUT', '/protected-urls/config', 'settings.write']
    ])
    assert.deepEqual(seen, [['/running']], 'reads flows that are already running')

    RED.events.emit('flows:started', { config: { flows: [{ id: 'b', type: 'ui-base', path: '/dash' }] } })
    assert.deepEqual(seen[1], ['/dash'])
    assert.deepEqual(guard.getPublicConfig().dashboardBases, ['/dash'])

    RED.events.emit('flows:started', { config: { flows: [] } })
    assert.deepEqual(guard.getPublicConfig().dashboardBases, [])
})

test('the plugin logs once and registers nothing when the guard is not set up', () => {
    index._resetForTests()
    const RED = fakeRED([])
    const errors = []
    RED.log.error = m => errors.push(m)
    assert.doesNotThrow(() => require('../plugins/protected-urls/protected-urls.js')(RED))
    assert.equal(errors.length, 1)
    assert.match(errors[0], /not set up/)
    assert.deepEqual(RED.registered, [])
    assert.deepEqual(RED.routes, [])
})

test('the plugin skips the startup read when no flows are running', async t => {
    index._resetForTests()
    t.after(() => index._resetForTests())
    const guard = await settled(index.apply(baseSettings(), { userDir: tempDir(t) }))
    let calls = 0
    guard.setDashboardBases = () => { calls++ }
    const RED = fakeRED([])
    RED.nodes.eachNode = () => { throw new Error('no flows') }
    require('../plugins/protected-urls/protected-urls.js')(RED)
    assert.equal(calls, 0)
})
