// Hooks for @flowfuse/node-red-dashboard (2.x): tell a dashboard who is logged in,
// using the same field names as FlowFuse's user add-on. onSetup puts the user in the
// page's setup (setup.socketio.auth.user); onAddConnectionCredentials adds it to every
// message from the dashboard (msg._client.user). Both are called synchronously by the
// dashboard, so only the login cookie is used (guard.identify), never Basic headers.
const path = require('node:path')

function createDashboardHooks ({ guard, httpNodeRoot = '/', log = console }) {
    const root = httpNodeRoot || '/'
    const errText = err => (err && err.stack ? err.stack : String(err))

    // Only these four fields: nothing secret goes to the browser or into msgs.
    function userFrom (headers) {
        const who = guard.identify(headers)
        if (!who) return null
        return { userId: who.account, username: who.username, name: who.username, account: who.account }
    }

    // Same as the dashboard's own socket.io path, because returning socketio from
    // onSetup replaces the dashboard's whole socketio object.
    function socketPath (config) {
        const p = path.posix.join(root, config.path, 'socket.io')
        return p.startsWith('/') ? p : '/' + p
    }

    function onSetup (config, req, res) {
        try {
            const user = userFrom(req && req.headers)
            if (!user) return {}
            return { socketio: { path: socketPath(config), auth: { user } } }
        } catch (err) {
            log.error('protected-urls: dashboard setup hook failed: ' + errText(err))
            return {}
        }
    }

    // msg._client can come from the browser, so any user already on it is dropped and
    // only a user from a valid login cookie is set.
    function dropUser (msg) {
        try {
            if (msg._client && typeof msg._client === 'object') delete msg._client.user
        } catch {}
    }

    function onAddConnectionCredentials (conn, msg) {
        if (!msg || typeof msg !== 'object') return msg
        try {
            const user = userFrom(conn && conn.handshake && conn.handshake.headers)
            if (!user) {
                dropUser(msg)
                return msg
            }
            if (msg._client && typeof msg._client === 'object') msg._client.user = user
            else msg._client = { user }
        } catch (err) {
            dropUser(msg)
            log.error('protected-urls: dashboard client data hook failed: ' + errText(err))
        }
        return msg
    }

    return { onSetup, onAddConnectionCredentials }
}

module.exports = { createDashboardHooks }
