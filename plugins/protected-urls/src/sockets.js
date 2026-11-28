// Live connections for protected URLs: the dashboard's socket.io middleware
// (settings.dashboard.ioMiddleware) and the `websocket in` upgrade check
// (settings.webSocketNodeVerifyClient). Built by the guard, which passes in its state
// and its checks.
const paths = require('./paths')
const loginGuard = require('../../../loginguard')

// getConfig() -> current config or null; getDashboardBases() -> known dashboard bases;
// evaluate(path, headers, ip) and checkAuth(headers, ip) are the guard's checks;
// fingerprintFor(account) comes from accounts.js.
function createSockets ({ getConfig, getDashboardBases, adminRoot, httpNodeRoot = '/', evaluate, checkAuth, fingerprintFor, log }) {
    const root = paths.normalizePattern(httpNodeRoot || '/')
    const tracked = new Map() // socket.id -> { socket, account, fp, where: { base, known } }

    const errText = err => (err && err.stack ? err.stack : String(err))

    function rawPath (url) {
        const s = String(url)
        const q = s.search(/[?#]/)
        return q === -1 ? s : s.slice(0, q)
    }

    // Removes httpNodeRoot from a server-relative path, matching Express's
    // case-insensitive mount. Paths outside the root are returned unchanged.
    function stripRoot (raw) {
        if (root === '/' || root === '') return raw
        const lower = raw.toLowerCase()
        const r = root.toLowerCase()
        if (lower === r) return '/'
        if (lower.startsWith(r + '/')) return raw.slice(root.length)
        return raw
    }

    // The dashboard base for a socket.io handshake URL, relative to httpNodeRoot:
    // { base, known }. engine.io accepts any URL that starts with its path, so
    // /dashboard/socket.io/x/y still belongs to /dashboard. A known base (from
    // setDashboardBases) wins; otherwise the path is cut at its first socket.io
    // segment. base is null for an odd spelling.
    function socketBase (url) {
        const raw = stripRoot(rawPath(url))
        const lowerRaw = raw.toLowerCase()
        let known = null
        for (const b of getDashboardBases()) {
            const prefix = (b === '/' ? '' : b.toLowerCase()) + '/socket.io'
            if ((lowerRaw === prefix || lowerRaw.startsWith(prefix + '/')) && (!known || b.length > known.length)) known = b
        }
        if (known) return { base: known, known: true }
        const segs = raw.split('/')
        const at = segs.findIndex(seg => seg.toLowerCase() === 'socket.io')
        const cut = at === -1 ? raw : segs.slice(0, at).join('/')
        return { base: paths.cleanRequestPath(cut || '/'), known: false }
    }

    // A dashboard has one socket for all its pages, so any overlapping pattern counts.
    // A socket that isn't on a known dashboard base always needs a login (fail closed).
    function needsAuth (config, { base, known }) {
        if (!config.enabled) return false
        if (base === null || !known) return true
        if (paths.isAlwaysPublic(base, adminRoot)) return false
        return config.paths.some(p => paths.overlaps(p, base))
    }

    // Engine.io connections that closed during the handshake never emit 'disconnect'.
    function isGone (socket) {
        const conn = socket.client && socket.client.conn
        return socket.connected === false && !!conn && conn.readyState !== 'open'
    }

    function socketIp (socket) {
        let ip = ''
        try {
            ip = loginGuard.clientIp(socket.request)
        } catch {}
        return ip || (socket.handshake && socket.handshake.address) || 'unknown'
    }

    async function checkSocket (socket) {
        const config = getConfig()
        if (!config || !config.secret) return { error: 'Unavailable' }
        const where = socketBase(socket.handshake.url)
        if (!needsAuth(config, where)) return { where, account: null, fp: null }
        const r = await checkAuth(socket.handshake.headers || {}, socketIp(socket))
        if (r.result !== 'ok') return { error: 'Unauthorized' }
        // A save while the check ran could have changed the rules; let the client retry.
        if (getConfig() !== config) return { error: 'Unauthorized' }
        return { where, account: r.account, fp: fingerprintFor(r.account) }
    }

    function ioMiddleware (socket, next) {
        let done = false
        const finish = err => {
            if (done) return
            done = true
            if (err) next(err)
            else next()
        }
        try {
            // The dashboard's own checks, kept as they are.
            if (socket.client.conn.request.url.indexOf('transport=websocket') !== -1) {
                socket.client.conn.close()
                return
            }
            if (socket.handshake.xdomain !== false) {
                socket.disconnect(true)
                return
            }
        } catch (err) {
            log.error('protected-urls: dashboard socket check failed: ' + errText(err))
            return finish(new Error('Unauthorized'))
        }
        Promise.resolve()
            .then(() => checkSocket(socket))
            .then(r => {
                if (r.error) return finish(new Error(r.error))
                track(socket, r)
                finish()
            })
            .catch(err => {
                log.error('protected-urls: dashboard socket check failed: ' + errText(err))
                finish(new Error('Unauthorized'))
            })
    }

    // One engine.io connection can carry many CONNECT / DISCONNECT cycles, so the
    // 'close' listener added here is removed again whenever the socket is forgotten.
    function track (socket, { account, fp, where }) {
        const id = socket.id
        const conn = socket.client && socket.client.conn
        const canListen = conn && typeof conn.once === 'function' && typeof conn.removeListener === 'function'
        const entry = { socket, account, fp, where, untrack: null }
        entry.untrack = () => {
            if (tracked.get(id) === entry) tracked.delete(id)
            if (canListen) conn.removeListener('close', entry.untrack)
            if (typeof socket.off === 'function') socket.off('disconnect', entry.untrack)
        }
        tracked.set(id, entry)
        socket.on('disconnect', entry.untrack)
        if (canListen) conn.once('close', entry.untrack)
    }

    // After a save: drop sockets the new rules no longer allow.
    function recheck () {
        const config = getConfig()
        if (!config) return
        for (const e of tracked.values()) {
            if (isGone(e.socket)) {
                e.untrack()
                continue
            }
            if (!needsAuth(config, e.where)) continue
            if (e.account && e.fp && fingerprintFor(e.account) === e.fp) continue
            e.untrack()
            try {
                e.socket.disconnect(true)
            } catch (err) {
                log.error('protected-urls: could not disconnect a dashboard socket: ' + errText(err))
            }
        }
    }

    // ws calls this as verifyClient(info, cb) only because it takes exactly two parameters.
    function verifyClient (info, cb) {
        let done = false
        const finish = (...args) => {
            if (done) return
            done = true
            try {
                cb(...args)
            } catch (err) {
                log.error('protected-urls: websocket verify callback failed: ' + errText(err))
            }
        }
        Promise.resolve()
            .then(() => {
                const req = info.req
                const config = getConfig()
                if (!config || !config.secret) return { result: 'unready' }
                const ip = loginGuard.clientIp(req) || 'unknown'
                return evaluate(stripRoot(rawPath(req.url)), req.headers || {}, ip)
            })
            .then(({ result, retryAfter }) => {
                switch (result) {
                case 'public':
                case 'ok':
                    return finish(true)
                case 'unready':
                    return finish(false, 503, 'Service Unavailable', { 'Retry-After': '5' })
                case 'bad-path':
                    return finish(false, 400, 'Bad Request')
                case 'blocked':
                    return finish(false, 429, 'Too Many Requests', { 'Retry-After': String(retryAfter) })
                default:
                    return finish(false, 401, 'Unauthorized')
                }
            })
            .catch(err => {
                log.error('protected-urls: websocket check failed: ' + errText(err))
                finish(false, 500)
            })
    }

    return { ioMiddleware, verifyClient, recheck }
}

module.exports = { createSockets }
