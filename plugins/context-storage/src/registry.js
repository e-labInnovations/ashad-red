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

function setDefaultInfo ({ active, source }) {
    defaultInfo = { active, source }
}

function getDefaultInfo () {
    return defaultInfo
}

function _reset () {
    stores = new Map()
    defaultInfo = null
}

module.exports = { register, get, setDefaultInfo, getDefaultInfo, _reset }
