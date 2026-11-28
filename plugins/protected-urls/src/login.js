// The login and logout routes: GET|POST /_auth/login and GET /_auth/logout,
// relative to where the guard is mounted (httpNodeRoot).
const http = require('node:http')
const session = require('./session')
const pages = require('./pages')
const loginGuard = require('../../../loginguard')

const MAX_BODY = 4096
const FORM_TYPE = 'application/x-www-form-urlencoded'
const MAX_AGE_S = Math.floor(session.MAX_AGE_MS / 1000)

const PAGE_HEADERS = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'"
}
const TEXT_HEADERS = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }

// A same-site path to redirect to after login, or '/' if raw is anything else:
// it must start with exactly one '/', and may not contain '\' or control
// characters or start with something scheme-like ('/javascript:...').
// Characters outside printable ASCII (space, non-Latin text) are percent-encoded,
// so the result is always a valid Location header; existing %XX escapes are kept.
function safeNext (raw) {
    if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return '/'
    // eslint-disable-next-line no-control-regex
    if (/[\\\u0000-\u001f\u007f]/.test(raw)) return '/'
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw.slice(1))) return '/'
    try {
        return raw.replace(/[^\x21-\x7e]/gu, encodeURIComponent)
    } catch {
        return '/' // a lone surrogate can't be encoded
    }
}

function reply (res, status, headers, body) {
    res.statusCode = status
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
    res.end(body)
}

function isSecure (req) {
    if (req.secure) return true
    const proto = req.headers['x-forwarded-proto']
    return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https'
}

function cookie (req, value, maxAge) {
    return `${session.COOKIE_NAME}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax` +
        (isSecure(req) ? '; Secure' : '')
}

function queryParam (req, name) {
    const url = String(req.url || '')
    const q = url.indexOf('?')
    return q === -1 ? null : new URLSearchParams(url.slice(q + 1)).get(name)
}

// The mount point (httpNodeRoot) without a trailing '/', when it is itself a safe path.
function mountPrefix (req) {
    const base = req.baseUrl
    return typeof base === 'string' && base && safeNext(base) === base ? base.replace(/\/+$/, '') : ''
}

// The mount point is added in front of next.
function redirectTarget (req, next) {
    return mountPrefix(req) + safeNext(next)
}

// Absolute, so the form still posts to the right place from /_auth/login/.
function loginUrl (req) {
    return mountPrefix(req) + '/_auth/login'
}

// A cross-site form can't log someone in: Origin, when sent, must name this host.
function originAllowed (req) {
    const origin = req.headers.origin
    if (origin === undefined) return true
    let host
    try {
        host = new URL(origin).host
    } catch {
        return false
    }
    const own = req.headers.host
    return typeof own === 'string' && host !== '' && host === own.toLowerCase()
}

// Reads at most MAX_BODY bytes. Resolves to { text } or { status } (413 / 400).
function readBody (req) {
    return new Promise(resolve => {
        const declared = Number(req.headers['content-length'])
        if (declared > MAX_BODY) return resolve({ status: 413 })
        const chunks = []
        let size = 0
        let done = false
        const finish = result => {
            if (done) return
            done = true
            req.removeListener('data', onData)
            req.removeListener('end', onEnd)
            resolve(result)
        }
        const onData = chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            size += buf.length
            if (size > MAX_BODY) {
                req.pause()
                return finish({ status: 413 })
            }
            chunks.push(buf)
        }
        const onEnd = () => finish({ text: Buffer.concat(chunks).toString('utf8') })
        // stays attached, so a late stream error never goes unhandled
        req.on('error', () => finish({ status: 400 }))
        req.on('data', onData)
        req.on('end', onEnd)
    })
}

// Resolves to { get(name) -> string } or { status }.
async function readForm (req) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    if (type !== FORM_TYPE) return { status: 415 }
    // a body parser that already ran (body-parser marks this with _body) consumed the stream
    if (req.body && typeof req.body === 'object' && (req._body || req.readableEnded)) {
        const body = req.body
        return { get: name => (typeof body[name] === 'string' ? body[name] : '') }
    }
    const read = await readBody(req)
    if (read.status) return read
    const params = new URLSearchParams(read.text)
    return { get: name => params.get(name) || '' }
}

function createLoginRoutes ({ accounts, limiter, failDelayMs, sleep }) {
    function showLogin (req, res) {
        reply(res, 200, PAGE_HEADERS, pages.renderLogin({ next: safeNext(queryParam(req, 'next')), action: loginUrl(req) }))
    }

    async function submitLogin (req, res) {
        if (!originAllowed(req)) return reply(res, 403, TEXT_HEADERS, 'Forbidden')
        const form = await readForm(req)
        if (form.status === 413) return reply(res, 413, { ...TEXT_HEADERS, Connection: 'close' }, 'Request too large')
        if (form.status === 415) return reply(res, 415, TEXT_HEADERS, 'Unsupported form encoding')
        if (form.status) return reply(res, 400, TEXT_HEADERS, 'Bad request')

        const ip = loginGuard.clientIp(req)
        const next = form.get('next')
        const a = await accounts.attempt(ip, { username: form.get('username'), password: form.get('password') })
        if (a.blocked) {
            return reply(res, 429, { ...PAGE_HEADERS, 'Retry-After': String(a.retryAfter) },
                pages.renderBlocked(Math.ceil(a.retryAfter / 60)))
        }
        if (a.account) {
            // Build and check every header before writing any, so a failure can't
            // leave the session cookie on an error reply. Location goes first.
            const headers = {
                Location: redirectTarget(req, next),
                'Cache-Control': 'no-store',
                'Set-Cookie': cookie(req, accounts.issueToken(a.account), MAX_AGE_S)
            }
            for (const [k, v] of Object.entries(headers)) http.validateHeaderValue(k, v)
            limiter.succeed(ip)
            return reply(res, 302, headers, '')
        }
        if (failDelayMs > 0) await sleep(failDelayMs)
        return reply(res, 401, PAGE_HEADERS, pages.renderLogin({ next: safeNext(next), action: loginUrl(req), error: 'Wrong username or password' }))
    }

    function logout (req, res) {
        reply(res, 200, { ...PAGE_HEADERS, 'Set-Cookie': cookie(req, '', 0) }, pages.renderLoggedOut({ loginUrl: loginUrl(req) }))
    }

    const routes = {
        '/_auth/login': { GET: showLogin, HEAD: showLogin, POST: submitLogin },
        '/_auth/logout': { GET: logout, HEAD: logout }
    }

    // path: the cleaned request path, already known to be /_auth or below it.
    async function handle (req, res, path) {
        const route = routes[path.toLowerCase()]
        if (!route) return reply(res, 404, TEXT_HEADERS, 'Not found')
        const fn = route[req.method]
        if (!fn) return reply(res, 405, { ...TEXT_HEADERS, Allow: Object.keys(route).join(', ') }, 'Method not allowed')
        return fn(req, res)
    }

    return { handle }
}

module.exports = { createLoginRoutes, safeNext }
