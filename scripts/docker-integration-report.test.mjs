/**
 * Tests for scripts/docker-integration-report.mjs
 *
 * Run:  node --test scripts/docker-integration-report.test.mjs
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./docker-integration-report.mjs', import.meta.url))

/** A Vitest JSON report: `{ 'a.test.ts': { 'does it': 'passed' } }`. A list of pairs allows a repeated title. */
const report = (files) => ({
  startTime: 1000,
  testResults: Object.entries(files).map(([file, tests]) => {
    const list = Array.isArray(tests) ? tests : Object.entries(tests)
    return {
      name: `/runner/backend/src/__tests__/docker-integration/${file}`,
      status: list.some(([, status]) => status === 'failed') ? 'failed' : 'passed',
      startTime: 2000,
      endTime: 4000,
      assertionResults: list.map(([title, status]) => ({ ancestorTitles: ['suite'], title, status, duration: 500 })),
    }
  }),
})

const A = { one: 'passed', two: 'skipped' }
const B = { three: 'passed' }

/** Runs a command with the reports as files and `onDisk` as the test directory. */
function cli(command, reports, onDisk = ['a.test.ts', 'b.test.ts'], script = SCRIPT) {
  const dir = mkdtempSync(join(tmpdir(), 'docker-report-'))
  try {
    const suite = join(dir, 'suite')
    mkdirSync(suite)
    for (const file of onDisk) writeFileSync(join(suite, file), '')
    const paths = Object.entries(reports).map(([name, content]) => {
      const path = join(dir, `${name}.json`)
      writeFileSync(path, JSON.stringify(content))
      return path
    })
    const args = command === 'summary' ? paths : [suite, ...paths]
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, command, ...args], { encoding: 'utf8' })
    return { status, stdout, stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('verify', () => {
  it('passes when each test file ran in one report', () => {
    const { status, stdout } = cli('verify', { s1: report({ 'a.test.ts': A }), s2: report({ 'b.test.ts': B }) })
    assert.equal(status, 0)
    assert.match(stdout, /All 2 test files ran in exactly one shard/)
    assert.match(stdout, /1 skipped tests/)
  })
  for (const [what, reports, onDisk, problem] of [
    ['a test file no report holds', { s1: report({ 'a.test.ts': A }) }, undefined, /b\.test\.ts ran in no report/],
    ['a test file two reports hold', { s1: report({ 'a.test.ts': A }), s2: report({ 'a.test.ts': A, 'b.test.ts': B }) }, undefined, /a\.test\.ts ran in s1 and s2/],
    ['an empty report', { s1: report({ 'a.test.ts': A, 'b.test.ts': B }), s2: report({}) }, undefined, /s2 ran no test file/],
    ['a file that is not in the checkout', { s1: report({ 'a.test.ts': A, 'b.test.ts': B }) }, ['a.test.ts'], /b\.test\.ts, which is not/],
    ['a file with no test', { s1: report({ 'a.test.ts': A, 'b.test.ts': {} }) }, undefined, /s1 ran no test of b\.test\.ts/],
    ['a test that never finished', { s1: report({ 'a.test.ts': A, 'b.test.ts': { three: 'pending' } }) }, undefined, /never finished b\.test\.ts > suite > three/],
  ]) {
    it(`fails on ${what}`, () => {
      const { status, stderr } = cli('verify', reports, onDisk)
      assert.equal(status, 1)
      assert.match(stderr, problem)
    })
  }
  it('fails when there is no report at all', () => {
    assert.equal(cli('verify', {}).status, 2)
  })
  it('fails when one report holds a file twice', () => {
    const s1 = report({ 'a.test.ts': A, 'b.test.ts': B })
    s1.testResults.push(s1.testResults[0])
    const { status, stderr } = cli('verify', { s1 })
    assert.equal(status, 2)
    assert.match(stderr, /s1 holds a\.test\.ts twice/)
  })
  it('fails when the test folder holds no test file', () => {
    const { status, stderr } = cli('verify', { s1: report({ 'a.test.ts': A }) }, ['helper.ts'])
    assert.equal(status, 2)
    assert.match(stderr, /holds no test file/)
  })
  it('runs the check when invoked through a symlinked directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docker-report-link-'))
    try {
      const link = join(dir, 'scripts')
      symlinkSync(dirname(SCRIPT), link)
      const { status, stderr } = cli('verify', { s1: report({ 'a.test.ts': A }) }, undefined, join(link, basename(SCRIPT)))
      assert.equal(status, 1, 'a symlinked invocation must not import and exit 0')
      assert.match(stderr, /b\.test\.ts ran in no report/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('compare', () => {
  const unsplit = report({ 'a.test.ts': A, 'b.test.ts': B })
  it('passes when every test had the same outcome', () => {
    const { status, stdout } = cli('compare', { unsplit, s1: report({ 'a.test.ts': A }), s2: report({ 'b.test.ts': B }) })
    assert.equal(status, 0)
    assert.match(stdout, /every test had the same outcome/)
  })
  for (const [what, b, problem] of [
    ['a test skipped in the shards only', { three: 'skipped' }, /three: passed unsplit, skipped in the shards/],
    ['a test missing from the shards', { other: 'passed' }, /three: passed unsplit, missing in the shards/],
    ['a test only the shards have', { three: 'passed', four: 'passed' }, /four: in the shards only/],
    ['a repeated title that ran once more', [['three', 'passed'], ['three', 'passed']], /three \(2\): in the shards only/],
  ]) {
    it(`fails on ${what}`, () => {
      const { status, stderr } = cli('compare', { unsplit, s1: report({ 'a.test.ts': A }), s2: report({ 'b.test.ts': b }) })
      assert.equal(status, 1)
      assert.match(stderr, problem)
    })
  }
  it('fails on a file that failed in the shards only, with every test the same', () => {
    const s2 = report({ 'b.test.ts': B })
    s2.testResults[0].status = 'failed'
    const { status, stderr } = cli('compare', { unsplit, s1: report({ 'a.test.ts': A }), s2 })
    assert.equal(status, 1)
    assert.match(stderr, /b\.test\.ts: file passed unsplit, failed in the shards/)
  })
  it('fails when the unsplit run missed a file', () => {
    const { status, stderr } = cli('compare', { unsplit: report({ 'a.test.ts': A }), s1: report({ 'a.test.ts': A }), s2: report({ 'b.test.ts': B }) })
    assert.equal(status, 1)
    assert.match(stderr, /b\.test\.ts ran in no report/)
  })
})

describe('summary', () => {
  it('lists the outcomes of each file and names every skipped test', () => {
    const { status, stdout } = cli('summary', { 'shard-1': report({ 'a.test.ts': A, 'b.test.ts': B }) })
    assert.equal(status, 0)
    assert.match(stdout, /\| shard-1 \| 2 \| 3 \| 2 \| 0 \| 1 \| 3s \|/)
    assert.match(stdout, /\| a\.test\.ts \| passed \| 1 \| 0 \| 1 \| 2\.0s \|/)
    assert.match(stdout, / {2}- suite > two/)
  })
  it('gives the elapsed time of a file whose tests ran at the same time, not the sum of its tests', () => {
    const s1 = report({ 'a.test.ts': { one: 'passed', two: 'passed', three: 'passed' } })
    for (const test of s1.testResults[0].assertionResults) test.duration = 1900
    assert.match(cli('summary', { s1 }).stdout, /\| a\.test\.ts \| passed \| 3 \| 0 \| 0 \| 2\.0s \|/)
  })
  for (const key of ['startTime', 'endTime']) {
    it(`falls back to the sum of the tests for a file with no ${key}`, () => {
      const s1 = report({ 'a.test.ts': A, 'b.test.ts': B })
      delete s1.testResults[0][key]
      const { status, stdout } = cli('summary', { s1 })
      assert.equal(status, 0)
      assert.match(stdout, /\| s1 \| 2 \| 3 \| 2 \| 0 \| 1 \| 3s \|/)
      assert.match(stdout, /\| a\.test\.ts \| passed \| 1 \| 0 \| 1 \| 1\.0s \|/)
    })
  }
})
