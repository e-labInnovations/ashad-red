// Entry point shared by settings.js and the editor plugin. settings.js calls apply()
// once at startup; the plugin (loaded through a symlink that Node resolves to this same
// file) calls getGuard() to reach the same instance.
const path = require('node:path')
const { createGuard } = require('./guard')
const { createStore } = require('./store')
const paths = require('./paths')
const loginGuard = require('../../../loginguard')

const LOADING_MESSAGE = 'Protection settings are still loading, try again in a moment'
const SAVE_FAILED_MESSAGE = 'Could not save protection settings'
const OWNED_SETTINGS = ['httpNodeAuth', 'webSocketNodeVerifyClient']

let guard = null

// The editor login from the environment, read fresh on every call.
function editorAccount () {
    const username = process.env.NODE_RED_USERNAME
    const password = process.env.NODE_RED_PASSWORD
    return username && password ? { username, password } : null
}

// Node-RED 5 has no global static middleware setting: each httpStatic entry takes its
// own `middleware`, so every entry gets the guard's static check.
function guardStatic (httpStatic, middleware) {
    if (!httpStatic) return httpStatic
    const list = Array.isArray(httpStatic) ? httpStatic : [httpStatic]
    return list.map(entry => {
        if (typeof entry === 'string') return { path: entry, root: '', middleware }
        if (entry && typeof entry === 'object') {
            if (entry.middleware) {
                throw new Error('protected-urls: httpStatic entry for ' + JSON.stringify(entry.path) +
                    ' already has a middleware; remove it or the protected-URL guard cannot cover those files')
            }
            return Object.assign({}, entry, { middleware })
        }
        return entry
    })
}

function apply (settings, { db = null, userDir } = {}) {
    if (guard) throw new Error('protected-urls: apply() was already called')
    if (!settings || typeof settings !== 'object') throw new TypeError('protected-urls: apply() needs the settings object')
    if (typeof userDir !== 'string' || !userDir) throw new TypeError('protected-urls: apply() needs userDir')
    for (const key of OWNED_SETTINGS) {
        if (settings[key] !== undefined) {
            throw new Error(`protected-urls: settings.${key} is already set. Remove it from settings.js; ` +
                'the protected-URL guard needs to set it')
        }
    }
    if (settings.dashboard && settings.dashboard.ioMiddleware !== undefined) {
        throw new Error('protected-urls: settings.dashboard.ioMiddleware is already set. Remove it from settings.js; ' +
            'the protected-URL guard needs to set it')
    }

    const store = createStore({
        db,
        appName: settings.appName,
        filePath: path.join(userDir, '.config.protection.json')
    })
    const g = createGuard({
        store,
        // Its own limiter, so viewer-login typos never lock out the editor; editor-username
        // failures still reach the editor's limiter (see accounts.js attempt()).
        limiter: loginGuard.protectedLimiter,
        editorLimiter: loginGuard.limiter,
        adminRoot: settings.httpAdminRoot,
        httpNodeRoot: settings.httpNodeRoot || '/',
        editorAccount,
        // No debug: console.debug would print the expected boot-time load retries
        log: { error: console.error, warn: console.warn, info: console.log }
    })

    const httpStatic = guardStatic(settings.httpStatic, g.staticMiddleware)
    settings.httpNodeAuth = g.httpMiddleware
    settings.httpStatic = httpStatic
    settings.dashboard = Object.assign({}, settings.dashboard, { ioMiddleware: g.ioMiddleware })
    settings.webSocketNodeVerifyClient = g.verifyClient
    guard = g

    // load() retries on its own until it succeeds; this only guards against a bug.
    g.load().catch(err => console.error('protected-urls: config load stopped: ' + (err && err.stack ? err.stack : err)))
    return g
}

function getGuard () {
    if (!guard) {
        throw new Error('protected-urls: the guard is not set up. settings.js must call ' +
            "require('./plugins/protected-urls/src').apply(settings, { db, userDir }) before Node-RED starts")
    }
    return guard
}

// The dashboard base paths of the `ui-base` config nodes in a list of flow nodes.
function collectDashboardBases (nodes) {
    const bases = []
    const seen = new Set()
    for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n || n.type !== 'ui-base') continue
        let p = typeof n.path === 'string' && n.path.trim() ? n.path.trim() : '/dashboard'
        if (!p.startsWith('/')) p = '/' + p
        p = paths.normalizePattern(p)
        if (!seen.has(p.toLowerCase())) {
            seen.add(p.toLowerCase())
            bases.push(p)
        }
    }
    return bases
}

// Express handlers for GET / PUT <httpAdminRoot>/protected-urls/config.
function createAdminHandlers (g, log = console) {
    function get (req, res) {
        if (!g.ready) return res.status(503).json({ error: LOADING_MESSAGE })
        res.json(g.getPublicConfig())
    }

    async function put (req, res) {
        const body = req.body
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return res.status(400).json({ errors: [{ message: 'Send the settings as a JSON object' }] })
        }
        let result
        try {
            result = await g.update(body)
        } catch (err) {
            if (!g.ready) return res.status(503).json({ error: LOADING_MESSAGE })
            log.error('protected-urls: could not save settings: ' + (err && err.stack ? err.stack : err))
            return res.status(500).json({ error: SAVE_FAILED_MESSAGE })
        }
        if (!result.ok) return res.status(400).json({ errors: result.errors })
        res.json(g.getPublicConfig())
    }

    return { get, put }
}

function _resetForTests () {
    guard = null
}

module.exports = { apply, getGuard, collectDashboardBases, createAdminHandlers, editorAccount, _resetForTests }
