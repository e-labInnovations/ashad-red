// The `default` context store. open() picks `memory` or `db` (editor choice, then
// CONTEXT_STORAGE, then memory) and every get/set/keys goes to that store's instance.
// Reading the saved choice is given choiceTimeoutMs (10 s); after that it is treated as
// unreadable so a slow database can't hold up Node-RED's start.
// close/clean/delete are not forwarded: Node-RED calls them on every entry in its
// store list, which already holds the real `memory` and `db` stores (and also this
// store a second time as the `_` alias).
const registry = require('./registry')
const { isValid, fromEnv } = require('./choice')

const FROM = {
    editor: 'editor settings',
    env: 'CONTEXT_STORAGE',
    'built-in': 'built-in default'
}

const DEFAULT_CHOICE_TIMEOUT_MS = 10000

const errText = err => (err && err.message) || String(err)

function createSwitchStore ({
    choice,
    env,
    hasDb = () => true,
    log = console,
    choiceTimeoutMs = DEFAULT_CHOICE_TIMEOUT_MS,
    setTimeout: setT = setTimeout,
    clearTimeout: clearT = clearTimeout
}) {
    let active = null
    let opening = null

    function loadWithTimeout () {
        let timer = null
        const timedOut = new Promise((resolve, reject) => {
            timer = setT(() => {
                reject(new Error(`no answer within ${choiceTimeoutMs / 1000} s`))
            }, choiceTimeoutMs)
            if (timer && typeof timer.unref === 'function') timer.unref()
        })
        return Promise.race([Promise.resolve().then(() => choice.load()), timedOut])
            .finally(() => clearT(timer))
    }

    async function pick () {
        let saved = null
        let choiceError = null
        try {
            saved = await loadWithTimeout()
        } catch (err) {
            choiceError = errText(err)
            log.error(`Could not read the saved default context store, using CONTEXT_STORAGE or memory: ${choiceError}`)
        }
        const envValue = fromEnv(env())
        let source
        if (isValid(saved)) {
            active = saved
            source = 'editor'
        } else if (envValue) {
            active = envValue
            source = 'env'
        } else {
            active = 'memory'
            source = 'built-in'
        }
        log.info(`Default context store: ${active} (from ${FROM[source]})`)
        if (active === 'db' && !hasDb()) {
            log.warn('Default context store is db but no database is set (TURSO_DATABASE_URL or DATABASE_URL), so values are lost on restart')
        }
        registry.setDefaultInfo({ active, source, choiceError })
    }

    function target () {
        const name = active || 'memory'
        const store = registry.get(name)
        if (!store) throw new Error(`Default context store: the "${name}" store is not available`)
        return store
    }

    return {
        open () {
            if (!opening) opening = pick()
            return opening
        },
        close: () => Promise.resolve(),
        get: (...args) => target().get(...args),
        set: (...args) => target().set(...args),
        keys: (...args) => target().keys(...args),
        delete: () => Promise.resolve(),
        clean: () => Promise.resolve()
    }
}

module.exports = createSwitchStore
