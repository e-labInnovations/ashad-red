// Small self-contained HTML pages served by the protected-URL guard.
// No scripts, no outside resources: the Node-RED icon is inlined, so it shows even
// when / or /images is protected.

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

// Node-RED icon (public/images/node-red-icon.svg by Nick O'Leary, CC BY 3.0), metadata stripped.
const ICON = '<svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 480" aria-hidden="true">' +
    '<g transform="translate(0 -572.36)"><rect ry="56" height="448" width="448" y="588.36" x="16" fill="#8f0000"/><g transform="matrix(8.545 0 0 8.545 -786.19 -1949.8)"><path d="m104.41 321.21c0.0138-2.3846-1.905-4.2806-4.2896-4.2806h-6.243v2.9257h6.243c0.80513 0 1.4808 0.58383 1.4808 1.389v4.2422c0 0.80513-0.67566 1.5075-1.4808 1.5075h-6.243v2.8086h6.243c2.3846 0 4.2895-1.9315 4.2895-4.3162l-0.00005-1.9812c9.8659 0.14125 12.737 2.7065 15.877 5.4519 3.0241 2.6446 6.4153 5.4869 15.252 5.557l0.00046 0.97238c0.001 2.3846 1.9543 4.3803 4.3389 4.3803h6.4273v-3.0427h-6.4273c-0.80514 0-1.4135-0.53255-1.4135-1.3377v-4.2422c0-0.80513 0.60835-1.4418 1.4135-1.4418h6.4273v-2.8086h-6.4273c-2.3846 0-4.3379 1.8658-4.3389 4.2504l-0.00045 1.005c-8.351-0.0276-10.723-2.3434-13.76-4.9992-2.5914-2.2662-5.6368-4.7578-12.346-5.6642 0.0583-0.0501 0.11211-0.0987 0.16838-0.15027 1.2918-1.1846 1.9884-2.6158 2.6699-3.8516 0.68148-1.2357 1.3227-2.267 2.373-2.9879 0.85207-0.58483 2.0639-1.0208 3.926-1.1017l0.00018 0.99192c0.00043 2.3846 1.9236 4.4325 4.3083 4.4325h17.242c2.3846 0 4.3127-2.0479 4.3127-4.4325v-4.2422c0-2.3846-1.9281-4.3153-4.3127-4.3153h-17.242c-2.3846 0-4.3095 1.9306-4.3083 4.3153l0.00051 0.98395c-2.2474 0.0903-3.9508 0.6357-5.2079 1.4985-1.5245 1.0464-2.3662 2.4764-3.0762 3.7637-0.70992 1.2873-1.3108 2.4408-2.2188 3.2734-0.79034 0.72475-1.8834 1.2844-3.658 1.493zm18.468-12.356h17.242c0.80514 0 1.387 0.58455 1.387 1.3897v4.2422c0 0.80514-0.5819 1.3898-1.387 1.3898h-17.242c-0.80514 0-1.4994-0.58462-1.4994-1.3898v-4.2422c0-0.80513 0.69431-1.3897 1.4994-1.3897z" fill="#fff"/></g></g></svg>'

function renderStarting () {
    return layout('Starting up', `<h1>Starting up</h1>
<p>This app is still starting. Please try again in a few seconds.</p>`)
}

// action: where the form posts (an absolute path; 'login' if not given).
function renderLogin ({ next, error, action } = {}) {
    const target = escapeHtml(next || '/')
    const errorLine = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>\n` : ''
    return layout('Log in', `${ICON}
<h1>Log in</h1>
<p class="target">to open ${target}</p>
${errorLine}<form method="post" action="${escapeHtml(action || 'login')}">
<input type="hidden" name="next" value="${target}">
<label for="username">Username</label>
<input type="text" id="username" name="username" autocomplete="username" autocapitalize="none" required autofocus>
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required>
<button type="submit">Log in</button>
</form>`)
}

function renderLoggedOut ({ loginUrl } = {}) {
    return layout('Logged out', `${ICON}
<h1>Log out</h1>
<p>You are logged out.</p>
<p><a href="${escapeHtml(loginUrl || 'login')}">Log in again</a></p>`)
}

function renderBlocked (minutes) {
    const unit = minutes === 1 ? 'minute' : 'minutes'
    return layout('Too many attempts', `${ICON}
<h1>Too many attempts</h1>
<p>Too many failed logins. Try again in ${escapeHtml(minutes)} ${unit}.</p>`)
}

module.exports = { escapeHtml, renderStarting, renderLogin, renderLoggedOut, renderBlocked }
