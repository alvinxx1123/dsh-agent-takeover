import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('package metadata links the npm package back to its GitHub repository', () => {
  assert.equal(pkg.repository.type, 'git')
  assert.equal(pkg.repository.url, 'git+https://github.com/alvinxx1123/dsh-agent-takeover.git')
  assert.equal(pkg.homepage, 'https://github.com/alvinxx1123/dsh-agent-takeover#readme')
  assert.equal(pkg.bugs.url, 'https://github.com/alvinxx1123/dsh-agent-takeover/issues')
})
