const test = require('node:test')
const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const http = require('node:http')
const bcrypt = require('bcryptjs')
const { createGuard, safeNext } = require('../plugins/protected-urls/src/guard')
const session = require('../plugins/protected-urls/src/session')
const pages = require('../plugins/protected-urls/src/pages')
const { createLimiter } = require('../loginguard')

const EDITOR = { username: 'admin', password: 'editor-pass' }
const T0 = 1_000_000_000_000
const FORM = 'application/x-www-form-urlencoded'

function memoryStore () {
    const store = {
        data: null,
        async load () { return store.data === null ? null : JSON.parse(JSON.stringify(store.data)) },
        async save (config) { store.data = JSON.parse(JSON.stringify(config)) }
    }
    return store
}

const quietLog = { warn () {}, error () {}, info () {} }

async function makeGuard (opts = {}) {
    const clock = { t: T0 }
    const store = memoryStore()
    const limiter = opts.limiter || createLimiter({ maxFails: 3, maxTotalFails: 100, lockMs: 60_000 })
    const sleeps = []
    const guard = createGuard({
        store,
        limiter,
        editorLimiter: opts.editorLimiter,
        adminRoot: '/red',
        editorAccount: () => (opts.editor === undefined ? EDITOR : opts.editor),
        now: () => clock.t,
        failDelayMs: opts.failDelayMs === undefined ? 0 : opts.failDelayMs,
        bcryptCost: 4,
        sleep: async ms => { sleeps.push(ms) },
        log: quietLog
    })
    if (opts.load !== false) await guard.load()
    if (opts.enabled !== false && opts.load !== false) {
        const r = await guard.update({
            enabled: true,
            paths: ['/dashboard'],
            viewer: opts.viewer === undefined ? { username: 'class', password: 'viewer-pass' } : opts.viewer
        })
        assert.deepEqual(r, { ok: true })
    }
    return { guard, store, limiter, clock, sleeps }
}

// Runs a middleware with a Readable mock request. body is sent as the request stream.
function run (mw, { method = 'GET', path = '/', url, headers = {}, ip = '10.0.0.1', body, baseUrl = '', extra = {} } = {}) {
    return new Promise((resolve, reject) => {
        const chunks = body === undefined ? [] : (Array.isArray(body) ? body : [body])
        const req = Readable.from(chunks.map(c => Buffer.from(c)), { objectMode: false })
        Object.assign(req, {
            method,
            path,
            url: url || path,
            originalUrl: baseUrl + (url || path),
            baseUrl,
            headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
            socket: { remoteAddress: ip }
        }, extra)
        const res = {
            statusCode: 200,
            headers: {},
            setHeader (k, v) {
                http.validateHeaderValue(k, v) // throws like a real response on bad characters
                this.headers[k.toLowerCase()] = v
            },
            removeHeader (k) { delete this.headers[k.toLowerCase()] },
            getHeader (k) { return this.headers[k.toLowerCase()] },
            end (data) {
                resolve({ next: false, status: this.statusCode, headers: this.headers, body: data ? String(data) : '', req })
            }
        }
        try {
            mw(req, res, err => resolve({ next: true, err, req }))
        } catch (err) {
            reject(err)
        }
    })
}

function form (fields) {
    return new URLSearchParams(fields).toString()
}

function post (fields, more = {}) {
    return {
        ...more,
        method: 'POST',
        path: '/_auth/login',
        body: typeof fields === 'string' || Array.isArray(fields) ? fields : form(fields),
        headers: { 'Content-Type': FORM, Host: 'app.example.com', ...(more.headers || {}) }
    }
}

const page = { Accept: 'text/html' }

function cookieOf (r) {
    const sc = r.headers['set-cookie']
    return Array.isArray(sc) ? sc[0] : sc
}

