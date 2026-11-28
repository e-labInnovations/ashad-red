const test = require('node:test')
const assert = require('node:assert/strict')
const { copyTables } = require('../scripts/migrate-pg-to-turso')

// A Postgres stand-in: `tables` maps a table name to its columns and rows.
function fakePool (tables) {
    const queries = []
    return {
        queries,
        query: async (sql, params) => {
            queries.push(sql)
            if (/to_regclass/.test(sql)) {
                const name = params[0].replace(/"/g, '')
                return { rows: [{ t: tables[name] ? name : null }] }
            }
            if (/information_schema/.test(sql)) {
                return { rows: tables[params[0]].columns.map(column_name => ({ column_name })) }
            }
            const name = /FROM "(\w+)"/.exec(sql)[1]
            assert.ok(tables[name], `queried missing table ${name}`)
            return { rows: tables[name].rows }
        }
    }
}

function fakeClient () {
    const batches = []
    return {
        batches,
        execute: async () => ({ rows: [{ n: 0 }] }),
        batch: async (stmts) => { batches.push(stmts) }
    }
}

test('migrate: a source without eContext is skipped, other tables are copied', async () => {
    const pool = fakePool({
        eConfigs: { columns: ['id', 'appname', 'flows'], rows: [{ id: 1, appname: 'a', flows: '[]' }] },
        eLibs: { columns: ['id'], rows: [] },
        ePrivateNodes: { columns: ['id'], rows: [] }
    })
    const client = fakeClient()
    const lines = []
    await copyTables(pool, client, l => lines.push(l))
    assert.ok(lines.includes('eContext: 0 rows (not in source)'), lines.join('\n'))
    assert.ok(lines.includes('eConfigs: copied 1 rows'))
    assert.equal(client.batches.length, 1)
    // the missing contextStore column is not selected and becomes null
    assert.ok(!pool.queries.some(q => /contextStore/.test(q)))
    assert.equal(client.batches[0][0].args[8], null)
    assert.equal(client.batches[0][0].args[0], 'a')
})

test('migrate: a non-empty target is refused before anything is copied', async () => {
    const client = fakeClient()
    client.execute = async () => ({ rows: [{ n: 2 }] })
    await assert.rejects(copyTables(fakePool({}), client, () => {}), /not empty/)
    assert.equal(client.batches.length, 0)
})
