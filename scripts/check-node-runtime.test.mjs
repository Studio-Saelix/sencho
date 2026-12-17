/**
 * Tests for scripts/check-node-runtime.mjs
 *
 * Run:  node --test scripts/check-node-runtime.test.mjs
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { evaluate, fetchIndex, lastFromRef, latestSecurityRelease, parseVersion, run } from './check-node-runtime.mjs'

const entry = (version, security, date = '2026-01-01') => ({ version, date, security })

const CURRENT = [entry('v26.15.1', false), entry('v26.15.0', true), entry('v26.13.1', true), entry('v24.20.0', true)]
const BEHIND_SECURITY = [entry('v26.16.0', true), entry('v26.15.0', true)]
const BEHIND_NON_SECURITY = [entry('v26.16.0', false), entry('v26.15.2', false), entry('v26.15.0', true)]
const OTHER_MAJOR = [entry('v28.2.0', true), entry('v24.30.0', true), entry('v26.15.0', true)]
const NO_LINE = [entry('v24.30.0', true), entry('v28.2.0', true)]

describe('parseVersion', () => {
  it('reads a v-prefixed and a bare version', () => {
    assert.deepEqual(parseVersion('v26.15.0'), { major: 26, minor: 15, patch: 0 })
    assert.deepEqual(parseVersion('26.15.0\n'), { major: 26, minor: 15, patch: 0 })
  })
  it('rejects anything else', () => {
    for (const bad of ['', 'v26', 'latest', 'v26.15.0-rc1', null, undefined]) assert.equal(parseVersion(bad), null)
  })
})

describe('latestSecurityRelease', () => {
  it('picks the highest security release of the major, whatever the order', () => {
    assert.equal(latestSecurityRelease(CURRENT, 26).version, 'v26.15.0')
    assert.equal(latestSecurityRelease([...CURRENT].reverse(), 26).version, 'v26.15.0')
  })
  it('compares numerically, not as strings', () => {
    const index = [entry('v26.9.0', true), entry('v26.10.0', true)]
    assert.equal(latestSecurityRelease(index, 26).version, 'v26.10.0')
  })
})

describe('evaluate', () => {
  it('is current when the image matches the latest security release', () => {
    assert.equal(evaluate('v26.15.0', CURRENT).status, 'current')
  })
  it('is current when the image is newer than the latest security release', () => {
    assert.equal(evaluate('v26.15.1', CURRENT).status, 'current')
  })
  it('is behind when a newer security release exists', () => {
    const verdict = evaluate('v26.15.0', BEHIND_SECURITY)
    assert.equal(verdict.status, 'behind')
    assert.equal(verdict.latest, 'v26.16.0')
  })
  it('is behind by an old image (the 26.12.1 case)', () => {
    assert.equal(evaluate('v26.12.1', CURRENT).status, 'behind')
  })
  it('ignores newer non-security releases', () => {
    assert.equal(evaluate('v26.15.0', BEHIND_NON_SECURITY).status, 'current')
  })
  it('ignores security releases of other major lines', () => {
    assert.equal(evaluate('v26.15.0', OTHER_MAJOR).status, 'current')
  })
  it('reports a line with no security release', () => {
    assert.equal(evaluate('v26.15.0', NO_LINE).status, 'no-security-release')
  })
  it('reports an unreadable image version and a malformed index', () => {
    assert.equal(evaluate('nonsense', CURRENT).status, 'unreadable')
    assert.equal(evaluate('v26.15.0', { not: 'an array' }).status, 'index-invalid')
  })
})

describe('lastFromRef', () => {
  it('returns the runtime stage reference, not a builder stage', () => {
    const text = 'FROM --platform=$BUILDPLATFORM node:26.15.0 AS build\nRUN x\nFROM node:26.15.0-alpine3.24@sha256:abc\nCOPY a b\n'
    assert.equal(lastFromRef(text), 'node:26.15.0-alpine3.24@sha256:abc')
  })
  it('returns null without a FROM', () => assert.equal(lastFromRef('RUN x'), null))
})

describe('fetchIndex', () => {
  const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body })
  it('returns the parsed index', async () => {
    assert.deepEqual(await fetchIndex(ok(CURRENT), { delayMs: 0 }), CURRENT)
  })
  it('retries a transient failure', async () => {
    let calls = 0
    const flaky = async () => {
      calls += 1
      if (calls < 3) throw new Error('boom')
      return { ok: true, status: 200, json: async () => CURRENT }
    }
    assert.deepEqual(await fetchIndex(flaky, { delayMs: 0 }), CURRENT)
    assert.equal(calls, 3)
  })
  it('throws after the last attempt, and on a non-array body', async () => {
    await assert.rejects(fetchIndex(async () => ({ ok: false, status: 503 }), { delayMs: 0 }), /HTTP 503/)
    await assert.rejects(fetchIndex(ok({}), { delayMs: 0 }), /not an array/)
  })
})

describe('run', () => {
  const withIndex = (index) => ({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => index }) })
  const capture = async (fn) => {
    const lines = []
    const original = console.log
    console.log = (line) => lines.push(line)
    try {
      return { code: await fn(), lines }
    } finally {
      console.log = original
    }
  }
  const args = (version, mode) => ['--node-version', version, '--openssl', '3.5.4', '--label', 'amd64', '--mode', mode]

  it('prints the image Node, OpenSSL and latest security release, exit 0 when current', async () => {
    const { code, lines } = await capture(() => run(args('v26.15.0', 'fail'), withIndex(CURRENT)))
    assert.equal(code, 0)
    assert.match(lines.join('\n'), /image Node v26\.15\.0, OpenSSL 3\.5\.4/)
    assert.match(lines.join('\n'), /latest Node security release: v26\.15\.0/)
  })
  it('fails in fail mode when behind a security release', async () => {
    const { code, lines } = await capture(() => run(args('v26.15.0', 'fail'), withIndex(BEHIND_SECURITY)))
    assert.equal(code, 1)
    assert.match(lines.join('\n'), /v26\.16\.0/)
  })
  it('only warns in warn mode when behind', async () => {
    const { code, lines } = await capture(() => run(args('v26.15.0', 'warn'), withIndex(BEHIND_SECURITY)))
    assert.equal(code, 0)
    assert.match(lines.join('\n'), /WARNING|::warning::/)
  })
  it('passes when only a non-security release is newer', async () => {
    const { code } = await capture(() => run(args('v26.15.0', 'fail'), withIndex(BEHIND_NON_SECURITY)))
    assert.equal(code, 0)
  })
  it('warns loudly, and still prints the image versions, when the index is unreachable', async () => {
    const down = { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND') }, fetchOptions: { delayMs: 0 } }
    for (const mode of ['fail', 'warn']) {
      const { code, lines } = await capture(() => run(args('v26.15.0', mode), down))
      assert.equal(code, 0)
      assert.match(lines.join('\n'), /image Node v26\.15\.0, OpenSSL 3\.5\.4/)
      assert.match(lines.join('\n'), /NOT checked/)
    }
  })
  it('reads the version from the image through the injected reader', async () => {
    const read = (image, platform) => {
      assert.equal(image, 'sencho:test')
      assert.equal(platform, 'linux/arm64')
      return { version: 'v26.12.1', openssl: '3.5.0' }
    }
    const { code } = await capture(() => run(['--image', 'sencho:test', '--platform', 'linux/arm64', '--mode', 'fail'], { ...withIndex(CURRENT), read }))
    assert.equal(code, 1)
  })
  it('fails when the image version cannot be read', async () => {
    const read = () => { throw new Error('exec format error') }
    const { code } = await capture(() => run(['--image', 'x', '--mode', 'warn'], { ...withIndex(CURRENT), read }))
    assert.equal(code, 1)
  })
  it('rejects a bad mode', async () => {
    assert.equal(await run(['--mode', 'maybe']), 2)
  })
})
