const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStore } = require('../plugins/protected-urls/src/store')

const config = {
    enabled: true,
    paths: ['/dashboard'],
    viewer: { username: 'v', passwordHash: 'hash' },
    secret: 's3cret'
}

function tmpFile () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'))
    return { dir, filePath: path.join(dir, '.config.protection.json') }
}

test('file: load returns null when no file', async () => {
    const { filePath } = tmpFile()
    assert.equal(await createStore({ db: null, appName: 'a', filePath }).load(), null)
})

test('file: save then load round-trips', async () => {
    const { filePath } = tmpFile()
    const store = createStore({ db: null, appName: 'a', filePath })
    await store.save(config)
    assert.deepEqual(await store.load(), config)
})

test('file: written with mode 0600 and no temp files left', async () => {
    const { dir, filePath } = tmpFile()
    await createStore({ db: null, appName: 'a', filePath }).save(config)
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(dir), ['.config.protection.json'])
})

test('file: invalid JSON rejects with an error naming the file', async () => {
    const { filePath } = tmpFile()
    fs.writeFileSync(filePath, '{nope')
    await assert.rejects(createStore({ db: null, appName: 'a', filePath }).load(), (e) => {
        assert.ok(e instanceof Error)
        assert.ok(e.message.includes(filePath))
        return true
    })
})

test('db: save writes only the protection key', async () => {
    const calls = []
    const db = { saveConfig: async (...args) => { calls.push(args) } }
    await createStore({ db, appName: 'app', filePath: 'unused' }).save(config)
    assert.deepEqual(calls, [['app', { protection: config }]])
})

test('db: load returns row.protection', async () => {
    const db = { loadConfig: async (app) => (app === 'app' ? { protection: config } : null) }
    assert.deepEqual(await createStore({ db, appName: 'app', filePath: 'unused' }).load(), config)
})

test('db: load returns null for no row or no protection', async () => {
    for (const row of [null, {}, { protection: null }]) {
        const db = { loadConfig: async () => row }
        assert.equal(await createStore({ db, appName: 'app', filePath: 'unused' }).load(), null)
    }
})
