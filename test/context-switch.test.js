const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const registry = require('../plugins/context-storage/src/registry')
const createMemoryStore = require('../plugins/context-storage/src/memory-store')
const createSwitchStore = require('../plugins/context-storage/src/switch-store')
const { createChoice } = require('../plugins/context-storage/src/choice')
const contextIndex = require('../plugins/context-storage/src')

function fakeLog () {
    const lines = { info: [], warn: [], error: [] }
    return {
        lines,
        info: msg => lines.info.push(String(msg)),
        warn: msg => lines.warn.push(String(msg)),
        error: msg => lines.error.push(String(msg))
    }
}

// A db store stand-in that records every call it gets.
function spyStore (name) {
    const calls = []
    const data = {}
    const store = {
        calls,
        open: () => { calls.push('open'); return Promise.resolve() },
        close: () => { calls.push('close'); return Promise.resolve() },
        clean: () => { calls.push('clean'); return Promise.resolve() },
        delete: () => { calls.push('delete'); return Promise.resolve() },
        get: (scope, key) => (data[scope] || {})[key],
        set: (scope, key, value) => { (data[scope] = data[scope] || {})[key] = value },
        keys: scope => Object.keys(data[scope] || {})
    }
    registry.register(name, store)
    return store
}

const choiceOf = value => ({ load: async () => value, save: async () => {} })

beforeEach(() => {
    registry._reset()
    contextIndex._resetForTests()
})

const precedence = [
    { saved: 'db', env: 'memory', active: 'db', source: 'editor', from: 'editor settings' },
    { saved: 'memory', env: 'db', active: 'memory', source: 'editor', from: 'editor settings' },
    { saved: null, env: 'db', active: 'db', source: 'env', from: 'CONTEXT_STORAGE' },
    { saved: null, env: ' DB ', active: 'db', source: 'env', from: 'CONTEXT_STORAGE' },
    { saved: null, env: 'bogus', active: 'memory', source: 'built-in', from: 'built-in default' },
    { saved: null, env: undefined, active: 'memory', source: 'built-in', from: 'built-in default' },
    { saved: 'bogus', env: undefined, active: 'memory', source: 'built-in', from: 'built-in default' }
]

for (const row of precedence) {
    test(`switch: saved ${row.saved} + env ${JSON.stringify(row.env)} -> ${row.active}/${row.source}`, async () => {
        const log = fakeLog()
        const store = createSwitchStore({ choice: choiceOf(row.saved), env: () => row.env, log })
        await store.open()
        assert.deepEqual(registry.getDefaultInfo(), { active: row.active, source: row.source, choiceError: null })
        assert.ok(log.lines.info.includes(`Default context store: ${row.active} (from ${row.from})`), log.lines.info.join('\n'))
        assert.equal(log.lines.error.length, 0)
    })
}

test('switch: env is read at open() time, not when the store is created', async () => {
    let env = 'memory'
    const store = createSwitchStore({ choice: choiceOf(null), env: () => env, log: fakeLog() })
    env = 'db'
    await store.open()
    assert.equal(registry.getDefaultInfo().active, 'db')
})

test('switch: a choice that cannot be read falls back to env / built-in and logs an error', async () => {
    const failing = { load: async () => { throw new Error('db down') }, save: async () => {} }

    let log = fakeLog()
    let store = createSwitchStore({ choice: failing, env: () => 'db', log })
    await store.open()
    let info = registry.getDefaultInfo()
    assert.equal(info.active, 'db')
    assert.equal(info.source, 'env')
    assert.match(info.choiceError, /db down/)
    assert.equal(log.lines.error.length, 1)
    assert.match(log.lines.error[0], /db down/)

    registry._reset()
    log = fakeLog()
    store = createSwitchStore({ choice: failing, env: () => undefined, log })
    await store.open()
    info = registry.getDefaultInfo()
    assert.equal(info.active, 'memory')
    assert.equal(info.source, 'built-in')
    assert.equal(log.lines.error.length, 1)
})

