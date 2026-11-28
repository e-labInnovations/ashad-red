const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-db-'))
const prevUrl = process.env.TURSO_DATABASE_URL
process.env.TURSO_DATABASE_URL = 'file:' + path.join(tmpDir, 'test.db')
const turso = require('../tursoutil')

const byKey = (rows) => rows.slice().sort((a, b) => (a.scope + a.key).localeCompare(b.scope + b.key))

after(() => {
  if (prevUrl === undefined) delete process.env.TURSO_DATABASE_URL
  else process.env.TURSO_DATABASE_URL = prevUrl
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('context table: save, load, upsert, delete', async () => {
  const client = turso.init()
  await turso.createTable()
  await turso.createTable()

  await turso.saveContext('app', {
    upserts: [
      { scope: 'global', key: 'a', json: '{"n":1}' },
      { scope: 'f1', key: 'b', json: '"x"' }
    ],
    deletes: [],
    deleteScopes: []
  })
  assert.deepEqual(byKey(await turso.loadContext('app')), [
    { scope: 'f1', key: 'b', value: 'x' },
    { scope: 'global', key: 'a', value: { n: 1 } }
  ])
  assert.deepEqual(await turso.loadContext('other'), [])

  await turso.saveContext('app', { upserts: [{ scope: 'global', key: 'a', json: '2' }], deletes: [], deleteScopes: [] })
  await turso.saveContext('app', { upserts: [{ scope: 'global', key: 'a', json: '3' }], deletes: [], deleteScopes: [] })
  const rows = (await turso.loadContext('app')).filter((r) => r.scope === 'global')
  assert.deepEqual(rows, [{ scope: 'global', key: 'a', value: 3 }])

  await turso.saveContext('app', { upserts: [], deletes: [{ scope: 'f1', key: 'b' }], deleteScopes: [] })
  assert.deepEqual(await turso.loadContext('app'), [{ scope: 'global', key: 'a', value: 3 }])

  await turso.saveContext('other', { upserts: [{ scope: 'global', key: 'z', json: '1' }], deletes: [], deleteScopes: [] })
  await turso.saveContext('app', { upserts: [], deletes: [], deleteScopes: ['global'] })
  assert.deepEqual(await turso.loadContext('app'), [])
  assert.equal((await turso.loadContext('other')).length, 1)
})

test('unparseable value is skipped with a warning', async () => {
  const client = turso.init()
  await client.execute({
    sql: 'INSERT INTO "eContext"(appname, scope, key, value) VALUES(?, ?, ?, ?)',
    args: [JSON.stringify('bad'), 'global', 'k', '{oops']
  })
  const warn = console.warn
  let warned = 0
  console.warn = () => { warned++ }
  try {
    assert.deepEqual(await turso.loadContext('bad'), [])
  } finally {
    console.warn = warn
  }
  assert.equal(warned, 1)
})

test('contextStore config column round-trips', async () => {
  turso.init()
  await turso.saveConfig('app', { contextStore: 'db' })
  assert.equal((await turso.loadConfig('app')).contextStore, 'db')
})
