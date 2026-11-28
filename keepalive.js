// Keeps a free-tier host (e.g. Render) awake by requesting the app's own public URL.
// The request goes out through the host's proxy, so it counts as inbound traffic.
//
// URL:      KEEP_ALIVE_URL exactly as given, else RENDER_EXTERNAL_URL (set automatically
//           by Render) + /_auth/health. That address always answers 200, even when /
//           is protected by a login (see Protected URLs in the README).
// Interval: KEEP_ALIVE_INTERVAL in minutes (default 10; Render sleeps after 15)
// Disable:  KEEP_ALIVE=false

// The URL to ping, or null when there is none
const pingUrl = (env = process.env) => {
  if (env.KEEP_ALIVE_URL) return env.KEEP_ALIVE_URL
  if (env.RENDER_EXTERNAL_URL) return env.RENDER_EXTERNAL_URL.replace(/\/+$/, '') + '/_auth/health'
  return null
}

const start = () => {
  const url = pingUrl()
  if (!url || process.env.KEEP_ALIVE === 'false') return null

  const minutes = parseFloat(process.env.KEEP_ALIVE_INTERVAL) || 10
  let failing = false

  const ping = async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      if (failing) console.log('Keep-alive ping OK again')
      failing = false
    } catch (err) {
      // Log only on the first failure in a row to avoid flooding the logs
      if (!failing) console.error('Keep-alive ping to ' + url + ' failed: ' + err.message)
      failing = true
    }
  }

  console.log('Keep-alive: pinging ' + url + ' every ' + minutes + ' min')
  const timer = setInterval(ping, minutes * 60 * 1000)
  timer.unref()
  return timer
}

exports.start = start
exports.pingUrl = pingUrl
