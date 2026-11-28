const test = require('node:test')
const assert = require('node:assert/strict')

// Set before requiring: loginguard reads its env vars at load time
process.env.LOGIN_MAX_FAILS = '2'
process.env.LOGIN_FAIL_DELAY = '1'
delete process.env.LOGIN_GUARD
const { createLimiter, clientIp, FAIL_DELAY_MS, middleware, limiter } = require('../loginguard')

const make = () => createLimiter({ maxFails: 2, maxTotalFails: 3, lockMs: 1000 })

test('an IP is blocked after maxFails, others are not', () => {
    const l = make()
    l.fail('a', { global: true })
    assert.equal(l.check('a').blocked, false)
    l.fail('a', { global: true })
    assert.equal(l.check('a').blocked, true)
    assert.equal(l.check('b').blocked, false)
})

test('global threshold blocks everyone', () => {
    const l = make()
    l.fail('a', { global: true })
    l.fail('a', { global: true })
    assert.equal(l.check('b').blocked, false)
    l.fail('c', { global: true })
    assert.equal(l.check('b').blocked, true)
})

test('non-global failures never count toward the global lock', () => {
    const l = make()
    for (const ip of ['x', 'y', 'z']) l.fail(ip, { global: false })
    assert.equal(l.check('e').blocked, false)
    // but they do count for the IP itself
    l.fail('x', { global: false })
    assert.equal(l.check('x').blocked, true)
})

test('succeed clears the IP; global lock still applies in check', () => {
    const l = make()
    l.fail('a', { global: true })
    l.fail('a', { global: true })
    assert.equal(l.check('a').blocked, true)
    l.succeed('a')
    assert.equal(l.check('a').blocked, false)

    const g = make()
    g.fail('a', { global: true })
    g.fail('a', { global: true })
    g.fail('c', { global: true })
    g.succeed('a')
    assert.equal(g.check('a').blocked, true) // blocked by the global lock
})

test('locks expire after lockMs', () => {
    const l = make()
    const t0 = 1000000
    l.fail('a', { global: true }, t0)
    l.fail('a', { global: true }, t0)
    assert.equal(l.check('a', t0 + 999).blocked, true)
    assert.equal(l.check('a', t0 + 1000).blocked, false)
})

test('retryAfter is whole seconds >= 1 when blocked', () => {
    const l = make()
    const t0 = 5000
    l.fail('a', { global: false }, t0)
    l.fail('a', { global: false }, t0)
    const r = l.check('a', t0 + 400)
    assert.equal(r.blocked, true)
    assert.equal(r.retryAfter, 1)
    assert.ok(Number.isInteger(r.retryAfter))
    assert.equal(l.check('a', t0 + 999).retryAfter, 1)
})

test('clientIp prefers the first X-Forwarded-For entry', () => {
    assert.equal(clientIp({ headers: { 'x-forwarded-for': ' 1.2.3.4 , 5.6.7.8' }, socket: { remoteAddress: '9.9.9.9' } }), '1.2.3.4')
    assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '9.9.9.9' } }), '9.9.9.9')
})

test('FAIL_DELAY_MS comes from LOGIN_FAIL_DELAY', () => {
    assert.equal(FAIL_DELAY_MS, 1)
})

test('editor middleware returns 429 after maxFails failed token POSTs', async () => {
    const ip = '7.7.7.7'
    const mk = () => {
        const res = {
            statusCode: 401, headers: {}, body: null, ended: null,
            set(k, v) { this.headers[k] = v },
            status(c) { this.statusCode = c; return this },
            json(b) { this.body = b; return this },
            end() { this.ended(); return this }
        }
        res.done = new Promise(r => { res.ended = r })
        return res
    }
    const req = { method: 'POST', path: '/auth/token', headers: { 'x-forwarded-for': ip }, socket: {} }

    for (let i = 0; i < 2; i++) {
        const res = mk()
        let called = false
        middleware(req, res, () => { called = true })
        assert.ok(called)
        res.end() // 401 from the token handler
        await res.done
    }
    const res = mk()
    let called = false
    middleware(req, res, () => { called = true })
    assert.equal(called, false)
    assert.equal(res.statusCode, 429)
    assert.ok(Number(res.headers['Retry-After']) >= 1)
    assert.equal(limiter.check(ip).blocked, true)
})
