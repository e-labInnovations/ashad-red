// One-off copy of all rows from Postgres (DATABASE_URL) to Turso (TURSO_DATABASE_URL).
// Values are copied verbatim (they are already JSON-encoded text).
// Usage: npm run migrate:turso

require('dotenv').config()
const pg = require('pg')
const turso = require('../tursoutil')

const TABLES = {
  eConfigs: ['appname', 'flows', 'credentials', 'packages', 'settings', 'secureLink', 'sessions', 'protection', 'contextStore'],
  eLibs: ['appname', 'type', 'path', 'meta', 'body'],
  ePrivateNodes: ['appname', 'packageName', 'data'],
  eContext: ['appname', 'scope', 'key', 'value']
}

// Copies every table that exists in the source. Tables or columns an older Postgres
// database doesn't have yet (eContext, eConfigs.contextStore) are skipped or left empty.
const copyTables = async (pool, client, log = console.log) => {
  // Refuse to copy into a non-empty target so rows are never duplicated
  for (const table of Object.keys(TABLES)) {
    const res = await client.execute(`SELECT COUNT(*) AS n FROM "${table}"`)
    if (Number(res.rows[0].n) > 0) {
      throw new Error(`Turso table "${table}" is not empty, aborting`)
    }
  }

  // Check the source up front, so nothing is copied if a query would fail halfway
  const sources = {}
  for (const table of Object.keys(TABLES)) {
    const exists = await pool.query('SELECT to_regclass($1) AS t', [`"${table}"`])
    if (exists.rows[0].t == null) continue
    const cols = await pool.query(
      'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
      [table]
    )
    sources[table] = new Set(cols.rows.map((r) => r.column_name))
  }

  for (const [table, columns] of Object.entries(TABLES)) {
    if (!sources[table]) {
      log(`${table}: 0 rows (not in source)`)
      continue
    }
    const present = columns.filter((c) => sources[table].has(c))
    const selectList = ['id', ...present].map((c) => `"${c}"`).join(', ')
    const { rows } = await pool.query(`SELECT ${selectList} FROM "${table}" ORDER BY id`)
    const colList = columns.map((c) => `"${c}"`).join(', ')
    const placeholders = columns.map(() => '?').join(', ')
    const stmts = rows.map((row) => ({
      sql: `INSERT INTO "${table}"(${colList}) VALUES(${placeholders})`,
      args: columns.map((c) => (row[c] == null ? null : row[c]))
    }))
    if (stmts.length) {
      await client.batch(stmts, 'write')
    }
    log(`${table}: copied ${stmts.length} rows`)
  }
}

const main = async () => {
  if (!process.env.DATABASE_URL || !process.env.TURSO_DATABASE_URL) {
    throw new Error('Both DATABASE_URL and TURSO_DATABASE_URL must be set')
  }

  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  })
  const client = turso.init()
  await turso.createTable()

  try {
    await copyTables(pool, client)
  } finally {
    await pool.end()
    client.close()
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Migration failed:', err.message)
    process.exit(1)
  })
}

module.exports = { copyTables, TABLES }
