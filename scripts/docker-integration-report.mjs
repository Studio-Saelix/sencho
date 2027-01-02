#!/usr/bin/env node
// Reads the Vitest JSON reports of the Docker integration tests, which CI
// splits over several runners. Prints Markdown, exits 1 when a check fails.
//
//   summary <report>                          one run: files, outcomes, skips
//   verify  <test-dir> <report>...            every test file ran in exactly one report
//   compare <test-dir> <unsplit> <report>...  verify, and the split and unsplit
//                                             runs had the same tests and outcomes
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const SUITE = '/docker-integration/'
const OUTCOMES = ['passed', 'failed', 'skipped']

/**
 * Seconds from the start of a file's first test to the end of its last one.
 * Tests of one file can run at the same time, so their sum can be longer. It is
 * only used for a file with no usable timestamps.
 */
function fileSeconds({ startTime, endTime, assertionResults }) {
  const timed = Number.isFinite(startTime) && Number.isFinite(endTime) && endTime >= startTime
  const ms = timed ? endTime - startTime : assertionResults.reduce((sum, test) => sum + (test.duration ?? 0), 0)
  return ms / 1000
}

/** The report as `{ name, seconds, files }`, where files maps a file to its outcome, seconds and tests. */
export function parseReport(json, name) {
  const files = new Map()
  let end = json.startTime
  for (const result of json.testResults) {
    const at = result.name.lastIndexOf(SUITE)
    const file = at === -1 ? result.name : result.name.slice(at + SUITE.length)
    if (files.has(file)) throw new Error(`${name} holds ${file} twice`)
    const tests = new Map()
    for (const test of result.assertionResults) {
      const title = [...test.ancestorTitles, test.title].filter(Boolean).join(' > ')
      // Tests may share a title. The position among them tells them apart.
      let id = title
      for (let n = 2; tests.has(id); n += 1) id = `${title} (${n})`
      tests.set(id, { status: test.status })
    }
    files.set(file, { status: result.status, seconds: fileSeconds(result), tests })
    if (Number.isFinite(result.endTime)) end = Math.max(end, result.endTime)
  }
  return { name, seconds: Math.round((end - json.startTime) / 1000), files }
}

const allTests = (report) => [...report.files].flatMap(([file, { tests }]) =>
  [...tests].map(([title, test]) => ({ id: `${file} > ${title}`, file, title, ...test })))

const count = (tests) => Object.fromEntries(OUTCOMES.map((status) => [status, tests.filter((test) => test.status === status).length]))

/** What is wrong with the reports as one whole run of `expected`, the test files of the checkout. */
export function verify(expected, reports) {
  const problems = []
  for (const report of reports) {
    if (report.files.size === 0) problems.push(`${report.name} ran no test file`)
    for (const [file, { tests }] of report.files) {
      if (!expected.includes(file)) problems.push(`${report.name} ran ${file}, which is not a Docker integration test file`)
      if (tests.size === 0) problems.push(`${report.name} ran no test of ${file}`)
    }
    for (const test of allTests(report)) {
      if (!OUTCOMES.includes(test.status)) problems.push(`${report.name} never finished ${test.id} (${test.status})`)
    }
  }
  for (const file of expected) {
    const holders = reports.filter((report) => report.files.has(file)).map((report) => report.name)
    if (holders.length !== 1) problems.push(`${file} ran in ${holders.length === 0 ? 'no report' : holders.join(' and ')}`)
  }
  return problems
}

/** Each way the split run differs from the unsplit one. */
export function compare(unsplit, reports) {
  const problems = []
  const files = new Map(reports.flatMap((report) => [...report.files]))
  const outcomes = (report) => new Map(allTests(report).map((test) => [test.id, test.status]))
  const split = outcomes({ files })
  const whole = outcomes(unsplit)
  for (const [id, status] of whole) {
    if (split.get(id) !== status) problems.push(`${id}: ${status} unsplit, ${split.get(id) ?? 'missing'} in the shards`)
  }
  for (const id of split.keys()) if (!whole.has(id)) problems.push(`${id}: in the shards only`)
  for (const [file, { status }] of unsplit.files) {
    const other = files.get(file)?.status
    if (other !== undefined && other !== status) problems.push(`${file}: file ${status} unsplit, ${other} in the shards`)
  }
  return problems
}

