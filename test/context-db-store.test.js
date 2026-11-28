const { test, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const createDbStore = require('../plugins/context-storage/src/db-store')
const registry = require('../plugins/context-storage/src/registry')

const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
}

// A fake clock: timers only fire when the test calls advance().
function fakeTimers () {
    let now = 0
    let seq = 0
    const timers = new Map()
    return {
        setTimeout (fn, ms) {
            const id = ++seq
            timers.set(id, { at: now + ms, fn })
            return id
        },
        clearTimeout (id) { timers.delete(id) },
        pending () { return timers.size },
        async advance (ms) {
            const end = now + ms
            for (;;) {
                let next = null
                for (const [id, t] of timers) {
                    if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t]
                }
                if (!next) break
                timers.delete(next[0])
                now = next[1].at
                next[1].fn()
                await settle()
            }
            now = end
            await settle()
        }
    }
}

function fakeDb (rows = []) {
    const db = {
        rows,
        loads: 0,
        saves: [],
        failLoads: 0,
        failSaves: 0,
        saveHook: null,
        loadContext (appname) {
            db.loads++
            assert.equal(appname, 'app')
            if (db.failLoads > 0) {
                db.failLoads--
                return Promise.reject(new Error('load down'))
            }
            return Promise.resolve(db.rows.map(r => ({ ...r })))
        },
        saveContext (appname, batch) {
            assert.equal(appname, 'app')
            db.saves.push(batch)
            if (db.saveHook) return db.saveHook(batch)
            if (db.failSaves > 0) {
                db.failSaves--
                return Promise.reject(new Error('save down'))
            }
            return Promise.resolve()
        }
    }
    return db
}

function fakeLog () {
    const log = { infos: [], warns: [], errors: [] }
    log.info = m => log.infos.push(String(m))
    log.warn = m => log.warns.push(String(m))
    log.error = m => log.errors.push(String(m))
    return log
}

function makeStore (db, extra = {}) {
    const timers = fakeTimers()
    const log = fakeLog()
    const store = createDbStore({
        db,
        appName: 'app',
        log,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        ...extra
    })
    return { store, timers, log }
}

const upserts = batch => batch.upserts.map(u => [u.scope, u.key, JSON.parse(u.json)])
const deletes = batch => batch.deletes.map(d => [d.scope, d.key])

beforeEach(() => registry._reset())

test('open loads saved rows; get works sync and async; keys lists them', async () => {
    const db = fakeDb([
        { scope: 'f1', key: 'a', value: { n: 1 } },
        { scope: 'f1', key: 'b', value: 'x' },
        { scope: 'global', key: 'g', value: [1, 2] }
    ])
    const { store } = makeStore(db)
    await store.open()
    assert.equal(store.isLoaded(), true)
    assert.deepEqual(store.get('f1', 'a'), { n: 1 })
    assert.equal(store.get('f1', 'a.n'), 1)
    assert.deepEqual(store.get('global', 'g'), [1, 2])
    const viaCb = await new Promise((resolve, reject) => {
        store.get('f1', 'b', (err, v) => err ? reject(err) : resolve(v))
    })
    assert.equal(viaCb, 'x')
    assert.deepEqual(store.keys('f1').sort(), ['a', 'b'])
    const keysCb = await new Promise(resolve => store.keys('f1', (err, k) => resolve(k)))
    assert.deepEqual(keysCb.sort(), ['a', 'b'])
    assert.equal(registry.get('db'), store)
    await store.close()
})

