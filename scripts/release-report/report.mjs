/**
 * Shared pieces of the report-only release checks: what counts as a valid
 * input, how a report is shaped, and how it reads in the job summary.
 *
 * These checks only observe images. Nothing here builds, signs, tags or pushes.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const SIGNING_ISSUER = 'https://token.actions.githubusercontent.com'
/** Where a release is published, by the registry name its report legs start with. */
export const REPOSITORIES = { dockerhub: 'saelix/sencho', ghcr: 'ghcr.io/studio-saelix/sencho' }
const DIGEST = /^sha256:[0-9a-f]{64}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** Browser journeys run against the production UI, in run order. */
export const JOURNEYS = [
  'auth',
  'stacks',
  'stack-deploy',
  'editor-save-deploy',
  'deploy-log-panel',
  'mobile-stack-edit',
]
export const journeySpec = (name) => `e2e/${name}.spec.ts`

export function requireDigest(value) {
  if (!DIGEST.test(value ?? '')) throw new Error(`not an image digest (sha256:<64 lowercase hex>): '${value}'`)
  return value
}

/** Accepts a version or its release tag and returns the bare version. */
export function requireVersion(value) {
  const version = (value ?? '').replace(/^v/, '')
  if (!VERSION.test(version)) throw new Error(`not a release version (X.Y.Z or vX.Y.Z): '${value}'`)
  return version
}

/**
 * The one identity allowed to sign a release: this repository's publish
 * workflow, on the tag of that version. The `-signonly` tag is the ref the
 * publish workflow's sign-only path runs from.
 */
export function signingIdentity(version) {
  const escaped = requireVersion(version).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  return `^https://github\\.com/Studio-Saelix/sencho/\\.github/workflows/docker-publish\\.yml@refs/tags/v${escaped}(-signonly)?$`
}

/**
 * Read `cosign verify -o json`. Cosign 3 also lists SBOM and VEX attestations
 * as verified entries, so an image with attestations but no signature exits 0.
 * Count only image signatures, and only those bound to the expected digest.
 */
export function countImageSignatures(json, digest) {
  const entries = JSON.parse(json)
  return entries.filter((entry) => {
    const type = entry?.critical?.type
    return (type === 'https://sigstore.dev/cosign/sign/v1' || type === 'cosign container image signature')
      && entry.critical.image?.['docker-manifest-digest'] === digest
  }).length
}

/**
 * Turn a Playwright JSON report into one check per journey, plus a failed one
 * when the run itself reported an error: setup or teardown can fail without
 * failing any test.
 */
export function journeyChecks(playwright) {
  const counts = new Map(JOURNEYS.map((name) => [name, { expected: 0, unexpected: 0, flaky: 0, skipped: 0 }]))
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      const name = (spec.file ?? '').split('/').pop().replace(/\.spec\.ts$/, '')
      for (const test of spec.tests ?? []) {
        if (counts.has(name) && test.status in counts.get(name)) counts.get(name)[test.status] += 1
      }
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  for (const suite of playwright?.suites ?? []) visit(suite)

  const runErrors = (playwright?.errors ?? []).map((error) => error.message ?? error.value ?? 'unknown error')
  const checks = [...counts].map(([name, c]) => {
    const ran = c.expected + c.unexpected + c.flaky
    const detail = ran + c.skipped === 0
      ? `no test ran${runErrors.length > 0 ? `: ${runErrors[0]}` : ''}`
      : `${c.expected} passed, ${c.unexpected} failed, ${c.flaky} passed on retry, ${c.skipped} not run`
    // A journey cut short by the run's time limit reports its remaining tests as skipped.
    return { name: journeySpec(name), status: ran > 0 && c.unexpected === 0 && c.skipped === 0 ? 'pass' : 'fail', detail }
  })
  if (runErrors.length > 0) checks.push({ name: 'browser run', status: 'fail', detail: runErrors.join('; ') })
  return checks
}