test('switch: get/set/keys go to the chosen store', async () => {
    const db = spyStore('db')
    createMemoryStore({})
    const store = createSwitchStore({ choice: choiceOf('db'), env: () => undefined, log: fakeLog() })
    await store.open()

    store.set('f', 'k', 1)
    assert.equal(registry.get('db').get('f', 'k'), 1)
    assert.equal(store.get('f', 'k'), 1)
    assert.deepEqual(store.keys('f'), ['k'])
    assert.equal(registry.get('memory').get('f', 'k'), undefined)
    assert.ok(db.calls.length === 0)
})

test('switch: delegates to the real memory store, with callbacks', async () => {
    createMemoryStore({})
    const store = createSwitchStore({ choice: choiceOf(null), env: () => undefined, log: fakeLog() })
    await store.open()
    await new Promise((resolve, reject) => store.set('g', 'a', 5, err => err ? reject(err) : resolve()))
    const value = await new Promise((resolve, reject) => store.get('g', 'a', (err, v) => err ? reject(err) : resolve(v)))
    assert.equal(value, 5)
    assert.equal(registry.get('memory').get('g', 'a'), 5)
})

test('switch: close/clean/delete are not forwarded to the real stores', async () => {
    const db = spyStore('db')
    const store = createSwitchStore({ choice: choiceOf('db'), env: () => undefined, log: fakeLog() })
    await store.open()
    await store.clean(['n1'])
    await store.delete('global')
    await store.close()
    assert.deepEqual(db.calls, [])
})

test('switch: open() twice reads the choice once', async () => {
    let loads = 0
    const choice = { load: async () => { loads++; return 'db' }, save: async () => {} }
    const log = fakeLog()
    const store = createSwitchStore({ choice, env: () => undefined, log })
    await Promise.all([store.open(), store.open()])
    assert.equal(loads, 1)
    assert.equal(log.lines.info.length, 1)
})

test('switch: a missing active store throws an error naming it', async () => {
    const store = createSwitchStore({ choice: choiceOf('db'), env: () => undefined, log: fakeLog() })
    await store.open()
    assert.throws(() => store.get('f', 'k'), /"db"/)
})

test('memory store: registers itself as memory', () => {
    const store = createMemoryStore({})
    assert.equal(registry.get('memory'), store)
    store.set('s', 'k', 2)
    assert.equal(store.get('s', 'k'), 2)
})

