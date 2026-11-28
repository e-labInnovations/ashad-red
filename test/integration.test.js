// Boots Node-RED in-process, wired like red.js does it, with the protected-URL guard
// applied to the settings and the editor plugin loaded from a symlinked package.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const bcrypt = require('bcryptjs')

const REPO = path.join(__dirname, '..')
const PLUGIN_DIR = path.join(REPO, 'plugins', 'protected-urls')
const nodeRedDir = path.dirname(require.resolve('node-red/package.json'))
const express = require(require.resolve('express', { paths: [nodeRedDir] }))
// The ws client from the same package Node-RED's websocket nodes use
const nodesDir = path.dirname(require.resolve('@node-red/nodes/package.json', { paths: [nodeRedDir] }))
const WebSocketClient = require(require.resolve('ws', { paths: [nodesDir] }))

const ADMIN = { username: 'admin', password: 'admin-pass-1' }
const VIEWER = { username: 'class', password: 'classpass1' }
const ADMIN_TOKEN = crypto.randomBytes(24).toString('hex')

const FLOWS = [
    { id: 't1', type: 'tab', label: 'Test' },
    { id: 'in1', type: 'http in', z: 't1', url: '/secret', method: 'get', upload: false, wires: [['out1']] },
    { id: 'in2', type: 'http in', z: 't1', url: '/open', method: 'get', upload: false, wires: [['out1']] },
    { id: 'out1', type: 'http response', z: 't1', statusCode: '', headers: {}, wires: [] },
    { id: 'ws1', type: 'websocket in', z: 't1', server: 'wsl1', client: '', wires: [[]] },
    { id: 'wsl1', type: 'websocket-listener', path: '/ws/live', wholemsg: 'false' }
]

let RED, server, base, userDir, index, settings
const savedEnv = {}

function setEnv (name, value) {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name]
    process.env[name] = value
}

