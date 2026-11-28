// Pure path helpers for protected URLs. No dependencies.

function normalizePattern (p) {
    let s = String(p).trim()
    if (s.endsWith('/*')) s = s.slice(0, -2)
    if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
    return s === '' && String(p).trim().startsWith('/') ? '/' : s
}

function validatePatterns (list) {
    const patterns = []
    const errors = []
    list.forEach((raw, index) => {
        const p = normalizePattern(raw)
        let message = null
        if (p === '') message = 'Cannot be empty'
        else if (!p.startsWith('/')) message = 'Must start with /'
        else if (/\s/.test(p)) message = 'No spaces allowed'
        else if (patterns.includes(p)) message = 'Already in the list'
        if (message) errors.push({ index, message })
        else patterns.push(p)
    })
    return { patterns, errors }
}

function cleanRequestPath (raw) {
    let s = String(raw)
    const q = s.search(/[?#]/)
    if (q !== -1) s = s.slice(0, q)
    try {
        s = decodeURIComponent(s)
    } catch (e) {
        return null
    }
    const out = []
    for (const seg of s.split('/')) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') out.pop()
        else out.push(seg)
    }
    return '/' + out.join('/')
}

function isPrefix (base, path) {
    return base === '/' || path === base || path.startsWith(base + '/')
}

function matches (patterns, path) {
    return patterns.some(p => isPrefix(p, path))
}

function overlaps (pattern, base) {
    return isPrefix(pattern, base) || isPrefix(base, pattern)
}

function isAlwaysPublic (path, adminRoot) {
    return isPrefix(normalizePattern(adminRoot), path) || isPrefix('/_auth', path)
}

module.exports = { normalizePattern, validatePatterns, cleanRequestPath, matches, overlaps, isAlwaysPublic }
