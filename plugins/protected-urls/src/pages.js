// Small self-contained HTML pages served by the protected-URL guard.

function layout (title, body) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f3f3f3; color: #333; }
main { background: #fff; padding: 32px 40px; border-radius: 8px; box-shadow: 0 2px 12px rgba(0,0,0,.08);
    max-width: 360px; text-align: center; }
h1 { font-size: 20px; margin: 0 0 8px; color: #8f0000; }
p { margin: 0; line-height: 1.5; }
@media (prefers-color-scheme: dark) {
    body { background: #1e1e1e; color: #ddd; }
    main { background: #2b2b2b; }
    h1 { color: #ff6b6b; }
}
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

function renderStarting () {
    return layout('Starting up', `<h1>Starting up</h1>
<p>This app is still starting. Please try again in a few seconds.</p>`)
}

module.exports = { renderStarting }
