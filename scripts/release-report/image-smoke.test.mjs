/**
 * Runs image-smoke.mjs against a stand-in app server, with stub docker and
 * cosign commands on PATH. No Docker daemon is used.
 *
 * Run: node --test scripts/release-report/image-smoke.test.mjs
 */

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hostPlatform } from './docker.mjs'
import { SIGNING_ISSUER } from './report.mjs'

const script = fileURLToPath(new URL('./image-smoke.mjs', import.meta.url))
const DIGEST = `sha256:${'a'.repeat(64)}`
const SIGNATURE = 'https://sigstore.dev/cosign/sign/v1'
const SIGNER = 'https://github.com/Studio-Saelix/sencho/.github/workflows/docker-publish.yml@refs/tags/v0.99.0'
const [, arch] = hostPlatform().split('/')

const STUB = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const { basename } = require('node:path')
const args = process.argv.slice(2)
const tool = basename(process.argv[1])
appendFileSync(process.env.STUB_LOG, tool + ' ' + args.join(' ') + '\\n')
const out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value))
const fail = (message) => { console.error(message); process.exit(1) }
if (tool === 'cosign') {
  const flag = (name) => args[args.indexOf(name) + 1]
  const signer = new RegExp(flag('--certificate-identity-regexp')).test(process.env.STUB_SIGNER)
  if (!signer || flag('--certificate-oidc-issuer') !== '${SIGNING_ISSUER}') fail('no matching signatures')
  out([{ critical: { type: process.env.STUB_ENTRY, image: { 'docker-manifest-digest': '${DIGEST}' } } }])
} else if (args[0] === 'pull' && process.env.STUB_PULL_FAILS) fail('denied')
else if (args[0] === 'run' && process.env.STUB_RUN_FAILS) fail('cannot start')
else if (args[0] === 'image') out([{ Id: 'sha256:id', Os: 'linux', Architecture: process.env.STUB_ARCH, Config: { Labels: { 'org.opencontainers.image.revision': 'rev1' } } }])
else if (args[0] === 'buildx') out({ digest: args[3] === 'saelix/sencho:0.99.0' ? process.env.STUB_TAG_DIGEST : '${DIGEST}', manifests: [{ digest: 'sha256:other', platform: { os: 'linux', architecture: 's390x' } }, { digest: 'sha256:native', platform: { os: 'linux', architecture: '${arch}' } }] })
else if (args[0] === 'port') out('127.0.0.1:' + process.env.STUB_PORT)
else if (args[0] === 'inspect') out(process.env.STUB_STATE)
`

/** Loaded before the script: every wait ends at once, and the clock moves as if it had passed. */
const NO_WAITING = `
import { syncBuiltinESMExports } from 'node:module'
import timers from 'node:timers/promises'
const now = Date.now
let waited = 0
Date.now = () => now() + waited
timers.setTimeout = async (ms) => { waited += ms }
syncBuiltinESMExports()
`

/** The endpoints the check reads. `acceptAnyPassword` and `unhealthy` break it on purpose. */
function appServer(behaviour) {
  let account
  return http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : {}
    const send = (status, value, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value))
    if (req.url === '/api/health') return behaviour.unhealthy ? send(503, { status: 'starting' }) : send(200, { status: 'ok' })
    if (req.url === '/api/meta') return send(200, { version: '0.99.0' })
    if (req.url === '/api/auth/setup') { account = body; return send(200, {}) }
    if (req.url === '/api/auth/login') {
      if (body.password !== account.password && !behaviour.acceptAnyPassword) return send(401, {})
      return send(200, {}, { 'set-cookie': 'sencho_token=session; Path=/; HttpOnly' })
    }
    if (req.headers.cookie !== 'sencho_token=session') return send(401, {})
    return send(200, { user: { username: account.username } })
  })
}

describe('image-smoke', () => {
  const behaviour = {}
  const server = appServer(behaviour)
  let dir

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'image-smoke-'))
    for (const tool of ['docker', 'cosign']) {
      writeFileSync(join(dir, tool), STUB)
      chmodSync(join(dir, tool), 0o755)
    }
    writeFileSync(join(dir, 'no-waiting.mjs'), NO_WAITING)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
  after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const PUBLISHED = ['--repository', 'saelix/sencho', '--digest', DIGEST, '--expect-revision', 'rev1']
  async function smoke({ args = PUBLISHED, version = 'v0.99.0', env = {} } = {}) {
    const out = join(dir, 'report.json')
    const log = join(dir, 'log')
    rmSync(out, { force: true })
    writeFileSync(log, '')
    const child = spawn(process.execPath, ['--import', pathToFileURL(join(dir, 'no-waiting.mjs')).href, script, '--kind', 'k', '--leg', 'l', '--out', out, '--expect-version', version, ...args], {
      env: {
        ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GITHUB_STEP_SUMMARY: '',
        STUB_LOG: log, STUB_PORT: String(server.address().port), STUB_ARCH: arch, STUB_ENTRY: SIGNATURE,
        STUB_SIGNER: SIGNER, STUB_TAG_DIGEST: DIGEST, STUB_STATE: 'running 0', ...env,
      },
      stdio: 'ignore',
    })
    const code = await new Promise((resolve) => child.on('close', resolve))
    const report = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null
    return { code, report, commands: readFileSync(log, 'utf8'), status: (name) => report.checks.find((check) => check.name === name)?.status }
  }

  it('passes a published image, pulled by digest, and removes the container', async () => {
    const r = await smoke()
    assert.equal(r.code, 0, JSON.stringify(r.report?.checks))
    assert.equal(r.report.verdict, 'pass')
    assert.equal(r.report.digest, DIGEST)
    assert.equal(r.report.platformDigest, 'sha256:native')
    assert.equal(r.report.platform, hostPlatform())
    assert.match(r.commands, new RegExp(`docker pull --quiet --platform ${hostPlatform()} saelix/sencho@${DIGEST}`))
    assert.match(r.commands, new RegExp(`cosign verify saelix/sencho@${DIGEST} `))
    assert.match(r.commands, /docker rm --force/)
    assert.ok(r.report.exclusions.some((text) => text.includes('latest and X.Y tags are not')))
  })

  it('checks a local build without reading a registry or a signature', async () => {
    const r = await smoke({ args: ['--image', 'localhost/sencho:release-scan'] })
    assert.equal(r.code, 0, JSON.stringify(r.report?.checks))
    assert.equal(r.report.digest, null)
    assert.doesNotMatch(r.commands, /docker pull|buildx|cosign/)
    assert.ok(r.report.exclusions.some((text) => text.includes('linux/arm64 is not covered')))
  })

  it('fails on another version and still records the sign-in', async () => {
    const r = await smoke({ version: '0.100.0' })
    assert.equal(r.code, 1)
    assert.equal(r.status('reported version'), 'fail')
    assert.equal(r.status('sign-in'), 'pass')
  })

  it('fails when only attestations are signed', async () => {
    const r = await smoke({ env: { STUB_ENTRY: 'https://openvex.dev/ns' } })
    assert.equal(r.code, 1)
    assert.equal(r.status('cosign signature'), 'fail')
  })

  for (const [reason, name, options] of [
    ['the version tag is another digest', 'version tag resolves to the digest', { env: { STUB_TAG_DIGEST: `sha256:${'b'.repeat(64)}` } }],
    ['another workflow signed the image', 'cosign signature', { env: { STUB_SIGNER: SIGNER.replace('docker-publish', 'docker-dev') } }],
    ['the image was built from another commit', 'built from the release commit', { args: [...PUBLISHED.slice(0, -1), 'rev2'] }],
    ['the container restarted', 'still running after the checks', { env: { STUB_STATE: 'running 1' } }],
  ]) {
    it(`fails when ${reason}, and only on that check`, async () => {
      const r = await smoke(options)
      assert.equal(r.code, 1)
      assert.deepEqual(r.report.checks.filter((check) => check.status !== 'pass').map((check) => check.name), [name])
    })
  }

  for (const [name, options] of [
    ['pull by digest', { env: { STUB_PULL_FAILS: '1' } }],
    ['container startup', { env: { STUB_RUN_FAILS: '1' } }],
    ['health endpoint', { unhealthy: true }],
  ]) {
    it(`fails when this fails and runs no later check: ${name}`, async () => {
      behaviour.unhealthy = options.unhealthy
      try {
        const r = await smoke(options)
        assert.equal(r.code, 1)
        assert.equal(r.status(name), 'fail')
        const later = r.report.checks.slice(r.report.checks.findIndex((check) => check.name === name) + 1)
        assert.ok(later.length > 0)
        for (const check of later) assert.equal(check.status, 'not-run', check.name)
        assert.match(r.commands, /docker rm --force/)
      } finally {
        behaviour.unhealthy = false
      }
    })
  }

  it('fails an emulated image and runs nothing after it', async () => {
    const r = await smoke({ env: { STUB_ARCH: 'riscv64' } })
    assert.equal(r.code, 1)
    assert.equal(r.status('native platform'), 'fail')
    assert.equal(r.status('sign-in'), 'not-run')
    assert.doesNotMatch(r.commands, /docker run/)
  })

  it('fails when the sign-in accepts a wrong password', async () => {
    behaviour.acceptAnyPassword = true
    try {
      const r = await smoke()
      assert.equal(r.code, 1)
      assert.equal(r.status('sign-in'), 'fail')
    } finally {
      behaviour.acceptAnyPassword = false
    }
  })

  it('refuses a tag in place of a digest', async () => {
    const r = await smoke({ args: ['--repository', 'saelix/sencho', '--digest', 'latest'] })
    assert.notEqual(r.code, 0)
    assert.equal(r.commands, '')
  })
})