export function runUrl(env = process.env) {
  if (!env.GITHUB_RUN_ID) return null
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT ?? 1}`
}

/** One platform's (or one registry and platform's) result. */
export function buildReport({ checks, exclusions, ...identity }, env = process.env) {
  return {
    schemaVersion: 1,
    reportOnly: true,
    verdict: checks.length > 0 && checks.every((check) => check.status === 'pass') ? 'pass' : 'fail',
    gitSha: env.GITHUB_SHA ?? null,
    runUrl: runUrl(env),
    finishedAt: new Date().toISOString(),
    ...identity,
    checks,
    exclusions,
  }
}

/**
 * A leg is named by its platform (`linux/arm64`), after its registry when there
 * is more than one (`ghcr linux/arm64`). A report is evidence for that leg only
 * if it tested that platform and digest, pulled from that registry.
 */
function isEvidence(report, digest) {
  const [platform, registry] = report.leg.split(' ').reverse()
  return report.digest === digest
    && report.platform === platform
    && (registry === undefined || report.image === `${REPOSITORIES[registry]}@${digest}`)
}

/**
 * Combine the per-platform reports. `expected` lists the legs that should have
 * reported; one that left no report, or only a report for another digest,
 * platform or registry, is named as missing coverage, never assumed to have passed.
 */
export function mergeReports({ kind, digest, expected, reports: candidates }, env = process.env) {
  const reports = candidates.filter((report) => isEvidence(report, digest))
  const rejected = candidates.filter((report) => !isEvidence(report, digest))
  const byLeg = new Map(reports.map((report) => [report.leg, report]))
  const missing = expected.filter((leg) => !byLeg.has(leg))
  const failed = reports.some((report) => report.verdict !== 'pass')
  return {
    schemaVersion: 1,
    kind,
    reportOnly: true,
    verdict: failed ? 'fail' : missing.length > 0 ? 'incomplete' : 'pass',
    gitSha: env.GITHUB_SHA ?? null,
    runUrl: runUrl(env),
    digest: digest || null,
    covered: expected.filter((leg) => byLeg.has(leg)),
    missing,
    rejected: rejected.map(({ leg, image, digest: tested, platform }) => ({ leg, image, digest: tested, platform })),
    exclusions: [...new Set(reports.flatMap((report) => report.exclusions))],
    reports,
  }
}

const cell = (value) => String(value ?? '').replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&').slice(0, 300)
const row = (...values) => `| ${values.map(cell).join(' | ')} |`
const bullets = (title, items) => (items.length > 0 ? ['', `**${title}**`, '', ...items.map((item) => `- ${item}`)] : [])

export function renderReport(report) {
  return [
    `### ${report.kind}: ${report.leg} (${report.verdict.toUpperCase()}, report only)`,
    '',
    row('Field', 'Value'),
    row('---', '---'),
    row('Workflow commit', report.gitSha),
    row('Image', report.image),
    row('Digest', report.digest ?? 'not published yet'),
    row('Platform manifest digest', report.platformDigest ?? 'not read'),
    row('Image ID', report.imageId),
    row('Image revision label', report.imageRevision ?? 'none'),
    row('Platform', report.platform),
    row('Run', report.runUrl),
    '',
    row('Check', 'Result', 'Detail'),
    row('---', '---', '---'),
    ...report.checks.map((check) => row(check.name, check.status, check.detail)),
    ...bullets('Not covered', report.exclusions),
    '',
  ].join('\n')
}

export function renderMerged(merged) {
  const whyMissing = (leg) => {
    const report = merged.rejected.find((candidate) => candidate.leg === leg)
    return report ? `report rejected: it is for ${report.platform}, ${report.image}, ${report.digest}` : 'no report was produced'
  }
  return [
    `## ${merged.kind} (${merged.verdict.toUpperCase()}, report only)`,
    '',
    `Commit \`${merged.gitSha}\`, digest \`${merged.digest ?? 'unresolved'}\`, [run](${merged.runUrl}). This report never moves a tag and never blocks a publish.`,
    '',
    row('Coverage', 'Result', 'Failed checks'),
    row('---', '---', '---'),
    ...merged.reports.map((report) => row(
      report.leg,
      report.verdict,
      report.checks.filter((check) => check.status !== 'pass').map((check) => check.name).join(', ') || 'none',
    )),
    ...merged.missing.map((leg) => row(leg, 'NO NATIVE COVERAGE', whyMissing(leg))),
    ...bullets('Not covered', merged.exclusions),
    '',
  ].join('\n')
}

/** Write the JSON file, and the Markdown to the job summary when there is one. */
export function publish(path, json, markdown, env = process.env) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`)
  console.log(markdown)
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`)
}