const cell = (text) => text.replaceAll('|', '\\|').replace(/\s+/g, ' ')
const row = (...cells) => `| ${cells.join(' | ')} |`

function totalsTable(reports) {
  return [
    row('Run', 'Files', 'Tests', 'Passed', 'Failed', 'Skipped', 'Test run'),
    row('---', '---:', '---:', '---:', '---:', '---:', '---:'),
    ...reports.map((report) => {
      const tests = allTests(report)
      const { passed, failed, skipped } = count(tests)
      return row(report.name, report.files.size, tests.length, passed, failed, skipped, `${report.seconds}s`)
    }),
  ]
}

function skippedList(reports) {
  const skipped = reports.flatMap(allTests).filter((test) => test.status === 'skipped')
  if (skipped.length === 0) return ['No test was skipped.']
  const lines = [`<details><summary>${skipped.length} skipped tests</summary>`, '']
  for (const [file, tests] of Map.groupBy(skipped, (test) => test.file)) {
    lines.push(`- ${file} (${tests.length})`, ...tests.map((test) => `  - ${cell(test.title)}`))
  }
  return [...lines, '', '</details>']
}

function problemList(problems, fine) {
  return problems.length === 0 ? [fine] : [`**${problems.length} problems**`, '', ...problems.map((problem) => `- ${cell(problem)}`)]
}

function summary(report) {
  const files = [...report.files].map(([file, { status, seconds, tests }]) => ({ file, status, seconds, list: [...tests.values()] }))
    .sort((a, b) => b.seconds - a.seconds)
  return [
    `### Docker integration: ${report.name}`, '', ...totalsTable([report]), '',
    row('File', 'Result', 'Passed', 'Failed', 'Skipped', 'Test time'),
    row('---', '---', '---:', '---:', '---:', '---:'),
    ...files.map(({ file, status, list, seconds }) => {
      const { passed, failed, skipped } = count(list)
      return row(file, skipped === list.length ? 'skipped' : status, passed, failed, skipped, `${seconds.toFixed(1)}s`)
    }),
    '', ...skippedList([report]),
  ]
}

function load(path) {
  return parseReport(JSON.parse(readFileSync(path, 'utf8')), basename(path, '.json'))
}

/** Returns `{ lines, problems }` for one command line. Throws on a usage or read error. */
export function run([command, ...args]) {
  if (command === 'summary' && args.length === 1) return { lines: summary(load(args[0])), problems: [] }
  if (command !== 'verify' && command !== 'compare') throw new Error('usage: docker-integration-report.mjs summary|verify|compare ...')
  const [dir, ...paths] = args
  const unsplit = command === 'compare' ? load(paths.shift() ?? '') : null
  if (paths.length === 0) throw new Error(`${command}: no report given`)
  const expected = readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.test.ts')).sort()
  if (expected.length === 0) throw new Error(`${dir} holds no test file`)
  const reports = paths.map(load)
  const problems = verify(expected, reports)
  if (unsplit) problems.push(...verify(expected, [unsplit]), ...compare(unsplit, reports))
  const fine = unsplit
    ? `All ${expected.length} test files ran in exactly one shard, and every test had the same outcome as in the unsplit run.`
    : `All ${expected.length} test files ran in exactly one shard.`
  return {
    lines: [
      `### Docker integration: ${unsplit ? 'shards compared with the unsplit run' : 'every test file ran once'}`, '',
      ...totalsTable(unsplit ? [...reports, unsplit] : reports), '', ...problemList(problems, fine), '', ...skippedList(reports),
    ],
    problems,
  }
}

// realpath on both sides, so a symlinked checkout still runs the check
// instead of importing it as a module and exiting 0. An argv[1] that is not a
// file (`node -`, a REPL) means this was imported, not run.
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (process.argv[1] && isMain()) {
  try {
    const { lines, problems } = run(process.argv.slice(2))
    console.log(lines.join('\n'))
    for (const problem of problems) console.error(problem)
    process.exitCode = problems.length === 0 ? 0 : 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
