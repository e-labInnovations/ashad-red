// The `db` context store: an in-memory cache (Node-RED's memory store) whose changed
// top-level keys are written to the database every flushMs and on close. Modelled on
// @node-red/runtime/lib/nodes/context/localfilesystem.js. The db module (tursoutil or
// pgutil) is only used through loadContext(appname) and saveContext(appname, batch).
const path = require('node:path')
const registry = require('./registry')

const nodeRedDir = path.dirname(require.resolve('node-red/package.json'))
const fromNodeRed = id => require(require.resolve(id, { paths: [nodeRedDir] }))
const MemoryStore = fromNodeRed('@node-red/runtime/lib/nodes/context/memory')
const { util } = fromNodeRed('@node-red/util')

const NO_DB_WARNING = 'No database set: the db context store keeps values in memory only'
const CHUNK_SIZE = 100
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const errText = err => (err && err.message) || String(err)

// JSON.stringify that replaces only real loops (an object inside itself), not objects
// that are merely shared: `this` is the holder, so the stack holds the current path.
function stringify (value) {
    let circular = false
    const stack = []
    const onStack = new WeakSet()
    const json = JSON.stringify(value, function (key, v) {
        while (stack.length && stack[stack.length - 1] !== this) onStack.delete(stack.pop())
        if (v && typeof v === 'object') {
            if (onStack.has(v)) {
                circular = true
                return '[Circular]'
            }
            stack.push(v)
            onStack.add(v)
        }
        return v
    })
    return { json, circular }
}

// localfilesystem's clean rule: global is kept; a flow scope goes when its flow is
// gone; a node scope ("node:flow") goes when its node or its flow is gone.
function isInactive (scope, active) {
    if (scope === 'global') return false
    const [first, second] = scope.split(':')
    return !active.has(first) || (second !== undefined && !active.has(second))
}

function topKey (key) {
    return String(util.normalisePropertyExpression(key)[0])
}

