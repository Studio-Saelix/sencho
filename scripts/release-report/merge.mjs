#!/usr/bin/env node
/**
 * Combine the per-platform reports in a folder into one, naming every expected
 * leg that left no report for the given digest and its own registry and
 * platform. Exits 1 unless every leg reported and passed.
 *
 *   --kind <name> --dir <folder> --expect <leg,leg,...> --digest <sha256:...> --out <file>
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { mergeReports, publish, renderMerged } from './report.mjs'

const { values: args } = parseArgs({
  options: Object.fromEntries(['kind', 'dir', 'expect', 'digest', 'out'].map((name) => [name, { type: 'string' }])),
})

// The folder does not exist when no leg uploaded anything.
const files = existsSync(args.dir) ? readdirSync(args.dir, { recursive: true }).filter((file) => file.endsWith('report.json')) : []
const reports = files
  .map((file) => JSON.parse(readFileSync(join(args.dir, file), 'utf8')))
  .filter((report) => report.kind === args.kind)
  .sort((a, b) => a.leg.localeCompare(b.leg))

const merged = mergeReports({ kind: args.kind, digest: args.digest, expected: args.expect.split(','), reports })
publish(args.out, merged, renderMerged(merged))
process.exitCode = merged.verdict === 'pass' ? 0 : 1
