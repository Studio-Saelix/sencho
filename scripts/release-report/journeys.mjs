#!/usr/bin/env node
/**
 * Browser journeys against a published image.
 *
 *   --list                       print the spec files to run
 *   --results <playwright.json> --image <repo@digest> --digest <sha256:...>
 *     --leg <name> --out <file>  write the report; exits 1 when a journey failed
 */

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { describeImage, hostPlatform, platformDigest } from './docker.mjs'
import { JOURNEYS, buildReport, journeyChecks, journeySpec, publish, renderReport, requireDigest } from './report.mjs'

const EXCLUSIONS = [
  'Only the listed specs run; the rest of the browser suite runs against development servers in pull request CI.',
  'The API rate limits are raised, and each sign-in is given its own client address, because the suite signs in far more often than the production limit allows.',
  'The specs come from the workflow commit, which can differ from the image revision on a manual run.',
  'TLS, remote nodes, upgrades and the recovery helper are not exercised.',
]

const { values: args } = parseArgs({
  options: {
    list: { type: 'boolean' },
    results: { type: 'string' },
    image: { type: 'string' },
    digest: { type: 'string' },
    leg: { type: 'string' },
    out: { type: 'string' },
  },
})

if (args.list) {
  console.log(JOURNEYS.map(journeySpec).join('\n'))
} else {
  let results
  try {
    results = JSON.parse(readFileSync(args.results, 'utf8'))
  } catch (error) {
    // No results means the run never got as far as the browser. Report that as
    // every journey not run, so the gap is visible.
    results = { errors: [{ message: `no test results (${error.message})` }] }
  }
  const checks = journeyChecks(results)
  const platform = hostPlatform()
  let described = {}
  let platformManifest = null
  try {
    described = describeImage(args.image)
    platformManifest = platformDigest(args.image, platform)
    const matches = described.platform === platform
    checks.unshift({
      name: 'native platform',
      status: matches ? 'pass' : 'fail',
      detail: `${described.platform} image on a ${platform} runner`,
    })
  } catch (error) {
    checks.unshift({ name: 'native platform', status: 'fail', detail: error.message })
  }
  const report = buildReport({
    kind: 'dev-image-journeys',
    leg: args.leg,
    image: args.image,
    digest: requireDigest(args.digest),
    platformDigest: platformManifest,
    ...described,
    platform,
    checks,
    exclusions: EXCLUSIONS,
  })
  publish(args.out, report, renderReport(report))
  process.exitCode = report.verdict === 'pass' ? 0 : 1
}
