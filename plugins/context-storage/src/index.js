// Entry point shared by settings.js and the editor plugin. settings.js calls
// contextStorage() once at startup to get the `contextStorage` setting; the plugin
// (loaded through a symlink that Node resolves to this same file) calls getChoice()
// and dbAvailable() to reach the same state.
const path = require('node:path')
const registry = require('./registry')
const createMemoryStore = require('./memory-store')
const createDbStore = require('./db-store')
const createSwitchStore = require('./switch-store')
const { createChoice } = require('./choice')

const nodeRedDir = path.dirname(require.resolve('node-red/package.json'))
const { log: redLog } = require(require.resolve('@node-red/util', { paths: [nodeRedDir] }))

const DEFAULT_FLUSH_MS = 5000

let choice = null
let hasDb = false

// CONTEXT_FLUSH_SECONDS: a number >= 1; anything else uses 5 s.
function flushMsFrom (value, log) {
    if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_FLUSH_MS
    const seconds = Number(String(value).trim())
    if (Number.isFinite(seconds) && seconds >= 1) return Math.round(seconds * 1000)
    log.warn(`Ignoring CONTEXT_FLUSH_SECONDS=${JSON.stringify(value)}: it must be a number of seconds, 1 or more. ` +
        `Using ${DEFAULT_FLUSH_MS / 1000} s`)
    return DEFAULT_FLUSH_MS
}

// Node-RED calls each `module(config)` with its own copy of the store config; these
// factories ignore it and use what settings.js passed in here.
function contextStorage (settings, { db = null, userDir, log = redLog } = {}) {
    if (choice) throw new Error('context-storage: contextStorage() was already called')
    if (!settings || typeof settings !== 'object') throw new TypeError('context-storage: contextStorage() needs the settings object')
    if (typeof userDir !== 'string' || !userDir) throw new TypeError('context-storage: contextStorage() needs userDir')

    const appName = settings.appName
    hasDb = !!db
    choice = createChoice({ db, appName, filePath: path.join(userDir, '.config.context.json') })
    const myChoice = choice

    return {
        default: { module: named('default', () => createSwitchStore({ choice: myChoice, env: () => process.env.CONTEXT_STORAGE, hasDb: () => hasDb, log })) },
        memory: { module: named('memory', () => createMemoryStore({})) },
        db: {
            module: named('db', () => createDbStore({
                db,
                appName,
                flushMs: flushMsFrom(process.env.CONTEXT_FLUSH_SECONDS, log),
                log
            }))
        }
    }
}

// Node-RED logs a store's module as `module=<own toString()>` (else "custom").
function named (name, factory) {
    factory.toString = () => 'context-storage:' + name
    return factory
}

function getChoice () {
    return choice
}

function dbAvailable () {
    return hasDb
}

function _resetForTests () {
    choice = null
    hasDb = false
    registry._reset()
}

module.exports = { contextStorage, getChoice, dbAvailable, flushMsFrom, _resetForTests }
