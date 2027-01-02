/**
 * The exit code of merge.mjs, run as the workflows run it.
 *
 * Run: node --test scripts/release-report/merge.test.mjs
 */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPOSITORIES } from './report.mjs'

const script = fileURLToPath(new URL('./merge.mjs', import.meta.url))
const DIGEST = `sha256:${'a'.repeat(64)}`
const OTHER = `sha256:${'b'.repeat(64)}`

describe('merge', () => {
  let root
  before(() => { root = mkdtempSync(join(tmpdir(), 'merge-')) })
  after(() => rmSync(root, { recursive: true, force: true }))

  const leg = (registry, overrides = {}) => ({
    kind: 'published-image', leg: `${registry} linux/amd64`, image: `${REPOSITORIES[registry]}@${DIGEST}`,
    digest: DIGEST, platform: 'linux/amd64', verdict: 'pass', checks: [], exclusions: [], ...overrides,
  })
  function merge(...reports) {
    const dir = mkdtempSync(join(root, 'case-'))
    reports.forEach((report, index) => {
      mkdirSync(join(dir, 'reports', String(index)), { recursive: true })
      writeFileSync(join(dir, 'reports', String(index), 'report.json'), JSON.stringify(report))
    })
    const out = join(dir, 'combined.json')
    const { status } = spawnSync(process.execPath, [
      script, '--kind', 'published-image', '--dir', join(dir, 'reports'), '--digest', DIGEST,
      '--expect', 'dockerhub linux/amd64,ghcr linux/amd64', '--out', out,
    ], { env: { ...process.env, GITHUB_STEP_SUMMARY: '' } })
    return { status, verdict: JSON.parse(readFileSync(out, 'utf8')).verdict }
  }

  it('exits 0 only when every leg reported and passed', () => {
    assert.deepEqual(merge(leg('dockerhub'), leg('ghcr')), { status: 0, verdict: 'pass' })
  })

  for (const [reason, verdict, reports] of [
    ['a leg failed', 'fail', [leg('dockerhub'), leg('ghcr', { verdict: 'fail' })]],
    ['a leg left no report', 'incomplete', [leg('dockerhub')]],
    ['no leg left a report', 'incomplete', []],
    ['a GHCR leg tested Docker Hub', 'incomplete', [leg('dockerhub'), leg('ghcr', { image: leg('dockerhub').image })]],
    ['every leg tested another digest', 'incomplete', ['dockerhub', 'ghcr'].map((name) => leg(name, { digest: OTHER, image: `${REPOSITORIES[name]}@${OTHER}` }))],
    ['a leg left only another kind of report', 'incomplete', [leg('dockerhub'), leg('ghcr', { kind: 'other' })]],
  ]) {
    it(`exits 1 when ${reason}`, () => assert.deepEqual(merge(...reports), { status: 1, verdict }))
  }
})