test('nested key paths are saved as their top-level key; undefined deletes', async () => {
    const db = fakeDb([{ scope: 'f1', key: 'a', value: { c: 2 } }])
    const { store } = makeStore(db)
    await store.open()
    store.set('f1', 'a.b', 1)
    store.set('f1', ['x', 'y'], [1, 2])
    await store.flush()
    assert.equal(db.saves.length, 1)
    assert.deepEqual(upserts(db.saves[0]).sort(), [['f1', 'a', { c: 2, b: 1 }], ['f1', 'x', 1], ['f1', 'y', 2]])
    assert.deepEqual(db.saves[0].deletes, [])

    store.set('f1', 'x', undefined)
    await store.flush()
    assert.deepEqual(upserts(db.saves[1]), [])
    assert.deepEqual(deletes(db.saves[1]), [['f1', 'x']])
    assert.equal(store.get('f1', 'x'), undefined)
    await store.close()
})

test('only changed keys are written; nothing dirty means no call; the timer runs every flushMs', async () => {
    const db = fakeDb([{ scope: 'f1', key: 'a', value: 1 }, { scope: 'f1', key: 'b', value: 2 }])
    const { store, timers } = makeStore(db, { flushMs: 5000 })
    await store.open()
    await timers.advance(5000)
    assert.equal(db.saves.length, 0)

    store.set('f1', 'b', 3)
    await timers.advance(4999)
    assert.equal(db.saves.length, 0)
    await timers.advance(1)
    assert.equal(db.saves.length, 1)
    assert.deepEqual(upserts(db.saves[0]), [['f1', 'b', 3]])

    await timers.advance(5000)
    assert.equal(db.saves.length, 1)
    store.set('global', 'g', true)
    await timers.advance(5000)
    assert.equal(db.saves.length, 2)
    assert.deepEqual(upserts(db.saves[1]), [['global', 'g', true]])
    await store.close()
})

test('close flushes pending changes, stops the timer and is safe to call twice', async () => {
    const db = fakeDb()
    const { store, timers } = makeStore(db)
    await store.open()
    store.set('f1', 'a', 1)
    await Promise.all([store.close(), store.close()])
    await store.close()
    assert.equal(db.saves.length, 1)
    assert.deepEqual(upserts(db.saves[0]), [['f1', 'a', 1]])
    assert.equal(timers.pending(), 0)
    store.set('f1', 'a', 2)
    await timers.advance(60000)
    assert.equal(db.saves.length, 1)
})

test('close gives up after closeTimeoutMs when the database hangs', async () => {
    const db = fakeDb()
    const { store, timers, log } = makeStore(db, { closeTimeoutMs: 5000 })
    await store.open()
    db.saveHook = () => new Promise(() => {})
    store.set('f1', 'a', 1)
    let closed = false
    store.close().then(() => { closed = true })
    await timers.advance(4999)
    assert.equal(closed, false)
    await timers.advance(1)
    assert.equal(closed, true)
    assert.equal(log.errors.length, 1)
    assert.match(log.errors[0], /5 ?s/)
})

test('a failed save is logged, keys stay dirty and are retried; set never throws', async () => {
    const db = fakeDb()
    const { store, timers, log } = makeStore(db)
    await store.open()
    db.failSaves = 1
    store.set('f1', 'a', 1)
    await timers.advance(5000)
    assert.equal(db.saves.length, 1)
    assert.equal(log.errors.length, 1)
    assert.match(log.errors[0], /save down/)
    assert.doesNotThrow(() => store.set('f1', 'b', 2))
    await timers.advance(5000)
    assert.equal(db.saves.length, 2)
    assert.deepEqual(upserts(db.saves[1]).sort(), [['f1', 'a', 1], ['f1', 'b', 2]])
    await timers.advance(5000)
    assert.equal(db.saves.length, 2)
    await store.close()
})

test('a key set while a flush is in flight stays dirty even if the older write succeeds', async () => {
    const db = fakeDb()
    const { store, timers } = makeStore(db)
    await store.open()
    let release
    db.saveHook = () => new Promise(resolve => { release = resolve })
    store.set('f1', 'a', 1)
    store.set('f1', 'b', 1)
    const first = store.flush()
    await settle()
    assert.equal(db.saves.length, 1)
    store.set('f1', 'a', 2)
    // a tick while the flush is running is skipped (no overlap)
    await timers.advance(5000)
    assert.equal(db.saves.length, 1)
    db.saveHook = null
    release()
    await first
    await store.flush()
    assert.equal(db.saves.length, 2)
    assert.deepEqual(upserts(db.saves[1]), [['f1', 'a', 2]])
    await store.close()
})