function assertPageHeaders (r) {
    assert.match(r.headers['content-type'], /^text\/html; charset=utf-8/)
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(r.headers['x-frame-options'], 'DENY')
    assert.equal(r.headers['content-security-policy'],
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'")
}

// ---------------------------------------------------------------- safeNext

test('safeNext keeps same-site paths and sends everything else to /', () => {
    assert.equal(safeNext('/dashboard?x=1'), '/dashboard?x=1')
    assert.equal(safeNext('/'), '/')
    assert.equal(safeNext('/a/b#c'), '/a/b#c')
    assert.equal(safeNext('/dashboard?u=http://x'), '/dashboard?u=http://x')
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '',
        '/javascript:alert(1)', '/https://evil.com', '\\\\evil.com', '/a\\b', '/\tevil', '/x\ny', '/\x7f',
        'dashboard', '///evil.com', ' /dashboard', undefined, null, 5, ['/x']]) {
        assert.equal(safeNext(bad), '/', JSON.stringify(bad))
    }
})

// ---------------------------------------------------------------- GET login

test('GET /_auth/login?next=/dashboard → 200 form posting to /_auth/login with hidden next', async () => {
    const { guard } = await makeGuard()
    const r = await run(guard.httpMiddleware, { path: '/_auth/login', url: '/_auth/login?next=%2Fdashboard', headers: page })
    assert.equal(r.next, false)
    assert.equal(r.status, 200)
    assertPageHeaders(r)
    assert.match(r.body, /<form method="post" action="\/_auth\/login">/)
    assert.match(r.body, /<input type="hidden" name="next" value="\/dashboard">/)
    assert.match(r.body, /name="username"/)
    assert.match(r.body, /name="password"/)
    assert.match(r.body, /type="password"/)
    assert.match(r.body, /<svg/)
    assert.ok(!r.body.includes('/images/'))
    assert.match(r.body, /prefers-color-scheme: dark/)
    assert.match(r.body, /name="viewport"/)
})

test('the login form action is absolute: /_auth/login/ and a mounted httpNodeRoot post to the right place', async () => {
    const { guard } = await makeGuard()
    const slash = await run(guard.httpMiddleware, { path: '/_auth/login/', headers: page })
    assert.equal(slash.status, 200)
    assert.match(slash.body, /<form method="post" action="\/_auth\/login">/)

    const mounted = await run(guard.httpMiddleware, { path: '/_auth/login/', headers: page, baseUrl: '/nodes' })
    assert.match(mounted.body, /<form method="post" action="\/nodes\/_auth\/login">/)

    // the form shown again after a wrong password, and the logged-out link, are absolute too
    const wrong = await run(guard.httpMiddleware, post({ username: 'admin', password: 'wrong', next: '/' }, { baseUrl: '/nodes' }))
    assert.equal(wrong.status, 401)
    assert.match(wrong.body, /<form method="post" action="\/nodes\/_auth\/login">/)
    const out = await run(guard.httpMiddleware, { path: '/_auth/logout/', headers: page, baseUrl: '/nodes' })
    assert.match(out.body, /<a href="\/nodes\/_auth\/login">Log in again<\/a>/)

    // the POST itself works at /_auth/login/
    const ok = await run(guard.httpMiddleware, { ...post({ username: 'admin', password: 'editor-pass', next: '/dashboard' }), path: '/_auth/login/' })
    assert.equal(ok.status, 302)
    assert.equal(ok.headers.location, '/dashboard')
})

test('GET login HTML-escapes next and refuses unsafe next values', async () => {
    const { guard } = await makeGuard()
    const evil = '/x"><script>alert(1)</script>&'
    const r = await run(guard.httpMiddleware, { path: '/_auth/login', url: '/_auth/login?next=' + encodeURIComponent(evil) })
    assert.equal(r.status, 200)
    assert.ok(!r.body.includes('<script>alert'), 'not raw')
    assert.match(r.body, /value="\/x&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;&amp;"/)

    const o = await run(guard.httpMiddleware, { path: '/_auth/login', url: '/_auth/login?next=' + encodeURIComponent('//evil.com') })
    assert.match(o.body, /name="next" value="\/"/)
    const none = await run(guard.httpMiddleware, { path: '/_auth/login', url: '/_auth/login' })
    assert.match(none.body, /name="next" value="\/"/)
})

