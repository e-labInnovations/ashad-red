// Persists the protected-URL config: in the database when one is configured,
// otherwise in a 0600 JSON file written atomically (temp file + rename).
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function createStore ({ db, appName, filePath }) {
    async function load () {
        if (db) {
            const row = await db.loadConfig(appName)
            return (row && row.protection) || null
        }
        let text
        try {
            text = await fs.promises.readFile(filePath, 'utf8')
        } catch (err) {
            if (err.code === 'ENOENT') return null
            throw err
        }
        try {
            return JSON.parse(text)
        } catch (err) {
            throw new Error(`Invalid JSON in ${filePath}: ${err.message}`)
        }
    }

    async function save (config) {
        if (db) {
            await db.saveConfig(appName, { protection: config })
            return
        }
        const tmp = path.join(
            path.dirname(filePath),
            `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        )
        try {
            await fs.promises.writeFile(tmp, JSON.stringify(config, null, 2), { mode: 0o600 })
            await fs.promises.rename(tmp, filePath)
        } catch (err) {
            await fs.promises.rm(tmp, { force: true })
            throw err
        }
    }

    return { load, save }
}

module.exports = { createStore }