test('choice: without a db, round-trips through the file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-choice-'))
    try {
        const filePath = path.join(dir, '.config.context.json')
        const choice = createChoice({ db: null, appName: 'app', filePath })
        assert.equal(await choice.load(), null)
        await choice.save('db')
        assert.equal(await choice.load(), 'db')
        assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { contextStore: 'db' })
        await choice.save(null)
        assert.equal(await choice.load(), null)
        fs.writeFileSync(filePath, JSON.stringify({ contextStore: 'bogus' }))
        assert.equal(await choice.load(), null)
        assert.deepEqual(fs.readdirSync(dir), ['.config.context.json'])
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('choice: invalid JSON in the file is an error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-choice-'))
    try {
        const filePath = path.join(dir, '.config.context.json')
        fs.writeFileSync(filePath, '{nope')
        const choice = createChoice({ db: null, appName: 'app', filePath })
        await assert.rejects(choice.load(), /Invalid JSON/)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('choice: with a db, uses loadConfig / saveConfig(appName, { contextStore })', async () => {
    const saved = []
    let row = null
    const db = {
        loadConfig: async appName => { assert.equal(appName, 'app'); return row },
        saveConfig: async (appName, params) => { saved.push([appName, params]) }
    }
    const choice = createChoice({ db, appName: 'app', filePath: '/nonexistent/x.json' })
    assert.equal(await choice.load(), null)
    row = { flows: [] }
    assert.equal(await choice.load(), null)
    row = { contextStore: 'memory' }
    assert.equal(await choice.load(), 'memory')
    row = { contextStore: 'bogus' }
    assert.equal(await choice.load(), null)
    await choice.save('db')
    await choice.save(null)
    assert.deepEqual(saved, [['app', { contextStore: 'db' }], ['app', { contextStore: null }]])
})

test('choice: save rejects invalid values', async () => {
    const choice = createChoice({ db: { saveConfig: async () => {} }, appName: 'app', filePath: 'x' })
    await assert.rejects(choice.save('bogus'), /memory.*db/)
})

test('contextStorage: returns default/memory/db, each with a module function', () => {
    const result = contextIndex.contextStorage({ appName: 'app' }, { db: null, userDir: os.tmpdir() })
    assert.deepEqual(Object.keys(result).sort(), ['db', 'default', 'memory'])
    for (const key of Object.keys(result)) assert.equal(typeof result[key].module, 'function')
    assert.equal(contextIndex.dbAvailable(), false)
    assert.equal(typeof contextIndex.getChoice().load, 'function')
})

test('contextStorage: modules ignore Node-RED config and register their stores', async () => {
    const saved = { contextStore: 'db' }
    const db = {
        loadConfig: async () => saved,
        saveConfig: async () => {},
        loadContext: async () => [],
        saveContext: async () => {}
    }
    const result = contextIndex.contextStorage({ appName: 'app' }, { db, userDir: os.tmpdir() })
    assert.equal(contextIndex.dbAvailable(), true)
    const memory = result.memory.module({ settings: {} })
    const dbStore = result.db.module({ settings: {} })
    const sw = result.default.module({ settings: {} })
    assert.equal(registry.get('memory'), memory)
    assert.equal(registry.get('db'), dbStore)
    await Promise.all([sw.open(), memory.open(), dbStore.open()])
    assert.equal(registry.getDefaultInfo().active, 'db')
    sw.set('global', 'n', 3)
    assert.equal(dbStore.get('global', 'n'), 3)
    await dbStore.close()
})

test('contextStorage: called twice throws', () => {
    contextIndex.contextStorage({ appName: 'app' }, { db: null, userDir: os.tmpdir() })
    assert.throws(() => contextIndex.contextStorage({ appName: 'app' }, { db: null, userDir: os.tmpdir() }), /already/)
})

test('flushMs: CONTEXT_FLUSH_SECONDS parsing', () => {
    const { flushMsFrom } = contextIndex
    const log = fakeLog()
    assert.equal(flushMsFrom(undefined, log), 5000)
    assert.equal(flushMsFrom('', log), 5000)
    assert.equal(log.lines.warn.length, 0)
    assert.equal(flushMsFrom('10', log), 10000)
    assert.equal(flushMsFrom('1', log), 1000)
    assert.equal(flushMsFrom('2.5', log), 2500)
    assert.equal(flushMsFrom('0', log), 5000)
    assert.equal(flushMsFrom('abc', log), 5000)
    assert.equal(flushMsFrom('-3', log), 5000)
    assert.equal(log.lines.warn.length, 3)
    assert.match(log.lines.warn[0], /CONTEXT_FLUSH_SECONDS/)
})

test('switch: a choice that never loads times out and falls back to env / built-in', async () => {
    const hanging = { load: () => new Promise(() => {}), save: async () => {} }
    const log = fakeLog()
    const store = createSwitchStore({ choice: hanging, env: () => 'db', log, choiceTimeoutMs: 30 })
    const started = Date.now()
    await store.open()
    assert.ok(Date.now() - started < 1000)
    const info = registry.getDefaultInfo()
    assert.equal(info.active, 'db')
    assert.equal(info.source, 'env')
    assert.match(info.choiceError, /10|0\.03|timed out|time/i)
    assert.equal(log.lines.error.length, 1)
    assert.match(log.lines.error[0], /saved default context store/)
})

test('switch: the choice timeout defaults to 10 s', async () => {
    const timers = []
    const fakeSetTimeout = (fn, ms) => { timers.push(ms); return { unref () {} } }
    const store = createSwitchStore({
        choice: choiceOf('memory'),
        env: () => undefined,
        log: fakeLog(),
        setTimeout: fakeSetTimeout,
        clearTimeout: () => {}
    })
    await store.open()
    assert.deepEqual(timers, [10000])
    assert.equal(registry.getDefaultInfo().choiceError, null)
})

test('contextStorage: each module names itself for Node-RED\'s startup log', () => {
    const result = contextIndex.contextStorage({ appName: 'app' }, { db: null, userDir: os.tmpdir() })
    for (const name of ['default', 'memory', 'db']) {
        assert.ok(Object.prototype.hasOwnProperty.call(result[name].module, 'toString'))
        assert.equal(result[name].module.toString(), 'context-storage:' + name)
    }
})

test('switch: db chosen without a database logs that values are lost on restart', async () => {
    const log = fakeLog()
    const store = createSwitchStore({ choice: choiceOf('db'), env: () => undefined, hasDb: () => false, log })
    await store.open()
    assert.equal(log.lines.warn.length, 1)
    assert.match(log.lines.warn[0], /no database is set/)
    assert.match(log.lines.warn[0], /lost on restart/)
})

test('switch: no warning when db is chosen with a database, or memory without one', async () => {
    let log = fakeLog()
    await createSwitchStore({ choice: choiceOf('db'), env: () => undefined, hasDb: () => true, log }).open()
    assert.deepEqual(log.lines.warn, [])
    registry._reset()
    log = fakeLog()
    await createSwitchStore({ choice: choiceOf('memory'), env: () => undefined, hasDb: () => false, log }).open()
    assert.deepEqual(log.lines.warn, [])
})

test('contextStorage: the default store knows whether a database was configured', async () => {
    const log = fakeLog()
    const cfg = contextIndex.contextStorage({ appName: 'x' }, { db: null, userDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-')), log })
    const saved = process.env.CONTEXT_STORAGE
    process.env.CONTEXT_STORAGE = 'db'
    try {
        await cfg.default.module().open()
    } finally {
        if (saved === undefined) delete process.env.CONTEXT_STORAGE
        else process.env.CONTEXT_STORAGE = saved
    }
    assert.ok(log.lines.warn.some(l => /no database is set/.test(l)), log.lines.warn.join('\n'))
})

// The editor plugin, with a stand-in for RED that records its routes.
function loadPlugin () {
    const routes = {}
    const RED = {
        log: { error () {} },
        plugins: { registerPlugin () {} },
        auth: { needsPermission: () => (req, res, next) => next() },
        httpAdmin: { get: (p, mw, h) => { routes.get = h }, put: (p, mw, h) => { routes.put = h } }
    }
    const file = require.resolve('../plugins/context-storage/context-storage.js')
    delete require.cache[file]
    require(file)(RED)
    return routes
}

function fakeRes () {
    const res = { status: 200, body: undefined }
    res.status = code => { res.code = code; return res }
    res.json = body => { res.body = body; return res }
    return res
}

test('plugin GET: restartNeeded is false when no default store is active', async () => {
    contextIndex.contextStorage({ appName: 'x' }, { db: null, userDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-')), log: fakeLog() })
    const routes = loadPlugin()
    const saved = process.env.CONTEXT_STORAGE
    process.env.CONTEXT_STORAGE = 'db'
    try {
        const res = fakeRes()
        await routes.get({}, res)
        assert.equal(res.body.active, null)
        assert.equal(res.body.restartNeeded, false)
    } finally {
        if (saved === undefined) delete process.env.CONTEXT_STORAGE
        else process.env.CONTEXT_STORAGE = saved
    }
})

test('plugin GET: a saved choice that never loads answers 500 after 10 s', async t => {
    contextIndex.contextStorage({ appName: 'x' }, { db: null, userDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-')), log: fakeLog() })
    contextIndex.getChoice().load = () => new Promise(() => {})
    const routes = loadPlugin()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const res = fakeRes()
    const done = routes.get({}, res)
    t.mock.timers.tick(10000)
    await done
    assert.equal(res.code, 500)
    assert.deepEqual(res.body, { error: 'Could not read the context storage setting' })
})