test('renderLogin escapes the error text too', () => {
    const html = pages.renderLogin({ next: '/', error: '<b>&"' })
    assert.ok(html.includes('&lt;b&gt;&amp;&quot;'))
    assert.ok(!html.includes('<b>&"'))
})

// ---------------------------------------------------------------- POST login

test('POST good editor creds → 302 to next with the nr_auth cookie, which then opens the URL', async () => {
    const { guard } = await makeGuard()
    const r = await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next: '/dashboard?x=1' }))
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/dashboard?x=1')
    assert.equal(r.headers['cache-control'], 'no-store')
    const c = cookieOf(r)
    assert.match(c, /^nr_auth=[^;]+; /)
    const parts = c.split('; ')
    for (const attr of ['Max-Age=604800', 'Path=/', 'HttpOnly', 'SameSite=Lax']) assert.ok(parts.includes(attr), attr)
    assert.ok(!parts.includes('Secure'))

    const token = c.split(';')[0]
    const ok = await run(guard.httpMiddleware, { path: '/dashboard', headers: { ...page, Cookie: token } })
    assert.equal(ok.next, true)
})

test('POST good viewer creds → cookie for the viewer account with exp now + 7 days', async () => {
    const { guard, store } = await makeGuard()
    const r = await run(guard.httpMiddleware, post({ username: 'class', password: 'viewer-pass', next: '/dashboard' }))
    assert.equal(r.status, 302)
    const token = cookieOf(r).split(';')[0].slice('nr_auth='.length)
    const p = session.verify(token, store.data.secret, T0)
    assert.equal(p.account, 'viewer')
    assert.equal(p.exp, T0 + session.MAX_AGE_MS)
})

test('cookie gets Secure behind an https proxy or on a secure request', async () => {
    const { guard } = await makeGuard()
    const creds = { username: 'admin', password: 'editor-pass', next: '/' }
    const a = await run(guard.httpMiddleware, post(creds, { headers: { 'X-Forwarded-Proto': 'https' } }))
    assert.ok(cookieOf(a).split('; ').includes('Secure'))
    const b = await run(guard.httpMiddleware, post(creds, { extra: { secure: true } }))
    assert.ok(cookieOf(b).split('; ').includes('Secure'))
    const c = await run(guard.httpMiddleware, post(creds, { headers: { 'X-Forwarded-Proto': 'http' } }))
    assert.ok(!cookieOf(c).split('; ').includes('Secure'))
})

test('POST redirect: unsafe next → /, and a safe baseUrl is prefixed', async () => {
    const { guard } = await makeGuard()
    const creds = { username: 'admin', password: 'editor-pass' }
    for (const next of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '']) {
        const r = await run(guard.httpMiddleware, post({ ...creds, next }))
        assert.equal(r.headers.location, '/', next)
    }
    const based = await run(guard.httpMiddleware, post({ ...creds, next: '/dashboard' }, { baseUrl: '/api' }))
    assert.equal(based.headers.location, '/api/dashboard')
    const badBase = await run(guard.httpMiddleware, post({ ...creds, next: '/dashboard' }, { baseUrl: '//evil.com' }))
    assert.equal(badBase.headers.location, '/dashboard')
})

test('under a mount, the login redirect carries a mount-relative next that round-trips', async () => {
    const { guard } = await makeGuard()
    const r = await run(guard.httpMiddleware, { path: '/dashboard', url: '/dashboard?p=1', baseUrl: '/api', headers: page })
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/api/_auth/login?next=%2Fdashboard%3Fp%3D1')
    const l = await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next: '/dashboard?p=1' }, { baseUrl: '/api' }))
    assert.equal(l.headers.location, '/api/dashboard?p=1')
})

test('POST success calls limiter.succeed(ip)', async () => {
    const calls = []
    const spy = { check: () => ({ blocked: false, retryAfter: 0 }), fail: () => calls.push('fail'), succeed: ip => calls.push('succeed ' + ip) }
    const { guard } = await makeGuard({ limiter: spy })
    await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next: '/' }, { ip: '10.3.3.3' }))
    assert.deepEqual(calls, ['succeed 10.3.3.3'])
})

