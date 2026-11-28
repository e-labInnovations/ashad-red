// Boots Node-RED in-process with the context-storage stores and editor plugin, first on
// a real Turso file database (restarting it with RED.stop() and a fresh boot on the same
// file), then without a database (file storage), to check values and the editor's
// default-store choice persist end to end.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const bcrypt = require('bcryptjs')

const REPO = path.join(__dirname, '..')
const PLUGIN_DIR = path.join(REPO, 'plugins', 'context-storage')
const nodeRedDir = path.dirname(require.resolve('node-red/package.json'))
const express = require(require.resolve('express', { paths: [nodeRedDir] }))

const ADMIN_TOKEN = crypto.randomBytes(24).toString('hex')
const APP_NAME = 'context-it'
const NO_DB_MESSAGE = 'Set TURSO_DATABASE_URL or DATABASE_URL to use the database store'

// Modules that read the env or hold per-boot state; cleared between boots.
const FRESH_MODULES = [
    path.join(REPO, 'db.js'),
    path.join(REPO, 'tursoutil.js'),
    path.join(REPO, 'dbstorage.js'),
    path.join(PLUGIN_DIR, 'context-storage.js'),
    ...fs.readdirSync(path.join(PLUGIN_DIR, 'src')).map(f => path.join(PLUGIN_DIR, 'src', f))
]

const FUNC = "flow.set('count', (flow.get('count', 'db') || 0) + 1, 'db');\n" +
    "global.set('g', 'x', 'db');\n" +
    "flow.set('p', (flow.get('p') || 0) + 1);\n" +
    'return msg;'

const FLOWS = [
    { id: 't1', type: 'tab', label: 'Counter' },
    { id: 'inj1', type: 'inject', z: 't1', props: [{ p: 'payload' }], repeat: '', once: false, topic: '', payload: '', payloadType: 'date', wires: [['fn1']] },
    { id: 'fn1', type: 'function', z: 't1', func: FUNC, outputs: 1, noerr: 0, wires: [[]] },
    { id: 't2', type: 'tab', label: 'Other' }
]

let tmpDir
let RED = null
let server = null
let base = null
const savedEnv = {}
const realLog = console.log

function setEnv (name, value) {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name]
    process.env[name] = value
}

function clearModules () {
    for (const file of FRESH_MODULES) delete require.cache[file]
}

