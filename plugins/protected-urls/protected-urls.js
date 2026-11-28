// Node-RED editor plugin for protected URLs: the admin API the settings tab uses, and
// the dashboard base paths fed to the guard whenever flows start, and the dashboard
// hooks that put the logged-in account in msg._client.user.
const { getGuard, collectDashboardBases, createAdminHandlers } = require('./src')
const { createDashboardHooks } = require('./src/dashboard-hooks')

module.exports = function (RED) {
    let guard
    try {
        guard = getGuard()
    } catch (err) {
        RED.log.error(err.message)
        return
    }
    const log = {
        error: msg => RED.log.error(msg),
        warn: msg => RED.log.warn(msg)
    }

    RED.plugins.registerPlugin('protected-urls', { type: 'protected-urls' })
    RED.plugins.registerPlugin('protected-urls-dashboard', {
        type: 'node-red-dashboard-2',
        hooks: createDashboardHooks({ guard, httpNodeRoot: guard.httpNodeRoot, log })
    })

    const handlers = createAdminHandlers(guard, log)
    const canWrite = RED.auth.needsPermission('settings.write')
    RED.httpAdmin.get('/protected-urls/config', canWrite, handlers.get)
    RED.httpAdmin.put('/protected-urls/config', canWrite, handlers.put)

    function updateBases (nodes) {
        try {
            guard.setDashboardBases(collectDashboardBases(nodes))
        } catch (err) {
            RED.log.error('protected-urls: could not read dashboard paths: ' + err.message)
        }
    }

    RED.events.on('flows:started', event => {
        updateBases(event && event.config && event.config.flows)
    })

    // Flows are usually not running yet when plugins load; if they are, read them now.
    const running = []
    try {
        RED.nodes.eachNode(n => running.push(n))
    } catch (err) {
        // no flows loaded yet
    }
    if (running.length) updateBases(running)

    RED.log.info('protected-urls: plugin loaded')
}
