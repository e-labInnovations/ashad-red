// Shares store instances between the context stores Node-RED creates separately
// (the `default` switch store needs to reach `memory` and `db`), plus which store
// the default resolved to and why, for the editor tab.
let stores = new Map()
let defaultInfo = null

function register (name, store) {
    stores.set(name, store)
}

function get (name) {
    return stores.get(name)
}

// choiceError: why the saved editor choice could not be read (null when it was read).
function setDefaultInfo ({ active, source, choiceError = null }) {
    defaultInfo = { active, source, choiceError }
}

function getDefaultInfo () {
    return defaultInfo
}

function _reset () {
    stores = new Map()
    defaultInfo = null
}

module.exports = { register, get, setDefaultInfo, getDefaultInfo, _reset }
