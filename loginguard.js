// Slows down password guessing on the editor login (POST <httpAdminRoot>/auth/token).
// The protected-URL logins (/_auth/login, Basic headers, sockets) use their own limiter
// with the same settings, so classmates mistyping the viewer password can't lock you
// out of the editor. A protected-URL failure with the editor's username also counts
// on the editor's limiter, so the editor password can't be guessed that way either.
//
// - Every failed login waits LOGIN_FAIL_DELAY ms before the reply.
// - An IP with LOGIN_MAX_FAILS failures in LOGIN_LOCK_MINUTES is blocked for LOGIN_LOCK_MINUTES.
// - If all IPs together fail LOGIN_MAX_TOTAL_FAILS times in that window, every login is
//   blocked until it passes. This stops guessing spread over many IPs, at the cost of
//   locking you out of the editor for a while during an attack. Flows keep running.
//
// Disable: LOGIN_GUARD=false (turns off both limiters)

const crypto = require('crypto')

const num = (name, def) => parseFloat(process.env[name]) || def
const MAX_FAILS = num('LOGIN_MAX_FAILS', 5)
const MAX_TOTAL_FAILS = num('LOGIN_MAX_TOTAL_FAILS', 50)
const LOCK_MS = num('LOGIN_LOCK_MINUTES', 15) * 60 * 1000
const FAIL_DELAY_MS = num('LOGIN_FAIL_DELAY', 1000)

// Failure counter. One instance for the editor login, one for the protected-URL logins.
// - fail(ip, { global }) records a failure for that IP; global:true also counts it
//   toward the all-IPs total. Use global:false for logins where the username is
//   not a secret target (so spraying can't lock the editor out).
// - succeed(ip) forgets that IP's failures. The global lock is only judged in check().
const createLimiter = ({ maxFails, maxTotalFails, lockMs }) => {
  const fails = new Map() // ip -> timestamps of recent failures
  let allFails = []        // timestamps of recent global failures from any IP

  const recent = (times, now) => times.filter(t => now - t < lockMs)
  const retryAfter = (times, now) => Math.max(1, Math.ceil((times[0] + lockMs - now) / 1000))

  return {
    maxFails,

    // pending: attempts from this IP still being checked, counted as if they had failed
    check (ip, now = Date.now(), pending = 0) {
      const ipFails = recent(fails.get(ip) || [], now)
      allFails = recent(allFails, now)
      if (ipFails.length + pending >= maxFails) {
        return { blocked: true, retryAfter: ipFails.length ? retryAfter(ipFails, now) : Math.ceil(lockMs / 1000) }
      }
      return allFails.length >= maxTotalFails
        ? { blocked: true, retryAfter: retryAfter(allFails, now) }
        : { blocked: false, retryAfter: 0 }
    },

    fail (ip, { global = true } = {}, now = Date.now()) {
      const ipFails = recent(fails.get(ip) || [], now)
      ipFails.push(now)
      fails.set(ip, ipFails)
      if (ipFails.length === maxFails) console.warn('Login guard: blocking ' + ip + ' after ' + maxFails + ' failed logins')
      if (global) {
        allFails = recent(allFails, now)
        allFails.push(now)
        if (allFails.length === maxTotalFails) console.warn('Login guard: blocking all logins after ' + maxTotalFails + ' failed logins')
      }
      // Drop IPs whose failures have all expired, so the map doesn't grow forever
      if (fails.size > 1000) {
        for (const [k, v] of fails) if (!recent(v, now).length) fails.delete(k)
      }
    },

    succeed (ip) {
      fails.delete(ip)
    }
  }
}

const disabled = process.env.LOGIN_GUARD === 'false'
const noLimit = () => ({ check: () => ({ blocked: false, retryAfter: 0 }), fail () {}, succeed () {} })
const fromEnv = () => disabled
  ? noLimit()
  : createLimiter({ maxFails: MAX_FAILS, maxTotalFails: MAX_TOTAL_FAILS, lockMs: LOCK_MS })
const limiter = fromEnv()          // the editor login
const protectedLimiter = fromEnv() // the protected-URL logins

// The client address for rate limiting.
// X-Forwarded-For is a list that each proxy appends to, so its first entries are
// whatever the client sent and can be faked. Only the right-most entry was added by
// the proxy in front of us. On Render (RENDER is set on every service) the edge also
// sends True-Client-IP / CF-Connecting-IP with the real address, so those come first.
const header = (req, name) => {
  const v = req.headers[name]
  return typeof v === 'string' ? v.trim() : ''
}
const lastForwarded = req => {
  const list = header(req, 'x-forwarded-for').split(',').map(s => s.trim()).filter(Boolean)
  return list.length ? list[list.length - 1] : ''
}
const clientIp = req => {
  const socketIp = String((req.socket && req.socket.remoteAddress) || '').trim()
  if (process.env.RENDER) {
    return header(req, 'true-client-ip') || header(req, 'cf-connecting-ip') || lastForwarded(req) || socketIp
  }
  return lastForwarded(req) || socketIp
}

const middleware = (req, res, next) => {
  if (req.method !== 'POST' || req.path !== '/auth/token') return next()

  const ip = clientIp(req)
  const status = limiter.check(ip)
  if (status.blocked) {
    res.set('Retry-After', String(status.retryAfter))
    return res.status(429).json({ error: 'too_many_attempts', message: 'Too many failed logins. Try again later.' })
  }

  // Look at the reply: a 4xx means the username or password was wrong.
  // Hook res.end, since the OAuth token handler writes its reply with it directly.
  const end = res.end
  res.end = function (...args) {
    if (res.statusCode >= 400 && res.statusCode < 500) {
      limiter.fail(ip, { global: true })
      setTimeout(() => end.apply(res, args), FAIL_DELAY_MS)
      return res
    }
    if (res.statusCode < 300) limiter.succeed(ip)
    return end.apply(res, args)
  }
  next()
}

// Compares two strings in constant time, so response timing doesn't leak the password
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest()
  const hb = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(ha, hb)
}

module.exports = {
  middleware: disabled ? null : middleware,
  safeEqual,
  createLimiter,
  limiter,
  protectedLimiter,
  clientIp,
  FAIL_DELAY_MS
}
