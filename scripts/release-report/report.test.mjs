/** Run: node --test scripts/release-report/report.test.mjs */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  JOURNEYS, REPOSITORIES, buildReport, countImageSignatures, journeyChecks, journeySpec, mergeReports,
  renderMerged, renderReport, requireDigest, requireVersion, signingIdentity,
} from './report.mjs'

const DIGEST = `sha256:${'a'.repeat(64)}`
const ENV = { GITHUB_SHA: 'abc', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7' }

describe('inputs', () => {
  it('accepts a digest and refuses a tag, a short digest and nothing', () => {
    assert.equal(requireDigest(DIGEST), DIGEST)
    for (const bad of ['latest', 'sha256:abc', `${DIGEST}\n`, '', undefined]) assert.throws(() => requireDigest(bad))
  })

  it('reads a version or its tag and refuses anything else', () => {
    assert.equal(requireVersion('v0.100.0'), '0.100.0')
    assert.equal(requireVersion('0.99.0'), '0.99.0')
    for (const bad of ['latest', '0.99', '0.99.0;id', '', undefined]) assert.throws(() => requireVersion(bad))
  })
})

describe('signing identity', () => {
  const allows = (ref, workflow = 'docker-publish.yml', repo = 'Studio-Saelix/sencho') => new RegExp(signingIdentity('0.99.0'))
    .test(`https://github.com/${repo}/.github/workflows/${workflow}@${ref}`)

  it('accepts the publish workflow on the release tag and its sign-only tag', () => {
    assert.ok(allows('refs/tags/v0.99.0'))
    assert.ok(allows('refs/tags/v0.99.0-signonly'))
  })

  it('refuses another version, ref, workflow or repository', () => {
    assert.ok(!allows('refs/tags/v0.99.01'))
    assert.ok(!allows('refs/tags/v0x99.0'))
    assert.ok(!allows('refs/heads/main'))
    assert.ok(!allows('refs/tags/v0.99.0', 'docker-dev.yml'))
    assert.ok(!allows('refs/tags/v0.99.0', 'docker-publish.yml', 'someone/sencho'))
  })
})

describe('cosign output', () => {
  const entry = (type, digest = DIGEST) => ({ critical: { type, image: { 'docker-manifest-digest': digest } } })

  it('counts image signatures, not attestations', () => {
    const attested = [entry('https://cyclonedx.org/bom'), entry('https://openvex.dev/ns')]
    assert.equal(countImageSignatures(JSON.stringify(attested), DIGEST), 0)
    assert.equal(countImageSignatures(JSON.stringify([...attested, entry('https://sigstore.dev/cosign/sign/v1')]), DIGEST), 1)
  })

  it('ignores a signature for another digest', () => {
    const other = entry('https://sigstore.dev/cosign/sign/v1', `sha256:${'b'.repeat(64)}`)
    assert.equal(countImageSignatures(JSON.stringify([other]), DIGEST), 0)
  })
})

describe('journeys', () => {
  const suite = (name, ...statuses) => ({
    suites: [{ specs: statuses.map((status) => ({ file: `${name}.spec.ts`, tests: [{ status }] })) }],
  })
  const status = (checks, name) => checks.find((check) => check.name === journeySpec(name)).status

  it('names spec files that exist', () => {
    for (const name of JOURNEYS) assert.ok(existsSync(new URL(`../../${journeySpec(name)}`, import.meta.url)), name)
  })

  it('passes a journey whose tests passed, including on a retry', () => {
    const checks = journeyChecks({ suites: [suite('auth', 'expected', 'flaky')] })
    assert.equal(status(checks, 'auth'), 'pass')
  })

  it('fails a journey with a failure, one cut short, and one that never ran', () => {
    const checks = journeyChecks({ suites: [suite('auth', 'expected', 'unexpected'), suite('stacks', 'expected', 'skipped')] })
    assert.equal(status(checks, 'auth'), 'fail')
    assert.equal(status(checks, 'stacks'), 'fail')
    assert.equal(status(checks, 'stack-deploy'), 'fail')
  })

  it('reports every journey as failed when setup failed, with the reason', () => {
    const checks = journeyChecks({ suites: [], errors: [{ message: 'no server' }] })
    for (const name of JOURNEYS) assert.equal(status(checks, name), 'fail')
    assert.ok(checks.every((check) => check.status === 'fail' && check.detail.includes('no server')))
  })

  it('fails the run when every test passed but the run itself reported an error', () => {
    const suites = JOURNEYS.map((name) => suite(name, 'expected'))
    const verdict = (results) => buildReport({ checks: journeyChecks(results), exclusions: [] }, ENV).verdict
    assert.equal(verdict({ suites, errors: [] }), 'pass')
    assert.equal(verdict({ suites, errors: [{ message: 'teardown failed' }] }), 'fail')
    const failed = journeyChecks({ suites, errors: [{ message: 'teardown failed' }] }).filter((check) => check.status === 'fail')
    assert.deepEqual(failed, [{ name: 'browser run', status: 'fail', detail: 'teardown failed' }])
  })
})

describe('reports', () => {
  const leg = (name, status = 'pass') => buildReport({
    kind: 'k', leg: name, image: 'i', digest: DIGEST, platform: name,
    checks: [{ name: 'health', status, detail: 'a | b\nc \\d' }], exclusions: ['x'],
  }, ENV)
  const merge = (...reports) => mergeReports({ kind: 'k', digest: DIGEST, expected: ['amd', 'arm'], reports }, ENV)

  it('passes only when every check passed', () => {
    assert.equal(leg('amd').verdict, 'pass')
    assert.equal(leg('amd', 'fail').verdict, 'fail')
    assert.equal(leg('amd', 'not-run').verdict, 'fail')
    assert.equal(buildReport({ kind: 'k', checks: [], exclusions: [] }, ENV).verdict, 'fail')
  })

  it('names a platform that left no report instead of passing', () => {
    const merged = merge(leg('amd'))
    assert.equal(merged.verdict, 'incomplete')
    assert.deepEqual(merged.missing, ['arm'])
    assert.match(renderMerged(merged), /\| arm \| NO NATIVE COVERAGE \|/)
  })

  it('merges to pass or fail when every platform reported', () => {
    assert.equal(merge(leg('amd'), leg('arm')).verdict, 'pass')
    assert.equal(merge(leg('amd'), leg('arm', 'fail')).verdict, 'fail')
  })

  // A report names its leg, but only its image, digest and platform say what was tested.
  const other = `sha256:${'b'.repeat(64)}`
  for (const [reason, name, mismatch] of [
    ['another digest', 'ghcr linux/arm64', { digest: other }],
    ['another platform', 'ghcr linux/arm64', { platform: 'linux/amd64' }],
    ['the Docker Hub image under a GHCR leg', 'ghcr linux/arm64', { image: `saelix/sencho@${DIGEST}` }],
    ['the GHCR image under a Docker Hub leg', 'dockerhub linux/arm64', { image: `ghcr.io/studio-saelix/sencho@${DIGEST}` }],
    ['another repository on the same registry', 'ghcr linux/arm64', { image: `ghcr.io/studio-saelix/sencho-dev@${DIGEST}` }],
  ]) {
    it(`does not count a passing report for ${reason} as coverage of its leg`, () => {
      const expected = ['dockerhub linux/amd64', 'dockerhub linux/arm64', 'ghcr linux/amd64', 'ghcr linux/arm64']
      const reports = expected.map((full) => {
        const [registry, platform] = full.split(' ')
        return buildReport({
          kind: 'k', leg: full, image: `${REPOSITORIES[registry]}@${DIGEST}`, digest: DIGEST, platform,
          checks: [{ name: 'health', status: 'pass' }], exclusions: [],
        }, ENV)
      })
      const combine = (candidates) => mergeReports({ kind: 'k', digest: DIGEST, expected, reports: candidates }, ENV)
      assert.equal(combine(reports).verdict, 'pass')

      const wrong = { ...reports[expected.indexOf(name)], ...mismatch }
      const others = reports.filter((report) => report.leg !== name)
      const merged = combine([...others, wrong])
      assert.equal(merged.verdict, 'incomplete')
      assert.deepEqual(merged.covered, expected.filter((full) => full !== name))
      assert.deepEqual(merged.missing, [name])
      assert.deepEqual(merged.reports, others)
      const { image, digest, platform } = wrong
      assert.deepEqual(merged.rejected, [{ leg: name, image, digest, platform }])
      assert.ok(renderMerged(merged).includes(`| ${name} | NO NATIVE COVERAGE | report rejected: it is for ${platform}, ${image}, ${digest} |`))
    })
  }

  it('renders the evidence on one table row per check', () => {
    const text = renderReport(leg('amd'))
    assert.match(text, /\| health \| pass \| a \\\| b c \\\\d \|/)
    assert.ok(text.includes('| Run | https://github.com/o/r/actions/runs/7/attempts/1 |'))
    assert.ok(text.includes(DIGEST))
  })
})
