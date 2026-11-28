// Node-RED editor plugin for context storage: the admin API the settings tab uses to
// show which store `default` is using and to save the choice for the next start.
// settings.js has already called contextStorage(); this file is loaded through the
// node_modules symlink, which Node resolves to the same ./src modules.
const { getChoice, dbAvailable } = require('./src')
const registry = require('./src/registry')
const { fromEnv } = require('./src/choice')

const NO_DB = 'Set TURSO_DATABASE_URL or DATABASE_URL to use the database store'
const SAVE_FAILED = 'Could not save the context storage setting'
const READ_FAILED = 'Could not read the context storage setting'
const LOAD_TIMEOUT_MS = 10000
const errText = err => (err && err.message) || String(err)

// Checks a PUT body; returns an error message, or null when it is fine.
function checkBody (body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return 'Send a JSON object like {"saved": "db"}'
    }
    const keys = Object.keys(body)
    if (keys.length !== 1 || keys[0] !== 'saved') {
        return 'Send only one field, "saved"'
    }
    if (body.saved !== null && body.saved !== 'memory' && body.saved !== 'db') {
        return '"saved" must be "memory", "db" or null'
    }
    return null
}

// The reply for GET and PUT. `saved` is the choice saved in the editor (or null).
function describe (saved) {
    const info = registry.getDefaultInfo() || {}
    const env = fromEnv(process.env.CONTEXT_STORAGE)
    const active = info.active || null
    const next = saved || env || 'memory'
    return {
        active,
        activeSource: info.source || null,
        saved,
        env,
        dbAvailable: dbAvailable(),
        restartNeeded: active !== null && next !== active,
        choiceError: !!info.choiceError
    }
}

// choice.load() raced against a timeout, so a slow database can't leave the tab hanging.
function loadWithTimeout (choice) {
    let timer = null
    const timedOut = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${LOAD_TIMEOUT_MS / 1000} s`)), LOAD_TIMEOUT_MS)
        if (timer && typeof timer.unref === 'function') timer.unref()
    })
    return Promise.race([Promise.resolve().then(() => choice.load()), timedOut])
        .finally(() => clearTimeout(timer))
}

module.exports = function (RED) {
    const choice = getChoice()
    if (!choice) {
        RED.log.error('context-storage: settings.js did not set up contextStorage; the Context storage tab is off')
        return
    }

    RED.plugins.registerPlugin('context-storage', { type: 'context-storage' })

    const canWrite = RED.auth.needsPermission('settings.write')

    RED.httpAdmin.get('/context-storage/config', canWrite, async (req, res) => {
        let saved
        try {
            saved = await loadWithTimeout(choice)
        } catch (err) {
            RED.log.error('context-storage: could not read the saved setting: ' + errText(err))
            return res.status(500).json({ error: READ_FAILED })
        }
        res.json(describe(saved))
    })

    RED.httpAdmin.put('/context-storage/config', canWrite, async (req, res) => {
        const problem = checkBody(req.body)
        if (problem) return res.status(400).json({ error: problem })
        const saved = req.body.saved
        if (saved === 'db' && !dbAvailable()) return res.status(400).json({ error: NO_DB })
        try {
            await choice.save(saved)
        } catch (err) {
            RED.log.error('context-storage: could not save the setting: ' + errText(err))
            return res.status(500).json({ error: SAVE_FAILED })
        }
        res.json(describe(saved))
    })
}
