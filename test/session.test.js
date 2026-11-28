const test = require('node:test')
const assert = require('node:assert/strict')
const {
    COOKIE_NAME, MAX_AGE_MS, fingerprint, sign, verify, newSecret
} = require('../plugins/protected-urls/src/session')

const secret = 'test-secret'
const now = 1_000_000
const payload = { account: 'viewer', exp: now + 1000, fp: 'abc123' }

test('constants', () => {
    assert.equal(COOKIE_NAME, 'nr_auth')
    assert.equal(MAX_AGE_MS, 7 * 24 * 3600 * 1000)
})

test('sign then verify round-trips the payload', () => {
    assert.deepEqual(verify(sign(payload, secret), secret, now), payload)
})

test('tampered payload is rejected', () => {
    const [, sig] = sign(payload, secret).split('.')
    const forged = Buffer.from(JSON.stringify({ ...payload, account: 'editor' })).toString('base64url')
    assert.equal(verify(`${forged}.${sig}`, secret, now), null)
})

test('wrong secret is rejected', () => {
    assert.equal(verify(sign(payload, secret), 'other', now), null)
})

test('expired token is rejected', () => {
    assert.equal(verify(sign(payload, secret), secret, payload.exp + 1), null)
})

test('garbage never throws and returns null', () => {
    for (const g of ['', 'a.b', '..', 'a', 'a.b.c', undefined, null, 42, {}]) {
        assert.equal(verify(g, secret, now), null)
    }
})

test('validly signed but malformed payloads are rejected', () => {
    const forge = obj => {
        const body = Buffer.from(JSON.stringify(obj)).toString('base64url')
        const sig = require('node:crypto').createHmac('sha256', secret).update(body).digest('base64url')
        return `${body}.${sig}`
    }
    assert.equal(verify(forge({ exp: now + 1, fp: 'x' }), secret, now), null)
    assert.equal(verify(forge({ account: 'viewer', fp: 'x' }), secret, now), null)
    assert.equal(verify(forge({ account: 'viewer', exp: now + 1 }), secret, now), null)
    assert.equal(verify(forge({ account: 'viewer', exp: String(now + 1), fp: 'x' }), secret, now), null)
    assert.equal(verify(forge(null), secret, now), null)
})

test('fingerprint differs by material and is 16 chars', () => {
    assert.notEqual(fingerprint('x', secret), fingerprint('y', secret))
    assert.equal(fingerprint('x', secret).length, 16)
    assert.equal(fingerprint('x', secret), fingerprint('x', secret))
})

test('newSecret is 32 random bytes base64', () => {
    const s = newSecret()
    assert.equal(Buffer.from(s, 'base64').length, 32)
    assert.notEqual(s, newSecret())
})
