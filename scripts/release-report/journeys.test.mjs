/**
 * The exit code of journeys.mjs, run as the workflow runs it, with a stub
 * docker command on PATH. No Docker daemon or browser is used.
 *
 * Run: node --test scripts/release-report/journeys.test.mjs
 */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostPlatform } from './docker.mjs'
import { JOURNEYS, journeySpec } from './report.mjs'

const script = fileURLToPath(new URL('./journeys.mjs', import.meta.url))
const DIGEST = `sha256:${'a'.repeat(64)}`
const [, arch] = hostPlatform().split('/')

const STUB = `#!/usr/bin/env node
const [command] = process.argv.slice(2)
if (process.env.STUB_NO_IMAGE) { console.error('no such image'); process.exit(1) }
console.log(JSON.stringify(command === 'image'
  ? [{ Id: 'sha256:id', Os: 'linux', Architecture: process.env.STUB_ARCH }]
  : { manifests: [{ digest: 'sha256:native', platform: { os: 'linux', architecture: '${arch}' } }] }))
`

describe('journeys', () => {
  let dir
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'journeys-'))
    writeFileSync(join(dir, 'docker'), STUB, { mode: 0o755 })
  })
  after(() => rmSync(dir, { recursive: true, force: true }))

  const results = (failing) => ({
    suites: JOURNEYS.map((name) => ({
      specs: [{ file: `${name}.spec.ts`, tests: [{ status: name === failing ? 'unexpected' : 'expected' }] }],
    })),
  })
  function journeys({ playwright = results(), digest = DIGEST, env = {} } = {}) {
    const input = join(dir, 'playwright.json')
    const out = join(dir, 'report.json')
    for (const file of [input, out]) rmSync(file, { force: true })
    if (playwright) writeFileSync(input, JSON.stringify(playwright))
    const { status } = spawnSync(process.execPath, [
      script, '--results', input, '--image', `repo@${digest}`, '--digest', digest, '--leg', hostPlatform(), '--out', out,
    ], { env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_STEP_SUMMARY: '', STUB_ARCH: arch, ...env } })
    const report = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null
    return { status, report, failed: report?.checks.filter((check) => check.status !== 'pass').map((check) => check.name) }
  }

  it('exits 0 when every journey passed on the native image', () => {
    const r = journeys()
    assert.equal(r.status, 0)
    assert.equal(r.report.verdict, 'pass')
    assert.equal(r.report.digest, DIGEST)
    assert.equal(r.report.platformDigest, 'sha256:native')
  })

  for (const [reason, options, failed] of [
    ['a journey failed', { playwright: results('stacks') }, [journeySpec('stacks')]],
    ['the browser run left no results', { playwright: null }, [...JOURNEYS.map(journeySpec), 'browser run']],
    ['the image is for another platform', { env: { STUB_ARCH: 'riscv64' } }, ['native platform']],
    ['the image cannot be read', { env: { STUB_NO_IMAGE: '1' } }, ['native platform']],
  ]) {
    it(`exits 1 when ${reason}`, () => {
      const r = journeys(options)
      assert.equal(r.status, 1)
      assert.equal(r.report.verdict, 'fail')
      assert.deepEqual(r.failed, failed)
    })
  }

  it('exits 1 and writes no report for a tag in place of a digest', () => {
    const r = journeys({ digest: 'dev' })
    assert.equal(r.status, 1)
    assert.equal(r.report, null)
  })
})