test('flushes are sent in chunks of 100 entries; a failed chunk leaves it and later ones dirty', async () => {
    const db = fakeDb([{ scope: 'old', key: 'k', value: 1 }])
    const { store } = makeStore(db)
    await store.open()
    await store.delete('old')
    for (let i = 0; i < 240; i++) store.set('f1', 'k' + i, i)
    for (let i = 0; i < 10; i++) store.set('f2', 'd' + i, undefined)
    let n = 0
    db.saveHook = () => ++n === 2 ? Promise.reject(new Error('chunk down')) : Promise.resolve()
    await store.flush()
    assert.equal(db.saves.length, 2)
    const size = b => b.upserts.length + b.deletes.length
    assert.equal(size(db.saves[0]), 100)
    assert.deepEqual(db.saves[0].deleteScopes, ['old'])
    assert.equal(size(db.saves[1]), 100)
    assert.deepEqual(db.saves[1].deleteScopes, [])

    db.saveHook = null
    await store.flush()
    // the first chunk was saved; the second and third are retried
    assert.equal(db.saves.length, 4)
    assert.deepEqual(db.saves[2].deleteScopes, [])
    assert.equal(size(db.saves[2]) + size(db.saves[3]), 150)
    const first = new Set(db.saves[0].upserts.map(u => u.key))
    for (const b of db.saves.slice(2)) for (const u of b.upserts) assert.equal(first.has(u.key), false)
    await store.flush()
    assert.equal(db.saves.length, 4)
    await store.close()
})

test('first load fails twice then succeeds within the window: open waits for it', async () => {
    const db = fakeDb([{ scope: 'f1', key: 'a', value: 7 }])
    db.failLoads = 2
    const { store, timers } = makeStore(db)
    let opened = false
    store.open().then(() => { opened = true })
    await settle()
    assert.equal(opened, false)
    await timers.advance(3000)
    assert.equal(opened, true)
    assert.equal(db.loads, 3)
    assert.equal(store.get('f1', 'a'), 7)
    await store.close()
})

test('load keeps failing past the window: open resolves, nothing is saved until a load succeeds, then saved values win', async () => {
    const db = fakeDb([
        { scope: 'f1', key: 'count', value: 41 },
        { scope: 'f1', key: 'nested', value: { keep: true } },
        { scope: 'gone', key: 'x', value: 1 },
        { scope: 'n9:f9', key: 'x', value: 1 }
    ])
    db.failLoads = 1000
    const { store, timers, log } = makeStore(db, { loadWindowMs: 10000 })
    let opened = false
    store.open().then(() => { opened = true })
    await timers.advance(9999)
    assert.equal(opened, false)
    await timers.advance(1)
    assert.equal(opened, true)
    assert.equal(store.isLoaded(), false)
    assert.equal(log.errors.length, 1)

    // inject once: "if not set, set 0" runs before the saved values arrive
    if (store.get('f1', 'count') === undefined) store.set('f1', 'count', 0)
    store.set('f1', 'nested.extra', 1)
    store.set('f1', 'fresh', 'new')
    await store.delete('gone')
    store.set('gone', 'y', 2)
    await store.clean(['f1', 'gone'])
    await timers.advance(30000)
    assert.equal(db.saves.length, 0)

    db.failLoads = 0
    await timers.advance(5000)
    assert.equal(store.isLoaded(), true)
    assert.equal(store.get('f1', 'count'), 41)
    assert.deepEqual(store.get('f1', 'nested'), { keep: true })
    assert.equal(store.get('f1', 'fresh'), 'new')
    assert.equal(store.get('gone', 'x'), undefined)
    assert.equal(store.get('gone', 'y'), 2)
    assert.equal(store.get('n9:f9', 'x'), undefined)

    await store.flush()
    assert.equal(db.saves.length, 1)
    const batch = db.saves[0]
    assert.deepEqual(batch.deleteScopes.sort(), ['gone', 'n9:f9'])
    assert.deepEqual(upserts(batch).sort(), [['f1', 'fresh', 'new'], ['gone', 'y', 2]])

    // keys set after the load are normal
    store.set('f1', 'count', 42)
    await store.flush()
    assert.deepEqual(upserts(db.saves[1]), [['f1', 'count', 42]])
    await store.close()
})

