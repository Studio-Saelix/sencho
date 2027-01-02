/**
 * Holds the release checks to their promise: they can read, and nothing more.
 * Also holds the publish workflows to theirs: every gate still blocks.
 *
 * Needs the root dev dependencies (npm ci).
 * Run: node --test scripts/release-report/workflows.test.mjs
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { load } from 'js-yaml'

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const workflow = (name) => load(read(`.github/workflows/${name}`))
const READ_ONLY = { contents: 'read' }

const REPORTS = ['dev-image-journeys.yml', 'verify-published-image.yml']
const CALLERS = [
  { file: 'docker-dev.yml', publishJob: 'push_dev_image', reportJob: 'report_dev_journeys', push: 'Build and push dev image', allowed: [] },
  {
    file: 'docker-publish.yml', publishJob: 'push_to_registry', reportJob: 'verify_published_image', push: 'Build and push Docker image',
    allowed: ['Report on the release build (report only)', 'Upload the release build report (report only)'],
  },
]
const PUBLISHING = /docker\/(login|build-push|metadata)-action|action-gh-release|push: true|docker (push|login|tag)\b|imagetools create|cosign (sign|attest|copy|login)\b|gh release (create|edit|upload|delete)|git push/

describe('report workflows', () => {
  for (const file of [...REPORTS, 'release-report-checks.yml']) {
    it(`${file} has a read-only token and no secret or environment`, () => {
      const w = workflow(file)
      assert.deepEqual(w.permissions, READ_ONLY)
      for (const [name, job] of Object.entries(w.jobs)) {
        assert.equal(job.permissions, undefined, name)
        assert.equal(job.environment, undefined, name)
        assert.equal(job.secrets, undefined, name)
      }
      assert.doesNotMatch(read(`.github/workflows/${file}`), /secrets[.[]/)
    })
  }

  for (const file of REPORTS) {
    it(`${file} cannot fail the run that calls it`, () => {
      for (const [name, job] of Object.entries(workflow(file).jobs)) assert.equal(job['continue-on-error'], true, name)
    })

    it(`${file} holds no publishing step`, () => {
      assert.doesNotMatch(read(`.github/workflows/${file}`), PUBLISHING)
    })
  }

  it('the report scripts run no publishing command', () => {
    for (const file of readdirSync(new URL('.', import.meta.url)).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))) {
      const source = read(`scripts/release-report/${file}`)
      assert.doesNotMatch(source, PUBLISHING, file)
      assert.doesNotMatch(source, /'(push|tag|login|sign|attest|create)'/, file)
    }
  })
})

describe('publish workflows', () => {
  for (const { file, publishJob, reportJob, push, allowed } of CALLERS) {
    const { jobs } = workflow(file)

    it(`${file} calls its report with a read-only token, and nothing waits for it`, () => {
      assert.deepEqual(jobs[reportJob].permissions, READ_ONLY)
      assert.equal(jobs[reportJob].secrets, undefined)
      assert.equal(jobs[reportJob].needs, publishJob)
      for (const [name, job] of Object.entries(jobs)) assert.ok(![job.needs].flat().includes(reportJob), name)
    })

    it(`${file} keeps every other publish step blocking`, () => {
      assert.equal(jobs[publishJob]['continue-on-error'], undefined)
      const lenient = jobs[publishJob].steps.filter((step) => step['continue-on-error'] !== undefined).map((step) => step.name)
      assert.deepEqual(lenient, allowed)
    })

    it(`${file} hands the report the digest it pushed`, () => {
      const step = jobs[publishJob].steps.find((candidate) => candidate.name === push)
      assert.equal(jobs[publishJob].outputs.digest, `\${{ steps.${step.id}.outputs.digest }}`)
      assert.equal(jobs[reportJob].with.digest, `\${{ needs.${publishJob}.outputs.digest }}`)
    })
  }

  it('reports on the release build after its gates, before the push, in bounded time and without secrets', () => {
    const { steps } = workflow('docker-publish.yml').jobs.push_to_registry
    const at = (name) => {
      const index = steps.findIndex((step) => step.name === name)
      assert.notEqual(index, -1, name)
      return index
    }
    const [report, upload] = CALLERS[1].allowed.map(at)
    assert.ok(at('Re-scan release image for vulnerabilities (Trivy)') < report)
    assert.ok(at('Check the Node runtime against Node security releases') < report)
    assert.ok(at('Smoke test release image (pre-publish)') < report)
    assert.ok(report < upload && upload < at('Build and push Docker image'))
    for (const index of [report, upload]) {
      assert.ok(steps[index]['timeout-minutes'] <= 5)
      assert.doesNotMatch(JSON.stringify(steps[index]), /secrets/)
    }
  })
})
