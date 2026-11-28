// Pure path helpers for protected URLs. No dependencies.

function normalizePattern (p) {
    let s = String(p).trim()
    if (s.endsWith('/*')) s = s.slice(0, -2)
    if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
    return s === '' && String(p).trim().startsWith('/') ? '/' : s
}

function validatePatterns (list) {
    const patterns = []
    const seen = new Set()
    const errors = []
    list.forEach((raw, index) => {
        const p = normalizePattern(raw)
        const trimmed = String(raw).trim()
        let message = null
        if (p === '') message = 'Cannot be empty'
        else if (!p.startsWith('/')) message = 'Must start with /'
        else if (/\s/.test(p)) message = 'No spaces allowed'
        else if (/[?#%]/.test(p)) message = 'Do not use ? # or %'
        else if (p.includes('*')) message = 'Only a single * at the very end (/*) is allowed'
        else if (p.split('/').some(seg => seg === '.' || seg === '..')) message = 'Do not use . or .. in the path'
        else if (trimmed.includes('//')) message = 'Do not use // in the path'
        else if (seen.has(p.toLowerCase())) message = 'Already in the list'
        if (message) errors.push({ index, message })
        else {
            patterns.push(p)
            seen.add(p.toLowerCase())
        }
    })
    return { patterns, errors }
}

function cleanRequestPath (raw) {
    let s = String(raw)
    const q = s.search(/[?#]/)
    if (q !== -1) s = s.slice(0, q)
    // Express routes the raw path: it neither resolves dot segments nor treats an
    // encoded slash as a separator, so such paths can't be judged safely. Refuse them.
    if (/%(2f|5c)/i.test(s)) return null
    try {
        s = decodeURIComponent(s)
    } catch (e) {
        return null
    }
    if (s.includes('\0')) return null
    const out = []
    for (const seg of s.split('/')) {
        if (seg === '.' || seg === '..') return null
        if (seg !== '') out.push(seg)
    }
    return '/' + out.join('/')
}

// Case-insensitive, because Express routing is case-insensitive by default.
function isPrefix (base, path) {
    base = base.toLowerCase()
    path = path.toLowerCase()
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