test('a key over maxValueBytes is not written, warned once and not retried until set again', async () => {
    const db = fakeDb()
    const { store, log } = makeStore(db, { maxValueBytes: 20 })
    await store.open()
    store.set('f1', 'big', 'x'.repeat(50))
    store.set('f1', 'small', 1)
    await store.flush()
    assert.deepEqual(upserts(db.saves[0]), [['f1', 'small', 1]])
    assert.equal(log.warns.length, 1)
    assert.equal(log.warns[0], "Context value f1/big is over 20 bytes and won't be saved; after a restart its last saved value comes back.")
    assert.deepEqual(db.saves[0].deletes, [])
    await store.flush()
    assert.equal(db.saves.length, 1)
    assert.equal(store.get('f1', 'big'), 'x'.repeat(50))
    store.set('f1', 'big', 'ok')
    await store.flush()
    assert.deepEqual(upserts(db.saves[1]), [['f1', 'big', 'ok']])
    await store.close()
})

test('circular values are saved with the loop replaced and one warning per scope', async () => {
    const db = fakeDb()
    const { store, log } = makeStore(db)
    await store.open()
    const a = { name: 'a' }
    a.self = a
    const b = { name: 'b' }
    b.again = { back: b }
    const shared = { s: 1 }
    store.set('f1', 'a', a)
    store.set('f1', 'b', b)
    store.set('f1', 'pair', [shared, shared])
    await store.flush()
    const saved = Object.fromEntries(upserts(db.saves[0]).map(([, k, v]) => [k, v]))
    assert.equal(saved.a.name, 'a')
    assert.equal(typeof saved.a.self, 'string')
    assert.equal(typeof saved.b.again.back, 'string')
    assert.deepEqual(saved.pair, [{ s: 1 }, { s: 1 }])
    assert.equal(log.warns.length, 1)
    assert.match(log.warns[0], /f1/)
    store.set('f1', 'a', a)
    await store.flush()
    assert.equal(log.warns.length, 1)
    await store.close()
})

test('delete(scope) clears the cache and sends deleteScopes', async () => {
    const db = fakeDb([{ scope: 'f1', key: 'a', value: 1 }])
    const { store } = makeStore(db)
    await store.open()
    store.set('f1', 'b', 2)
    await store.delete('f1')
    assert.deepEqual(store.keys('f1'), [])
    await store.flush()
    assert.deepEqual(db.saves[0], { upserts: [], deletes: [], deleteScopes: ['f1'] })
    await store.close()
})

test('clean removes node and flow scopes that are no longer active (localfilesystem rule)', async () => {
    const db = fakeDb([
        { scope: 'global', key: 'g', value: 1 },
        { scope: 'f1', key: 'a', value: 1 },
        { scope: 'f2', key: 'a', value: 1 },
        { scope: 'n1:f1', key: 'a', value: 1 },
        { scope: 'n2:f1', key: 'a', value: 1 },
        { scope: 'n3:f2', key: 'a', value: 1 }
    ])
    const { store } = makeStore(db)
    await store.open()
    await store.clean(['f1', 'n1', 'n3'])
    assert.equal(store.get('global', 'g'), 1)
    assert.equal(store.get('f1', 'a'), 1)
    assert.equal(store.get('n1:f1', 'a'), 1)
    assert.equal(store.get('f2', 'a'), undefined)
    assert.equal(store.get('n2:f1', 'a'), undefined)
    assert.equal(store.get('n3:f2', 'a'), undefined)
    await store.flush()
    assert.deepEqual(db.saves[0].deleteScopes.sort(), ['f2', 'n2:f1', 'n3:f2'])
    await store.close()
})