// Same wiring as settings.js: db.js picks the backend from env when it is required.
async function boot ({ withDb, userDir }) {
    setEnv('TURSO_DATABASE_URL', withDb ? 'file:' + path.join(tmpDir, 'ctx.db') : '')
    setEnv('TURSO_AUTH_TOKEN', '')
    setEnv('DATABASE_URL', '')
    setEnv('CONTEXT_STORAGE', '')
    setEnv('CONTEXT_FLUSH_SECONDS', '')
    clearModules()
    const db = require('../db')
    assert.equal(!!db, withDb)

    const settings = {
        userDir,
        credentialSecret: false,
        httpAdminRoot: '/red',
        httpNodeRoot: '/',
        uiPort: 0,
        appName: APP_NAME,
        logging: { console: { level: process.env.IT_LOG || 'off' } },
        editorTheme: { tours: false },
        externalModules: { autoInstall: false },
        adminAuth: {
            type: 'credentials',
            users: [{ username: 'admin', password: bcrypt.hashSync('admin-pass-1', 4), permissions: '*' }],
            // A static API token: no session expiry timer keeping the process alive
            tokens: [{ token: ADMIN_TOKEN, user: 'admin', scope: ['*'] }]
        }
    }
    settings.contextStorage = require('../plugins/context-storage/src').contextStorage(settings, { db, userDir })
    if (db) settings.storageModule = require('../dbstorage')
    else settings.flowFile = path.join(userDir, 'flows.json')

    RED = require('node-red')
    const app = express()
    server = http.createServer(app)
    RED.init(server, settings)
    app.use(settings.httpAdminRoot, RED.httpAdmin)
    app.use(settings.httpNodeRoot, RED.httpNode)
    const flowsStarted = new Promise(resolve => RED.events.once('flows:started', resolve))
    await RED.start()
    await flowsStarted
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${server.address().port}`
}

async function stop () {
    try {
        if (RED) await RED.stop()
    } finally {
        RED = null
        if (server) {
            server.closeAllConnections()
            await new Promise(resolve => server.close(() => resolve()))
            server = null
        }
        // Close the libSQL client of this boot (the next boot gets a fresh tursoutil)
        const turso = require.cache[path.join(REPO, 'tursoutil.js')]
        if (turso && process.env.TURSO_DATABASE_URL) turso.exports.init().close()
    }
}

function api (method, p, { body, token = ADMIN_TOKEN, headers = {} } = {}) {
    const h = { ...headers }
    if (token) h.Authorization = 'Bearer ' + token
    if (body !== undefined) h['Content-Type'] = 'application/json'
    return fetch(base + '/red' + p, {
        method,
        headers: h,
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    })
}

const getConfig = () => api('GET', '/context-storage/config')
const putConfig = (body, opts) => api('PUT', '/context-storage/config', { body, ...opts })

async function deploy (flows) {
    const res = await api('POST', '/flows', { body: flows, headers: { 'Node-RED-Deployment-Type': 'full' } })
    assert.equal(res.status, 204, await res.text())
}

// The value the editor's Context sidebar shows, decoded.
async function contextValue (scope, id, key, store) {
    const p = scope === 'global' ? `/context/global/${key}` : `/context/${scope}/${id}/${key}`
    const res = await api('GET', p + '?store=' + store)
    assert.equal(res.status, 200)
    const body = await res.json()
    if (body.format === 'undefined' || body.msg === undefined) return undefined
    if (/^string/.test(body.format)) return body.msg
    return JSON.parse(body.msg)
}

async function waitFor (fn, what) {
    for (let i = 0; i < 100; i++) {
        if (await fn()) return
        await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('timed out waiting for ' + what)
}

async function inject (id) {
    const res = await api('POST', '/inject/' + id)
    assert.equal(res.status, 200)
}

// The rows in the eContext table, read with a fresh tursoutil after Node-RED stopped.
async function dbRows () {
    delete require.cache[path.join(REPO, 'tursoutil.js')]
    const turso = require('../tursoutil')
    turso.init()
    try {
        return await turso.loadContext(APP_NAME)
    } finally {
        turso.init().close()
        delete require.cache[path.join(REPO, 'tursoutil.js')]
    }
}

test.before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-it-'))
    // dbstorage logs every storage call with console.log
    if (!process.env.IT_LOG) console.log = () => {}
})

test.after(async () => {
    try {
        await stop()
    } finally {
        console.log = realLog
        clearModules()
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k]
            else process.env[k] = v
        }
    }
})

function makeUserDir (name) {
    const userDir = path.join(tmpDir, name)
    fs.mkdirSync(path.join(userDir, 'node_modules'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(userDir, 'node_modules', 'node-red-context-storage'), 'dir')
    return userDir
}

test('context storage with a database, across restarts', async t => {
    const userDir = makeUserDir('with-db')
    await boot({ withDb: true, userDir })
    await deploy(FLOWS)

    await t.test('GET starts on the built-in memory default', async () => {
        const res = await getConfig()
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), {
            active: 'memory',
            activeSource: 'built-in',
            saved: null,
            env: null,
            dbAvailable: true,
            restartNeeded: false,
            choiceError: false
        })
    })

    await t.test('the admin API needs a token', async () => {
        assert.equal((await api('GET', '/context-storage/config', { token: null })).status, 401)
        assert.equal((await putConfig({ saved: 'db' }, { token: null })).status, 401)
        assert.equal((await putConfig({ saved: 'db' }, { token: 'not-a-token' })).status, 401)
    })

    await t.test('PUT refuses anything but { saved: memory|db|null }', async () => {
        for (const body of [{ saved: 'nope' }, { saved: 'DB' }, { saved: 1 }, {}, { saved: 'db', extra: 1 }, ['db']]) {
            const res = await putConfig(body)
            assert.equal(res.status, 400, JSON.stringify(body))
            const reply = await res.json()
            assert.equal(typeof reply.error, 'string')
            assert.ok(reply.error.length > 0)
        }
        // Node-RED's own JSON parser refuses these before the route runs (its own 400 page)
        for (const raw of ['{nope', 'null', '"db"']) {
            assert.equal((await putConfig(raw)).status, 400, raw)
        }
        const after = await (await getConfig()).json()
        assert.equal(after.saved, null)
    })

    await t.test('a flow writes to the db store', async () => {
        await inject('inj1')
        await waitFor(async () => (await contextValue('flow', 't1', 'count', 'db')) === 1, 'count = 1')
        assert.equal(await contextValue('global', null, 'g', 'db'), 'x')
        assert.equal(await contextValue('flow', 't1', 'p', 'memory'), 1)
    })

    await t.test('PUT { saved: db } is kept for the next start', async () => {
        const res = await putConfig({ saved: 'db' })
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), {
            active: 'memory',
            activeSource: 'built-in',
            saved: 'db',
            env: null,
            dbAvailable: true,
            restartNeeded: true,
            choiceError: false
        })
        const again = await (await getConfig()).json()
        assert.equal(again.saved, 'db')
        assert.equal(again.restartNeeded, true)
    })

    await stop()

    await t.test('closing saved the values to the database', async () => {
        const rows = await dbRows()
        assert.deepEqual(rows.filter(r => r.scope === 't1').map(r => [r.key, r.value]), [['count', 1]])
        assert.deepEqual(rows.filter(r => r.scope === 'global').map(r => [r.key, r.value]), [['g', 'x']])
    })

    await boot({ withDb: true, userDir })

    await t.test('after a restart the values and the choice are back', async () => {
        assert.equal(await contextValue('flow', 't1', 'count', 'db'), 1)
        assert.equal(await contextValue('global', null, 'g', 'db'), 'x')
        assert.equal(await contextValue('flow', 't1', 'p', 'db'), undefined)
        const body = await (await getConfig()).json()
        assert.equal(body.active, 'db')
        assert.equal(body.activeSource, 'editor')
        assert.equal(body.saved, 'db')
        assert.equal(body.restartNeeded, false)
    })

    await t.test('plain flow.set now lands in the db store', async () => {
        await inject('inj1')
        await waitFor(async () => (await contextValue('flow', 't1', 'count', 'db')) === 2, 'count = 2')
        assert.equal(await contextValue('flow', 't1', 'p', 'db'), 1)
        assert.equal(await contextValue('flow', 't1', 'p', 'memory'), undefined)
    })

    await t.test('PUT { saved: null } goes back to env / built-in after a restart', async () => {
        const body = await (await putConfig({ saved: null })).json()
        assert.equal(body.saved, null)
        assert.equal(body.active, 'db')
        assert.equal(body.restartNeeded, true)
        const back = await (await putConfig({ saved: 'db' })).json()
        assert.equal(back.restartNeeded, false)
    })

    await t.test('deleting the flow tab removes its db values', async () => {
        await deploy(FLOWS.filter(n => n.id === 't2'))
    })

    await stop()

    await t.test('the deleted flow\'s values do not come back', async () => {
        const rows = await dbRows()
        assert.deepEqual(rows.filter(r => r.scope === 't1' || r.scope.endsWith(':t1')), [])
        assert.deepEqual(rows.filter(r => r.scope === 'global').map(r => [r.key, r.value]), [['g', 'x']])
    })

    await boot({ withDb: true, userDir })

    await t.test('after restarting, global is kept and the default is still db', async () => {
        assert.equal(await contextValue('global', null, 'g', 'db'), 'x')
        const body = await (await getConfig()).json()
        assert.equal(body.active, 'db')
        assert.equal(body.activeSource, 'editor')
    })

    await stop()
})

test('context storage without a database', async t => {
    const userDir = makeUserDir('no-db')
    fs.writeFileSync(path.join(userDir, 'flows.json'), '[]')
    await boot({ withDb: false, userDir })

    await t.test('dbAvailable is false', async () => {
        const body = await (await getConfig()).json()
        assert.equal(body.dbAvailable, false)
        assert.equal(body.active, 'memory')
        assert.equal(body.saved, null)
    })

    await t.test('choosing db is refused with a clear message', async () => {
        const res = await putConfig({ saved: 'db' })
        assert.equal(res.status, 400)
        assert.deepEqual(await res.json(), { error: NO_DB_MESSAGE })
        assert.equal(fs.existsSync(path.join(userDir, '.config.context.json')), false)
    })

    await t.test('choosing memory is saved to the config file', async () => {
        const res = await putConfig({ saved: 'memory' })
        assert.equal(res.status, 200)
        const body = await res.json()
        assert.equal(body.saved, 'memory')
        assert.equal(body.restartNeeded, false)
        const file = JSON.parse(fs.readFileSync(path.join(userDir, '.config.context.json'), 'utf8'))
        assert.deepEqual(file, { contextStore: 'memory' })
    })

    await t.test('a setting that cannot be saved or read is a 500 with a short message', async () => {
        const file = path.join(userDir, '.config.context.json')
        fs.rmSync(file)
        fs.mkdirSync(file)
        const res = await putConfig({ saved: null })
        assert.equal(res.status, 500)
        assert.deepEqual(await res.json(), { error: 'Could not save the context storage setting' })
        const get = await getConfig()
        assert.equal(get.status, 500)
        assert.deepEqual(await get.json(), { error: 'Could not read the context storage setting' })
        assert.deepEqual(fs.readdirSync(userDir).filter(f => f.endsWith('.tmp')), [])
    })

    await stop()
})