test.before(async () => {
    setEnv('NODE_RED_USERNAME', 'editor')
    setEnv('NODE_RED_PASSWORD', 'editor-pass-1')

    userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-urls-it-'))
    fs.writeFileSync(path.join(userDir, 'flows.json'), JSON.stringify(FLOWS))
    fs.mkdirSync(path.join(userDir, 'node_modules'))
    fs.symlinkSync(PLUGIN_DIR, path.join(userDir, 'node_modules', 'node-red-protected-urls'), 'dir')
    const publicDir = path.join(userDir, 'public')
    fs.mkdirSync(path.join(publicDir, 'files'), { recursive: true })
    fs.writeFileSync(path.join(publicDir, 'files', 'a.txt'), 'static file')
    fs.writeFileSync(path.join(publicDir, 'hello.txt'), 'hello')

    settings = {
        userDir,
        flowFile: path.join(userDir, 'flows.json'),
        credentialSecret: false,
        httpAdminRoot: '/red',
        httpNodeRoot: '/',
        httpStatic: publicDir,
        uiPort: 0,
        appName: 'integration-test',
        logging: { console: { level: process.env.IT_LOG || 'off' } },
        editorTheme: { tours: false },
        externalModules: { autoInstall: false },
        // Node-RED holds a timer this long for every upgrade; keep it short so the test exits quickly
        inboundWebSocketTimeout: 200,
        adminAuth: {
            type: 'credentials',
            users: [{ username: ADMIN.username, password: bcrypt.hashSync(ADMIN.password, 4), permissions: '*' }],
            // A static API token: a token from POST /red/auth/token would start a session
            // expiry timer in Node-RED that keeps the test process alive for a week.
            tokens: [{ token: ADMIN_TOKEN, user: ADMIN.username, scope: ['*'] }]
        }
    }

    index = require('../plugins/protected-urls/src')
    index.apply(settings, { db: null, userDir })

    RED = require('node-red')
    const app = express()
    server = http.createServer(app)
    RED.init(server, settings)
    // Mounted in the same order as node_modules/node-red/red.js
    app.use(settings.httpAdminRoot, RED.httpAdmin)
    app.use(settings.httpNodeRoot, settings.httpNodeAuth)
    app.use(settings.httpNodeRoot, RED.httpNode)
    const statics = Array.isArray(settings.httpStatic) ? settings.httpStatic : [settings.httpStatic]
    for (const sp of statics) {
        const root = sp.root || '/'
        if (sp.middleware) app.use(root, sp.middleware)
        app.use(root, express.static(sp.path))
    }
    // RED.start() can resolve before the flows have started
    const flowsStarted = new Promise(resolve => RED.events.once('flows:started', resolve))
    await RED.start()
    await flowsStarted
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${server.address().port}`
    // wait for the guard to load its (empty) config
    for (let i = 0; i < 100 && !index.getGuard().ready; i++) await new Promise(resolve => setTimeout(resolve, 20))
})

test.after(async () => {
    try {
        if (RED) await RED.stop()
    } finally {
        if (server) {
            server.closeAllConnections()
            await new Promise(resolve => server.close(() => resolve()))
        }
        if (userDir) fs.rmSync(userDir, { recursive: true, force: true })
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
    }
})

function get (p, headers = {}) {
    return fetch(base + p, { headers, redirect: 'manual' })
}

function putConfig (body, token) {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    return fetch(base + '/red/protected-urls/config', { method: 'PUT', headers, body: JSON.stringify(body) })
}

// Resolves to { upgraded: true } or { upgraded: false, status }.
function wsUpgrade (p, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(base + p, {
            headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
                ...headers
            }
        })
        req.on('upgrade', (res, socket) => {
            socket.destroy()
            resolve({ upgraded: true })
        })
        req.on('response', res => {
            res.resume()
            resolve({ upgraded: false, status: res.statusCode })
        })
        req.on('error', reject)
        req.end()
    })
}

// Opens a real ws client. Resolves to { open: true } (then closes it) or { open: false, status }.
function wsConnect (p, headers = {}) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocketClient(base.replace(/^http/, 'ws') + p, { headers })
        ws.on('open', () => {
            ws.once('close', () => resolve({ open: true }))
            ws.close()
        })
        ws.on('unexpected-response', (req, res) => {
            res.resume()
            req.destroy()
            resolve({ open: false, status: res.statusCode })
        })
        ws.on('error', err => {
            if (ws.readyState !== WebSocketClient.CLOSED) ws.terminate()
            reject(err)
        })
    })
}

test('the plugin and settings.js share one guard instance', () => {
    const viaRepo = require.resolve('../plugins/protected-urls/src')
    const viaPlugin = require.resolve(path.join(userDir, 'node_modules', 'node-red-protected-urls', 'src'))
    assert.equal(fs.realpathSync(viaRepo), fs.realpathSync(viaPlugin))
    assert.strictEqual(require(viaPlugin).getGuard(), index.getGuard())
})

test('protected URLs end to end', async t => {
    await t.test('everything is public before any config', async () => {
        assert.equal((await get('/secret')).status, 200)
        assert.equal((await get('/open')).status, 200)
        assert.equal((await get('/files/a.txt')).status, 200)
        assert.deepEqual(await wsUpgrade('/ws/live'), { upgraded: true })
    })

    await t.test('the admin API needs an admin token', async () => {
        const res = await putConfig({ enabled: true, paths: ['/secret'], viewer: VIEWER })
        assert.equal(res.status, 401)
        assert.equal((await fetch(base + '/red/protected-urls/config')).status, 401)
        const wrong = await putConfig({ enabled: false, paths: [], viewer: null }, 'not-a-token')
        assert.equal(wrong.status, 401)
    })

    const token = ADMIN_TOKEN

    await t.test('GET returns the public config', async () => {
        const res = await fetch(base + '/red/protected-urls/config', { headers: { Authorization: 'Bearer ' + token } })
        assert.equal(res.status, 200)
        const body = await res.json()
        assert.equal(body.enabled, false)
        assert.ok(Array.isArray(body.dashboardBases))
        assert.equal(body.editorLoginConfigured, true)
    })

    await t.test('invalid input gets 400 with errors', async () => {
        const res = await putConfig({ enabled: true, paths: ['nope'], viewer: VIEWER }, token)
        assert.equal(res.status, 400)
        const body = await res.json()
        assert.ok(Array.isArray(body.errors) && body.errors.length > 0)

        const arr = await fetch(base + '/red/protected-urls/config', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: '[1,2]'
        })
        assert.equal(arr.status, 400)
    })

    await t.test('saving applies at once, without a restart', async () => {
        const res = await putConfig({ enabled: true, paths: ['/secret', '/ws/live', '/files'], viewer: VIEWER }, token)
        assert.equal(res.status, 200)
        const text = await res.text()
        assert.ok(!text.includes('passwordHash'), 'no passwordHash in the reply')
        const body = JSON.parse(text)
        assert.equal('secret' in body, false)
        assert.equal(body.enabled, true)
        assert.deepEqual(body.viewer, { username: 'class', hasPassword: true })
        assert.ok(Array.isArray(body.dashboardBases))
        assert.ok(fs.existsSync(path.join(userDir, '.config.protection.json')))
    })

    await t.test('protected and public routes', async () => {
        const page = await get('/secret', { Accept: 'text/html' })
        assert.equal(page.status, 302)
        assert.match(page.headers.get('location'), /^\/_auth\/login\?next=%2Fsecret$/)

        // fetch sends Sec-Fetch-Mode like a browser, so it gets a plain 401;
        // a curl-style client (no Sec-Fetch-* headers) also gets the Basic challenge.
        const api = await get('/secret')
        assert.equal(api.status, 401)
        assert.equal(api.headers.get('www-authenticate'), null)
        const raw = await new Promise((resolve, reject) => {
            http.get(base + '/secret', res => { res.resume(); resolve(res) }).on('error', reject)
        })
        assert.equal(raw.statusCode, 401)
        assert.match(raw.headers['www-authenticate'], /^Basic/)

        assert.equal((await get('/open')).status, 200)
        assert.equal((await get('/hello.txt')).status, 200)
        assert.equal((await get('/files/a.txt')).status, 401)
        assert.equal((await get('/red/')).status, 200)
        const health = await get('/_auth/health')
        assert.equal(health.status, 200)
        assert.equal(await health.text(), 'ok')
    })

    await t.test('Basic auth with the viewer and editor accounts', async () => {
        const viewer = 'Basic ' + Buffer.from('class:classpass1').toString('base64')
        assert.equal((await get('/secret', { Authorization: viewer })).status, 200)
        assert.equal((await get('/files/a.txt', { Authorization: viewer })).status, 200)
        const editor = 'Basic ' + Buffer.from('editor:editor-pass-1').toString('base64')
        assert.equal((await get('/secret', { Authorization: editor })).status, 200)
    })

    let cookie
    await t.test('the login form sets a cookie that opens the page', async () => {
        const res = await fetch(base + '/_auth/login', {
            method: 'POST',
            redirect: 'manual',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ username: VIEWER.username, password: VIEWER.password, next: '/secret' })
        })
        assert.equal(res.status, 302)
        assert.equal(res.headers.get('location'), '/secret')
        const setCookie = res.headers.get('set-cookie')
        assert.match(setCookie, /^nr_auth=/)
        cookie = setCookie.split(';')[0]
        assert.equal((await get('/secret', { Cookie: cookie, Accept: 'text/html' })).status, 200)
    })

    await t.test('websocket in on a protected path refuses the upgrade without auth', async () => {
        const refused = await wsUpgrade('/ws/live')
        assert.equal(refused.upgraded, false)
        assert.equal(refused.status, 401)
        assert.deepEqual(await wsUpgrade('/ws/live', { Cookie: cookie }), { upgraded: true })
    })

    await t.test('a real ws client: refused without auth, opens with the cookie or a Basic header', async () => {
        // the refusal can only come from the async two-argument verifyClient: a one-argument
        // verifyClient returning a promise would be truthy and let the client in
        assert.deepEqual(await wsConnect('/ws/live'), { open: false, status: 401 })
        assert.deepEqual(await wsConnect('/ws/live', { Cookie: cookie }), { open: true })
        const viewer = 'Basic ' + Buffer.from(VIEWER.username + ':' + VIEWER.password).toString('base64')
        assert.deepEqual(await wsConnect('/ws/live', { Authorization: viewer }), { open: true })
    })

    await t.test('turning protection off opens everything again', async () => {
        const res = await putConfig({ enabled: false, paths: ['/secret'], viewer: { username: 'class' } }, token)
        assert.equal(res.status, 200)
        assert.equal((await get('/secret')).status, 200)
        assert.deepEqual(await wsUpgrade('/ws/live'), { upgraded: true })
    })
})
