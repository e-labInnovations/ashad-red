// The `memory` context store: Node-RED's own memory store, registered so the
// `default` switch store can delegate to this same instance.
const path = require('node:path')
const registry = require('./registry')

const nodeRedDir = path.dirname(require.resolve('node-red/package.json'))
const MemoryStore = require(require.resolve('@node-red/runtime/lib/nodes/context/memory', { paths: [nodeRedDir] }))

function createMemoryStore (config = {}) {
    const store = MemoryStore(config)
    registry.register('memory', store)
    return store
}

module.exports = createMemoryStore
