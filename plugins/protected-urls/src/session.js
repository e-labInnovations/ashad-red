// Signed session tokens for protected URLs. Pure Node crypto, no dependencies.
const crypto = require('node:crypto')

const COOKIE_NAME = 'nr_auth'
const MAX_AGE_MS = 7 * 24 * 3600 * 1000

function hmac (data, secret) {
    return crypto.createHmac('sha256', secret).update(data).digest()
}

function fingerprint (material, secret) {
    return hmac(String(material), secret).toString('base64url').slice(0, 16)
}

function sign (payload, secret) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    return `${body}.${hmac(body, secret).toString('base64url')}`
}

function verify (token, secret, now) {
    try {
        if (typeof token !== 'string') return null
        const parts = token.split('.')
        if (parts.length !== 2) return null
        const [body, sig] = parts
        const given = Buffer.from(sig, 'base64url')
        const expected = hmac(body, secret)
        if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
        const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
        if (!p || typeof p !== 'object') return null
        if (typeof p.account !== 'string' || typeof p.fp !== 'string') return null
        if (typeof p.exp !== 'number' || !(now <= p.exp)) return null
        return { account: p.account, exp: p.exp, fp: p.fp }
    } catch {
        return null
    }
}

function newSecret () {
    return crypto.randomBytes(32).toString('base64')
}

module.exports = { COOKIE_NAME, MAX_AGE_MS, fingerprint, sign, verify, newSecret }
