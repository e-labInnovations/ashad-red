const test = require('node:test')
const assert = require('node:assert/strict')
const { pingUrl } = require('../keepalive')

test('pingUrl: RENDER_EXTERNAL_URL gets /_auth/health, which is never behind a login', () => {
    assert.equal(pingUrl({ RENDER_EXTERNAL_URL: 'https://app.onrender.com' }), 'https://app.onrender.com/_auth/health')
    assert.equal(pingUrl({ RENDER_EXTERNAL_URL: 'https://app.onrender.com/' }), 'https://app.onrender.com/_auth/health')
    assert.equal(pingUrl({ RENDER_EXTERNAL_URL: 'https://app.onrender.com//' }), 'https://app.onrender.com/_auth/health')
})

test('pingUrl: KEEP_ALIVE_URL is used exactly as given and wins', () => {
    assert.equal(pingUrl({ KEEP_ALIVE_URL: 'https://x.example/ping/', RENDER_EXTERNAL_URL: 'https://app.onrender.com' }), 'https://x.example/ping/')
    assert.equal(pingUrl({ KEEP_ALIVE_URL: 'https://x.example' }), 'https://x.example')
})

test('pingUrl: null when neither is set', () => {
    assert.equal(pingUrl({}), null)
    assert.equal(pingUrl({ KEEP_ALIVE_URL: '', RENDER_EXTERNAL_URL: '' }), null)
})