test('POST bad creds → 401 page "Wrong username or password", delayed, counted globally; editor username also on the editor limiter', async () => {
    const calls = []
    const editorCalls = []
    const spy = { check: () => ({ blocked: false, retryAfter: 0 }), fail: (ip, o) => calls.push([ip, o]), succeed () {} }
    const editorSpy = { check: () => ({ blocked: false, retryAfter: 0 }), fail: (ip, o) => editorCalls.push([ip, o]), succeed () {} }
    const { guard, sleeps } = await makeGuard({ limiter: spy, editorLimiter: editorSpy, failDelayMs: 25 })
    for (const username of ['admin', 'class', 'nobody']) {
        const r = await run(guard.httpMiddleware, post({ username, password: 'wrong', next: '/dashboard' }))
        assert.equal(r.status, 401)
        assertPageHeaders(r)
        assert.match(r.body, /Wrong username or password/)
        assert.match(r.body, /name="next" value="\/dashboard"/)
        assert.equal(r.headers['set-cookie'], undefined)
        assert.equal(r.headers['www-authenticate'], undefined)
    }
    assert.deepEqual(calls, [['10.0.0.1', { global: true }], ['10.0.0.1', { global: true }], ['10.0.0.1', { global: true }]])
    assert.deepEqual(editorCalls, [['10.0.0.1', { global: true }]], 'only the editor username reaches the editor limiter')
    assert.deepEqual(sleeps, [25, 25, 25])
    const empty = await run(guard.httpMiddleware, post({}))
    assert.equal(empty.status, 401)
})

test('blocked → 429 page "Too many failed logins. Try again in N minutes." with Retry-After', async () => {
    const spy = { check: () => ({ blocked: true, retryAfter: 840 }), fail () { throw new Error('no') }, succeed () {} }
    const { guard } = await makeGuard({ limiter: spy })
    const r = await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next: '/' }))
    assert.equal(r.status, 429)
    assertPageHeaders(r)
    assert.equal(r.headers['retry-after'], '840')
    assert.match(r.body, /Too many failed logins\. Try again in 14 minutes\./)

    // real limiter: three failures, then even the right password gets 429
    const { guard: g } = await makeGuard()
    for (let i = 0; i < 3; i++) assert.equal((await run(g.httpMiddleware, post({ username: 'admin', password: 'x' }))).status, 401)
    const b = await run(g.httpMiddleware, post({ username: 'admin', password: 'editor-pass' }))
    assert.equal(b.status, 429)
    assert.match(b.body, /Try again in 1 minute\./)
})

test('parallel form posts from one IP: at most maxFails reach bcrypt', async () => {
    const { guard } = await makeGuard({ editor: null })
    const original = bcrypt.compare
    let compares = 0
    bcrypt.compare = async (...args) => {
        compares++
        await new Promise(resolve => setTimeout(resolve, 5))
        return original(...args)
    }
    try {
        const results = await Promise.all(Array.from({ length: 20 }, () =>
            run(guard.httpMiddleware, post({ username: 'class', password: 'wrong-pass' }, { ip: '10.6.6.6' }))))
        assert.ok(compares <= 3, `compares: ${compares}`)
        assert.equal(results.filter(r => r.status === 401).length, compares)
        assert.equal(results.filter(r => r.status === 429).length, 20 - compares)
    } finally {
        bcrypt.compare = original
    }
})

test('Origin not matching Host → 403; matching or absent is fine', async () => {
    const { guard } = await makeGuard()
    const creds = { username: 'admin', password: 'editor-pass', next: '/' }
    for (const origin of ['https://evil.com', 'null', 'not a url', 'https://app.example.com.evil.com', 'https://app.example.com:8443']) {
        const r = await run(guard.httpMiddleware, post(creds, { headers: { Origin: origin } }))
        assert.equal(r.status, 403, origin)
        assert.equal(r.headers['set-cookie'], undefined)
    }
    const same = await run(guard.httpMiddleware, post(creds, { headers: { Origin: 'https://app.example.com' } }))
    assert.equal(same.status, 302)
    const none = await run(guard.httpMiddleware, post(creds))
    assert.equal(none.status, 302)
})