function createDbStore (config = {}) {
    const db = config.db || null
    const appName = config.appName
    const flushMs = config.flushMs || 5000
    const loadWindowMs = config.loadWindowMs || 10000
    const loadRetryMs = config.loadRetryMs || 1000
    const closeTimeoutMs = config.closeTimeoutMs || 5000
    const maxValueBytes = config.maxValueBytes || 1048576
    const sizeText = maxValueBytes % 1048576 === 0 ? `${maxValueBytes / 1048576} MB` : `${maxValueBytes} bytes`
    const log = config.log || console
    const setT = config.setTimeout || setTimeout
    const clearT = config.clearTimeout || clearTimeout

    const cache = MemoryStore({})
    let version = 0
    const dirty = new Map() // scope -> Map(topKey -> version of the latest change)
    const deletedScopes = new Map() // scope -> version of the latest delete
    const circularWarned = new Set()
    // Until the first load succeeds: scopes deleted and clean() calls, so loaded rows
    // for those scopes are dropped instead of brought back.
    const preLoadDeleted = new Set()
    const preLoadCleans = []
    let loaded = false
    let loading = null
    let flushing = null
    let closing = null
    let tickTimer = null
    let lastLoadError = null
    let stopOpen = null // ends open()'s retry loop and window timer (used by close)

    function later (fn, ms) {
        const t = setT(fn, ms)
        if (t && typeof t.unref === 'function') t.unref()
        return t
    }

    function markDirty (scope, keys) {
        if (!db) return
        let map = dirty.get(scope)
        if (!map) dirty.set(scope, map = new Map())
        for (const key of keys) {
            try {
                map.set(topKey(key), ++version)
            } catch (err) {
                // an invalid key path was rejected by the cache already
            }
        }
        if (!map.size) dirty.delete(scope)
    }

    function forgetDirty (scope, key, ver) {
        const map = dirty.get(scope)
        if (map && map.get(key) === ver) {
            map.delete(key)
            if (!map.size) dirty.delete(scope)
        }
    }

    function dropScope (scope) {
        cache.delete(scope)
        dirty.delete(scope)
        circularWarned.delete(scope)
        if (!db) return
        deletedScopes.set(scope, ++version)
        if (!loaded) preLoadDeleted.add(scope)
    }

    // Loaded rows go straight into the cache's data, so a top-level key such as
    // "a.b" is never re-read as a key path. Saved values win over keys set before
    // the load; scopes deleted or cleaned before the load are not brought back.
    function applyLoad (rows) {
        const data = cache._export()
        const wasDropped = scope => preLoadDeleted.has(scope) || preLoadCleans.some(active => isInactive(scope, active))
        for (const { scope, key, value } of rows) {
            if (wasDropped(scope)) {
                if (!deletedScopes.has(scope)) deletedScopes.set(scope, ++version)
                continue
            }
            if (!data[scope]) data[scope] = {}
            data[scope][key] = value
            const map = dirty.get(scope)
            if (map) {
                map.delete(key)
                if (!map.size) dirty.delete(scope)
            }
        }
        preLoadDeleted.clear()
        preLoadCleans.length = 0
        loaded = true
    }

    function tryLoad () {
        if (loaded) return Promise.resolve(true)
        if (loading) return loading
        loading = Promise.resolve()
            .then(() => db.loadContext(appName))
            .then(rows => {
                if (!Array.isArray(rows)) throw new Error('loadContext did not return a list of rows')
                applyLoad(rows)
                if (lastLoadError) log.info('db context store: saved values loaded')
                return true
            })
            .catch(err => {
                if (!lastLoadError && !closing) log.warn('db context store: could not load saved values, retrying: ' + errText(err))
                lastLoadError = err
                return false
            })
            .finally(() => { loading = null })
        return loading
    }

    // Builds the entries for one flush from the current dirty state.
    function collect () {
        const data = cache._export()
        const scopes = [...deletedScopes].map(([scope, ver]) => ({ scope, ver }))
        const entries = []
        for (const [scope, map] of dirty) {
            for (const [key, ver] of map) {
                const value = data[scope] && hasOwn(data[scope], key) ? data[scope][key] : undefined
                let json, circular
                try {
                    ({ json, circular } = value === undefined ? {} : stringify(value))
                } catch (err) {
                    log.warn(`Context value ${scope}/${key} can't be saved: ${errText(err)}`)
                    forgetDirty(scope, key, ver)
                    continue
                }
                if (json === undefined) {
                    entries.push({ type: 'delete', scope, key, ver })
                    continue
                }
                if (circular && !circularWarned.has(scope)) {
                    circularWarned.add(scope)
                    log.warn(`db context store: a value in scope ${scope} has a circular reference; that part is saved as "[Circular]"`)
                }
                if (Buffer.byteLength(json) > maxValueBytes) {
                    log.warn(`Context value ${scope}/${key} is over ${sizeText} and won't be saved; after a restart its last saved value comes back.`)
                    forgetDirty(scope, key, ver)
                    continue
                }
                entries.push({ type: 'upsert', scope, key, json, ver })
            }
        }
        return { scopes, entries }
    }

    async function runFlush () {
        const { scopes, entries } = collect()
        if (!scopes.length && !entries.length) return
        for (let i = 0; i === 0 || i < entries.length; i += CHUNK_SIZE) {
            const chunk = entries.slice(i, i + CHUNK_SIZE)
            const chunkScopes = i === 0 ? scopes : []
            const batch = {
                upserts: chunk.filter(e => e.type === 'upsert').map(({ scope, key, json }) => ({ scope, key, json })),
                deletes: chunk.filter(e => e.type === 'delete').map(({ scope, key }) => ({ scope, key })),
                deleteScopes: chunkScopes.map(s => s.scope)
            }
            try {
                await db.saveContext(appName, batch)
            } catch (err) {
                log.error('db context store: could not save context values, will retry: ' + errText(err))
                return
            }
            for (const { scope, ver } of chunkScopes) {
                if (deletedScopes.get(scope) === ver) deletedScopes.delete(scope)
            }
            for (const { scope, key, ver } of chunk) forgetDirty(scope, key, ver)
        }
    }

    function flush () {
        if (!db || !loaded) return Promise.resolve()
        if (flushing) return flushing
        flushing = runFlush()
            .catch(err => log.error('db context store: flush failed: ' + errText(err)))
            .finally(() => { flushing = null })
        return flushing
    }

    function tick () {
        tickTimer = null
        if (closing) return
        if (!loaded) tryLoad()
        else if (!flushing) flush()
        tickTimer = later(tick, flushMs)
    }

    function open () {
        if (!db) {
            log.warn(NO_DB_WARNING)
            loaded = true
            return Promise.resolve()
        }
        tickTimer = later(tick, flushMs)
        return new Promise(resolve => {
            let done = false
            let retryTimer = null
            const finish = () => {
                if (done) return
                done = true
                stopOpen = null
                clearT(windowTimer)
                if (retryTimer) clearT(retryTimer)
                resolve()
            }
            const windowTimer = later(() => {
                if (!loaded) {
                    log.error(`db context store: could not load saved values within ${loadWindowMs / 1000} s; ` +
                        'starting without them and retrying in the background. Nothing is saved until they load. ' +
                        errText(lastLoadError))
                }
                finish()
            }, loadWindowMs)
            stopOpen = finish
            const attempt = () => {
                retryTimer = null
                tryLoad().then(ok => {
                    if (ok) finish()
                    else if (!done && !closing) retryTimer = later(attempt, loadRetryMs)
                })
            }
            attempt()
        })
    }

    function close () {
        if (closing) return closing
        closing = (async () => {
            if (tickTimer) clearT(tickTimer)
            tickTimer = null
            if (stopOpen) stopOpen()
            if (!db) return
            if (!loaded) {
                if (dirty.size || deletedScopes.size) log.warn('db context store: closing before saved values loaded; recent changes are not saved')
                return
            }
            let timer = null
            const timedOut = new Promise(resolve => {
                timer = later(() => resolve(true), closeTimeoutMs)
            })
            const work = (async () => {
                if (flushing) await flushing
                await flush()
                return false
            })()
            const gaveUp = await Promise.race([work, timedOut])
            clearT(timer)
            if (gaveUp) log.error(`db context store: gave up saving context values on close after ${closeTimeoutMs / 1000} s`)
        })()
        return closing
    }

    const store = {
        open,
        close,
        flush,
        isLoaded: () => loaded,
        get: (scope, key, callback) => cache.get(scope, key, callback),
        keys: (scope, callback) => cache.keys(scope, callback),
        set (scope, key, value, callback) {
            let error
            try {
                cache.set(scope, key, value)
            } catch (err) {
                error = err
            }
            markDirty(scope, Array.isArray(key) ? key : [key])
            if (callback) return callback(error)
            if (error) throw error
        },
        delete (scope) {
            dropScope(scope)
            return Promise.resolve()
        },
        clean (activeNodes) {
            const active = new Set(activeNodes)
            for (const scope of Object.keys(cache._export())) {
                if (isInactive(scope, active)) dropScope(scope)
            }
            if (db && !loaded) preLoadCleans.push(active)
            return Promise.resolve()
        }
    }
    registry.register('db', store)
    return store
}

module.exports = createDbStore