test('db: null keeps values in memory only, with one warning and no flushes', async () => {
    const { store, timers, log } = makeStore(null)
    await store.open()
    assert.equal(log.warns.length, 1)
    assert.equal(log.warns[0], 'No database set: the db context store keeps values in memory only')
    store.set('f1', 'a', 1)
    assert.equal(store.get('f1', 'a'), 1)
    await store.delete('f1')
    assert.equal(store.get('f1', 'a'), undefined)
    await timers.advance(60000)
    await store.flush()
    await store.close()
    assert.equal(timers.pending(), 0)
})

test('the default size warning says 1 MB', async () => {
    const db = fakeDb()
    const { store, log } = makeStore(db)
    await store.open()
    store.set('f1', 'huge', 'x'.repeat(1048577))
    await store.flush()
    assert.equal(db.saves.length, 0)
    assert.equal(log.warns[0], "Context value f1/huge is over 1 MB and won't be saved; after a restart its last saved value comes back.")
    await store.close()
})

test('a value that cannot be serialised is skipped with one warning; other keys still save', async () => {
    const db = fakeDb()
    const { store, log } = makeStore(db)
    await store.open()
    store.set('f1', 'big', 10n)
    store.set('f1', 'ok', 2)
    await store.flush()
    assert.equal(db.saves.length, 1)
    assert.deepEqual(upserts(db.saves[0]), [['f1', 'ok', 2]])
    assert.equal(log.warns.length, 1)
    assert.match(log.warns[0], /^Context value f1\/big can't be saved: .*BigInt/)
    assert.equal(log.errors.length, 0)

    const bad = {}
    Object.defineProperty(bad, 'boom', { enumerable: true, get () { throw new Error('getter blew up') } })
    store.set('f2', 'bad', bad)
    store.set('f2', 'fine', 'yes')
    await store.flush()
    assert.equal(db.saves.length, 2)
    assert.deepEqual(upserts(db.saves[1]), [['f2', 'fine', 'yes']])
    assert.equal(log.warns.length, 2)
    assert.match(log.warns[1], /^Context value f2\/bad can't be saved: getter blew up/)

    // not retried until set again
    await store.flush()
    assert.equal(db.saves.length, 2)
    assert.equal(log.warns.length, 2)
    await store.close()
})

test('loadContext resolving a non-list counts as a failed load, never an unhandled rejection', async () => {
    const db = fakeDb()
    let bad = true
    const real = db.loadContext
    db.loadContext = appname => bad ? (db.loads++, Promise.resolve(null)) : real(appname)
    const { store, timers, log } = makeStore(db)
    let opened = false
    store.open().then(() => { opened = true })
    await settle()
    assert.equal(store.isLoaded(), false)
    assert.equal(log.warns.length, 1)
    assert.match(log.warns[0], /could not load/)
    bad = false
    await timers.advance(1000)
    assert.equal(opened, true)
    assert.equal(store.isLoaded(), true)
    await store.close()
})

test('close during the load window stops retries: no loadContext call or log afterwards', async () => {
    const db = fakeDb()
    db.failLoads = 1000
    const { store, timers, log } = makeStore(db)
    let opened = false
    store.open().then(() => { opened = true })
    await timers.advance(1500)
    const loads = db.loads
    const warns = log.warns.length
    await store.close()
    await settle()
    assert.equal(opened, true)
    await timers.advance(60000)
    assert.equal(db.loads, loads)
    assert.equal(log.warns.length, warns)
    assert.equal(log.errors.length, 0)
    assert.equal(timers.pending(), 0)
})
