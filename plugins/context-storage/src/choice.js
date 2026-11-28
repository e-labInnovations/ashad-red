// The default store picked in the editor tab: saved in the eConfigs `contextStore`
// column when there is a database, otherwise in a 0600 JSON file written atomically.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const VALID = ['memory', 'db']
const isValid = value => VALID.includes(value)

// CONTEXT_STORAGE as a store name ('memory' or 'db', any case, spaces trimmed), else null.
function fromEnv (value) {
    const name = typeof value === 'string' ? value.trim().toLowerCase() : value
    return isValid(name) ? name : null
}

function createChoice ({ db, appName, filePath }) {
    async function load () {
        if (db) {
            const row = await db.loadConfig(appName)
            const value = row && row.contextStore
            return isValid(value) ? value : null
        }
        let text
        try {
            text = await fs.promises.readFile(filePath, 'utf8')
        } catch (err) {
            if (err.code === 'ENOENT') return null
            throw err
        }
        let data
        try {
            data = JSON.parse(text)
        } catch (err) {
            throw new Error(`Invalid JSON in ${filePath}: ${err.message}`)
        }
        const value = data && data.contextStore
        return isValid(value) ? value : null
    }

    async function save (value) {
        if (value !== null && !isValid(value)) {
            throw new TypeError(`Context store must be "memory", "db" or null, got ${JSON.stringify(value)}`)
        }
        if (db) {
            await db.saveConfig(appName, { contextStore: value })
            return
        }
        const tmp = path.join(
            path.dirname(filePath),
            `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
        )
        try {
            await fs.promises.writeFile(tmp, JSON.stringify({ contextStore: value }, null, 2), { mode: 0o600 })
            await fs.promises.rename(tmp, filePath)
        } catch (err) {
            await fs.promises.rm(tmp, { force: true })
            throw err
        }
    }

    return { load, save }
}

module.exports = { createChoice, isValid, fromEnv, VALID }