test('body over 4 KB → 413; Content-Length over 4 KB → 413 without reading', async () => {
    const { guard } = await makeGuard()
    const big = form({ username: 'admin', password: 'x'.repeat(5000) })
    const r = await run(guard.httpMiddleware, post(big))
    assert.equal(r.status, 413)
    const chunked = await run(guard.httpMiddleware, post(['username=admin&password=', 'y'.repeat(3000), 'y'.repeat(3000)]))
    assert.equal(chunked.status, 413)
    const declared = await run(guard.httpMiddleware, post(form({ username: 'admin', password: 'editor-pass' }), { headers: { 'Content-Length': '9999' } }))
    assert.equal(declared.status, 413)
    const exact = 'username=admin&password=editor-pass&next=/&pad=' + 'p'.repeat(4096 - 47)
    assert.equal(Buffer.byteLength(exact), 4096)
    assert.equal((await run(guard.httpMiddleware, post(exact))).status, 302)
})

test('only urlencoded bodies are accepted → 415 otherwise', async () => {
    const { guard } = await makeGuard()
    for (const type of ['application/json', 'text/plain', 'multipart/form-data; boundary=x', undefined]) {
        const opts = post(JSON.stringify({ username: 'admin', password: 'editor-pass' }))
        if (type === undefined) delete opts.headers['Content-Type']
        else opts.headers['Content-Type'] = type
        assert.equal((await run(guard.httpMiddleware, opts)).status, 415, String(type))
    }
    const charset = post({ username: 'admin', password: 'editor-pass' }, { headers: { 'Content-Type': FORM + '; charset=UTF-8' } })
    assert.equal((await run(guard.httpMiddleware, charset)).status, 302)
})

test('an already-parsed req.body is used instead of the stream', async () => {
    const { guard } = await makeGuard()
    const r = await run(guard.httpMiddleware, post('', { extra: { body: { username: 'admin', password: 'editor-pass', next: '/dashboard' }, _body: true } }))
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/dashboard')
    const arr = await run(guard.httpMiddleware, post('', { extra: { body: { username: ['admin'], password: ['editor-pass'] }, _body: true } }))
    assert.equal(arr.status, 401)
})

// ---------------------------------------------------------------- logout + routing

test('GET /_auth/logout clears the cookie and shows the logged-out page', async () => {
    const { guard } = await makeGuard()
    const r = await run(guard.httpMiddleware, { path: '/_auth/logout', headers: page })
    assert.equal(r.status, 200)
    assertPageHeaders(r)
    const parts = cookieOf(r).split('; ')
    assert.equal(parts[0], 'nr_auth=')
    for (const attr of ['Max-Age=0', 'Path=/', 'HttpOnly', 'SameSite=Lax']) assert.ok(parts.includes(attr), attr)
    assert.match(r.body, /You are logged out/)
    assert.match(r.body, /<a href="\/_auth\/login">Log in again<\/a>/)
    assert.match(r.body, /<svg/)
    assert.ok(!r.body.includes('/images/'))
    const s = await run(guard.httpMiddleware, { path: '/_auth/logout', headers: { 'X-Forwarded-Proto': 'https' } })
    assert.ok(cookieOf(s).split('; ').includes('Secure'))
})

