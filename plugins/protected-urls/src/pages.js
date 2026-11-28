// Small self-contained HTML pages served by the protected-URL guard.
// No scripts, no external styles: the only outside resource is the Node-RED icon.

function escapeHtml (value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

function layout (title, body) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
:root { --bg: #f3f3f3; --card: #fff; --text: #333; --muted: #666; --accent: #8f0000;
    --border: #ccc; --field: #fff; --error-bg: #fdecea; --error: #a00; }
@media (prefers-color-scheme: dark) {
    :root { --bg: #1e1e1e; --card: #2b2b2b; --text: #ddd; --muted: #aaa; --accent: #ff6b6b;
        --border: #555; --field: #1e1e1e; --error-bg: #4a1f1f; --error: #ffb4b4; }
}
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    padding: 16px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); }
main { background: var(--card); padding: 32px; border-radius: 8px; box-shadow: 0 2px 12px rgba(0,0,0,.12);
    width: 100%; max-width: 360px; text-align: center; }
.icon { width: 56px; height: 56px; margin: 0 auto 12px; display: block; }
h1 { font-size: 20px; margin: 0 0 8px; color: var(--accent); }
p { margin: 0 0 12px; line-height: 1.5; }
.target { color: var(--muted); font-size: 14px; word-break: break-all; }
form { text-align: left; margin-top: 16px; }
label { display: block; font-size: 14px; margin: 12px 0 4px; }
input[type=text], input[type=password] { width: 100%; padding: 10px; font-size: 16px; border-radius: 4px;
    border: 1px solid var(--border); background: var(--field); color: var(--text); }
button { width: 100%; margin-top: 20px; padding: 10px; font-size: 16px; border: 0; border-radius: 4px;
    background: var(--accent); color: #fff; cursor: pointer; }
@media (prefers-color-scheme: dark) { button { color: #1e1e1e; } }
.error { background: var(--error-bg); color: var(--error); padding: 8px 10px; border-radius: 4px; font-size: 14px; }
a { color: var(--accent); }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`
}

const ICON = '<img class="icon" src="/images/node-red-icon.svg" alt="">'

function renderStarting () {
    return layout('Starting up', `<h1>Starting up</h1>
<p>This app is still starting. Please try again in a few seconds.</p>`)
}

function renderLogin ({ next, error } = {}) {
    const target = escapeHtml(next || '/')
    const errorLine = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>\n` : ''
    return layout('Log in', `${ICON}
<h1>Log in</h1>
<p class="target">to open ${target}</p>
${errorLine}<form method="post" action="login">
<input type="hidden" name="next" value="${target}">
<label for="username">Username</label>
<input type="text" id="username" name="username" autocomplete="username" autocapitalize="none" required autofocus>
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required>
<button type="submit">Log in</button>
</form>`)
}

function renderLoggedOut () {
    return layout('Logged out', `${ICON}
<h1>Log out</h1>
<p>You are logged out.</p>
<p><a href="login">Log in again</a></p>`)
}

function renderBlocked (minutes) {
    const unit = minutes === 1 ? 'minute' : 'minutes'
    return layout('Too many attempts', `${ICON}
<h1>Too many attempts</h1>
<p>Too many failed logins. Try again in ${escapeHtml(minutes)} ${unit}.</p>`)
}

module.exports = { escapeHtml, renderStarting, renderLogin, renderLoggedOut, renderBlocked }
