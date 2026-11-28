const test = require('node:test')
const assert = require('node:assert/strict')
const {
    normalizePattern, validatePatterns, cleanRequestPath, matches, overlaps, isAlwaysPublic
} = require('../plugins/protected-urls/src/paths')

test('normalizePattern', () => {
    assert.equal(normalizePattern('/someotherurls/*'), '/someotherurls')
    assert.equal(normalizePattern(' /dashboard/ '), '/dashboard')
    assert.equal(normalizePattern('/'), '/')
})

test('validatePatterns', () => {
    // no leading /, space, duplicate after normalising
    const r = validatePatterns(['dashboard', '/a b', '/x', '/x/'])
    assert.deepEqual(r.errors.map(e => e.index), [0, 1, 3])
    assert.deepEqual(r.patterns, ['/x'])
    assert.equal(r.errors[0].message, 'Must start with /')
    assert.equal(r.errors[1].message, 'No spaces allowed')
    assert.equal(r.errors[2].message, 'Already in the list')
    assert.deepEqual(validatePatterns(['/a/*', '/b']).patterns, ['/a', '/b'])
})

test('matches', () => {
    assert.equal(matches(['/dashboard'], '/dashboard'), true)
    assert.equal(matches(['/dashboard'], '/dashboard/page1'), true)
    assert.equal(matches(['/dashboard'], '/dashboards'), false)
    assert.equal(matches(['/'], '/anything'), true)
    assert.equal(matches([], '/anything'), false)
})

test('cleanRequestPath', () => {
    assert.equal(cleanRequestPath('/%64ashboard'), '/dashboard')
    assert.equal(cleanRequestPath('//dashboard/./x'), '/dashboard/x')
    assert.equal(cleanRequestPath('/dashboard/../open'), '/open')
    assert.equal(cleanRequestPath('/%E0%A4%A'), null)
    assert.equal(cleanRequestPath('/../x'), '/x')
    assert.equal(cleanRequestPath('/dashboard?a=1'), '/dashboard')
    assert.equal(cleanRequestPath('/dashboard/'), '/dashboard')
    assert.equal(cleanRequestPath(''), '/')
})

test('overlaps', () => {
    assert.equal(overlaps('/dashboard/grades', '/dashboard'), true)
    assert.equal(overlaps('/dashboard', '/dashboard/grades'), true)
    assert.equal(overlaps('/', '/dashboard'), true)
    assert.equal(overlaps('/api', '/dashboard'), false)
})

test('isAlwaysPublic', () => {
    assert.equal(isAlwaysPublic('/red/settings', '/red'), true)
    assert.equal(isAlwaysPublic('/red', '/red'), true)
    assert.equal(isAlwaysPublic('/_auth/login', '/red'), true)
    assert.equal(isAlwaysPublic('/redirect', '/red'), false)
})
