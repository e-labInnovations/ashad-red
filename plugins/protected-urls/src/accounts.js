// Accounts for protected URLs: the editor and viewer logins, the session cookie
// check, and rate-limited credential checks that count attempts still running.
const bcrypt = require('bcryptjs')
const session = require('./session')
const loginGuard = require('../../../loginguard')

// getConfig() returns the guard's current config ({ viewer, secret, ... }) and is
// only called once the config is loaded. limiter is the protected-URL limiter;
// editorLimiter is the editor login's (see attempt).
function createAccounts ({ editorAccount, getConfig, limiter, editorLimiter, now }) {
    const inFlight = new Map() // ip -> credential checks still running

    function currentEditor () {
        const e = editorAccount()
        return e && typeof e.username === 'string' && e.username && typeof e.password === 'string' && e.password
            ? e
            : null
    }

    // Only 'editor' and 'viewer' have a fingerprint; any other account name gets null.
    function fingerprintFor (account) {
        const config = getConfig()
        if (account === 'editor') {
            const e = currentEditor()
            return e ? session.fingerprint(e.username + ':' + e.password, config.secret) : null
        }
        if (account === 'viewer') {
            return config.viewer ? session.fingerprint(config.viewer.passwordHash, config.secret) : null
        }
        return null
    }

    // The account ('editor' / 'viewer') of the first valid nr_auth cookie, else null.
    function cookieAccount (headers) {
        const header = headers.cookie
        if (typeof header !== 'string') return null
        const secret = getConfig().secret
        for (const part of header.split(';')) {
            const eq = part.indexOf('=')
            if (eq === -1 || part.slice(0, eq).trim() !== session.COOKIE_NAME) continue
            const payload = session.verify(part.slice(eq + 1).trim(), secret, now())
            if (!payload) continue
            const fp = fingerprintFor(payload.account)
            if (fp && loginGuard.safeEqual(fp, payload.fp)) return payload.account
        }
        return null
    }

    function cookieValid (headers) {
        return cookieAccount(headers) !== null
    }

    // A signed session token for the account, valid for session.MAX_AGE_MS.
    function issueToken (account) {
        const fp = fingerprintFor(account)
        if (!fp) throw new Error('protected-urls: cannot issue a session for ' + account)
        return session.sign({ account, exp: now() + session.MAX_AGE_MS, fp }, getConfig().secret)
    }

    // Returns { account, editorUser }: account is 'editor' / 'viewer' if the credentials
    // match, else null. editorUser says the username was the editor's (a failure then
    // also counts on the editor's limiter). When the viewer has the editor's username, either
    // password is accepted.
    async function checkCredentials (username, password) {
        const e = currentEditor()
        let editorUser = false
        if (e) {
            editorUser = loginGuard.safeEqual(username, e.username)
            const passOk = loginGuard.safeEqual(password, e.password)
            if (editorUser && passOk) return { account: 'editor', editorUser }
        }
        const v = getConfig().viewer
        if (v && loginGuard.safeEqual(username, v.username) && await bcrypt.compare(password, v.passwordHash)) {
            return { account: 'viewer', editorUser }
        }
        return { account: null, editorUser }
    }

    // Checks credentials under the rate limit. creds may be null (unreadable header).
    // Every failure counts on the protected-URL limiter (per IP and toward its own
    // total). A failure with the editor's username also counts toward the editor's
    // global lock, and while the editor login is blocked such attempts are refused, so
    // the editor password can't be guessed through protected URLs. Viewer typos never
    // touch the editor limiter. Attempts still running count as failures in the limit,
    // so a burst of parallel guesses can't all get through before the first one is
    // recorded. Resolves to { blocked: true, retryAfter } or { blocked: false, account }.
    async function attempt (ip, creds) {
        const pending = inFlight.get(ip) || 0
        const status = limiter.check(ip, now(), pending)
        if (status.blocked) return { blocked: true, retryAfter: status.retryAfter }
        const e = currentEditor()
        const editorUser = !!(creds && e && loginGuard.safeEqual(creds.username, e.username))
        if (editorUser) {
            const editorStatus = editorLimiter.check(ip, now(), pending)
            if (editorStatus.blocked) return { blocked: true, retryAfter: editorStatus.retryAfter }
        }
        inFlight.set(ip, pending + 1)
        try {
            const check = creds ? await checkCredentials(creds.username, creds.password) : { account: null, editorUser: false }
            if (!check.account) {
                limiter.fail(ip, { global: true }, now())
                if (check.editorUser) editorLimiter.fail(ip, { global: true }, now())
            }
            return { blocked: false, account: check.account }
        } finally {
            const left = inFlight.get(ip) - 1
            if (left > 0) inFlight.set(ip, left)
            else inFlight.delete(ip)
        }
    }

    return { currentEditor, cookieAccount, cookieValid, fingerprintFor, issueToken, attempt }
}

module.exports = { createAccounts }