test('login and logout work while protection is off; other /_auth paths → 404; wrong method → 405', async () => {
    const { guard } = await makeGuard({ enabled: false })
    assert.equal((await run(guard.httpMiddleware, { path: '/_auth/login' })).status, 200)
    assert.equal((await run(guard.httpMiddleware, { path: '/_auth/logout' })).status, 200)
    assert.equal((await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass' }))).status, 302)
    for (const path of ['/_auth', '/_auth/', '/_auth/other', '/_auth/login/x']) {
        const r = await run(guard.httpMiddleware, { path })
        assert.equal(r.status, 404, path)
    }
    const put = await run(guard.httpMiddleware, { method: 'PUT', path: '/_auth/login' })
    assert.equal(put.status, 405)
    assert.equal(put.headers.allow, 'GET, HEAD, POST')
    const postOut = await run(guard.httpMiddleware, { method: 'POST', path: '/_auth/logout' })
    assert.equal(postOut.status, 405)
    assert.equal(postOut.headers.allow, 'GET, HEAD')
})

test('/_auth routes before load → 503 starting page', async () => {
    const { guard } = await makeGuard({ load: false })
    const r = await run(guard.httpMiddleware, { path: '/_auth/login' })
    assert.equal(r.status, 503)
})

test('static middleware still passes /_auth through', async () => {
    const { guard } = await makeGuard()
    assert.equal((await run(guard.staticMiddleware, { path: '/_auth/login' })).next, true)
})

test('renderLoggedOut and renderLogin are self-contained pages', () => {
    for (const html of [pages.renderLoggedOut(), pages.renderLogin({ next: '/' })]) {
        assert.match(html, /^<!doctype html>/)
        assert.ok(!/<script/i.test(html))
        assert.ok(!/<link /i.test(html))
    }
})

// ---------------------------------------------------------------- fix round 1

test('safeNext percent-encodes characters outside printable ASCII, keeping existing escapes', () => {
    assert.equal(safeNext('/日'), '/%E6%97%A5')
    assert.equal(safeNext('/é?q=ü'), '/%C3%A9?q=%C3%BC')
    assert.equal(safeNext('/a b'), '/a%20b')
    assert.equal(safeNext('/a%20b%2F'), '/a%20b%2F')
    assert.equal(safeNext('/\uD800'), '/', 'lone surrogate')
    assert.equal(safeNext('/\u00a0x'), '/%C2%A0x')
})

test('non-ASCII next → 302 with an ASCII Location and the cookie, never a 500', async () => {
    for (const [next, location] of [['/日', '/%E6%97%A5'], ['/é', '/%C3%A9']]) {
        const { guard } = await makeGuard()
        const r = await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next }))
        assert.equal(r.status, 302, next)
        assert.equal(r.headers.location, location)
        assert.match(cookieOf(r), /^nr_auth=/)
        const l = await run(guard.httpMiddleware, { path: '/_auth/login', url: '/_auth/login?next=' + encodeURIComponent(next) })
        assert.equal(l.status, 200)
        assert.ok(l.body.includes(`name="next" value="${location}"`))
    }
})

test('a header error on the success path never leaves a cookie on the error reply', async () => {
    const { guard } = await makeGuard()
    // a mount path Node would refuse in a header is ignored, not sent
    const r = await run(guard.httpMiddleware, post({ username: 'admin', password: 'editor-pass', next: '/x' }, { baseUrl: '/b\u0100' }))
    assert.equal(r.status, 302)
    assert.equal(r.headers.location, '/x')

    // if writing Location still fails, the 500 carries no cookie
    const req = Readable.from([Buffer.from(form({ username: 'admin', password: 'editor-pass', next: '/x' }))])
    Object.assign(req, { method: 'POST', path: '/_auth/login', url: '/_auth/login', baseUrl: '', headers: { 'content-type': FORM }, socket: { remoteAddress: '10.8.8.8' } })
    const out = await new Promise(resolve => {
        const res = {
            statusCode: 200,
            headers: {},
            setHeader (k, v) {
                if (k.toLowerCase() === 'location') throw new TypeError('bad header')
                this.headers[k.toLowerCase()] = v
            },
            removeHeader (k) { delete this.headers[k.toLowerCase()] },
            end () { resolve({ status: this.statusCode, headers: this.headers }) }
        }
        guard.httpMiddleware(req, res, () => resolve({ next: true }))
    })
    assert.equal(out.status, 500)
    assert.equal(out.headers['set-cookie'], undefined)
})

test('pages inline the Node-RED icon and load nothing from /images', () => {
    for (const html of [pages.renderLogin({ next: '/' }), pages.renderLoggedOut(), pages.renderBlocked(3)]) {
        assert.match(html, /<svg[^>]*viewBox="0 0 480 480"/)
        assert.ok(!html.includes('/images/'))
        assert.ok(!/<img/i.test(html))
    }
})
