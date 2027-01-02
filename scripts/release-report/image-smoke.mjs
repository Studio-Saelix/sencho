#!/usr/bin/env node
/**
 * Start one Sencho image and check that it is the release it claims to be:
 * it boots, answers its health endpoint, reports the expected version and
 * signs a user in. With --repository it first pulls the image from that
 * registry by digest and checks its tag and signature.
 *
 * Report only: it writes what it saw and exits 1 on a failed check, and the
 * workflows run it where that exit code cannot stop or change a publish. The
 * container gets no Docker socket, no host mount and no credentials.
 *
 *   --kind <name> --leg <name> --out <file> --expect-version <X.Y.Z|vX.Y.Z>
 *   then either --image <local ref>
 *   or          --repository <repo> --digest <sha256:...> [--expect-revision <sha>]
 */

import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { describeImage, hostPlatform, platformDigest, readManifest, run } from './docker.mjs'
import {
  SIGNING_ISSUER, buildReport, countImageSignatures, publish, renderReport,
  requireDigest, requireVersion, signingIdentity,
} from './report.mjs'

const HEALTH_TIMEOUT_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000

const COMMON_EXCLUSIONS = [
  'Sign-in goes through the HTTP endpoints the sign-in page uses; no browser is opened.',
  'The container has no Docker socket, so stack operations are not exercised.',
  'Upgrade from an earlier release, remote nodes and mixed versions are not exercised.',
]

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

async function call(base, path, { method = 'GET', body, cookie } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

export async function checkHealth(base, timeoutMs = HEALTH_TIMEOUT_MS) {
  const started = Date.now()
  let last = 'no response'
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await call(base, '/api/health')
      const body = await res.json()
      if (res.status === 200 && body.status === 'ok') return `ok after ${Math.round((Date.now() - started) / 1000)}s`
      last = `HTTP ${res.status}, status ${body.status}`
    } catch (error) {
      last = error.message
    }
    await sleep(1_000)
  }
  throw new Error(`not healthy within ${timeoutMs / 1000}s: ${last}`)
}

export async function checkVersion(base, expected) {
  const res = await call(base, '/api/meta')
  expect(res.status === 200, `/api/meta answered ${res.status}`)
  const { version } = await res.json()
  expect(version === expected, `reports ${version}, expected ${expected}`)
  return version
}

/** Create a throwaway admin, then prove the sign-in accepts it and refuses a wrong password. */
export async function checkLogin(base) {
  const username = 'release-check'
  const password = randomBytes(18).toString('base64url')

  const setup = await call(base, '/api/auth/setup', { method: 'POST', body: { username, password, confirmPassword: password } })
  expect(setup.ok, `first-run setup answered ${setup.status}`)

  const wrong = await call(base, '/api/auth/login', { method: 'POST', body: { username, password: `${password}x` } })
  expect(wrong.status === 401, `a wrong password answered ${wrong.status}, expected 401`)

  const login = await call(base, '/api/auth/login', { method: 'POST', body: { username, password } })
  expect(login.status === 200, `sign-in answered ${login.status}`)
  const cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]).find((value) => value.startsWith('sencho_token='))
  expect(cookie, 'sign-in set no session cookie')

  const session = await call(base, '/api/auth/check', { cookie })
  expect(session.status === 200, `the new session answered ${session.status}`)
  expect((await session.json()).user?.username === username, 'the session belongs to another user')

  const anonymous = await call(base, '/api/auth/check')
  expect(anonymous.status === 401, `a request with no session answered ${anonymous.status}, expected 401`)
  return 'signed in as a throwaway admin; a wrong password and a missing session were refused'
}

async function pull(ref, platform) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      run('docker', ['pull', '--quiet', '--platform', platform, ref], { timeoutMs: 180_000 })
      return `pulled for ${platform}`
    } catch (error) {
      if (attempt === 3) throw error
      await sleep(attempt * 5_000)
    }
  }
}

function checkTag(repository, version, digest) {
  const tagged = readManifest(`${repository}:${version}`).digest
  expect(tagged === digest, `${repository}:${version} is ${tagged}`)
  return `${repository}:${version} is this digest`
}

function checkSignature(ref, version, digest) {
  const identity = signingIdentity(version)
  const json = run('cosign', [
    'verify', ref, '--output', 'json',
    '--certificate-identity-regexp', identity,
    '--certificate-oidc-issuer', SIGNING_ISSUER,
  ], { timeoutMs: 120_000 })
  const signatures = countImageSignatures(json, digest)
  expect(signatures > 0, 'attestations verified, but there is no image signature for this digest')
  return `${signatures} image signature(s) by ${identity}`
}

async function main() {
  const { values: args } = parseArgs({
    options: Object.fromEntries(
      ['kind', 'leg', 'out', 'image', 'repository', 'digest', 'expect-version', 'expect-revision']
        .map((name) => [name, { type: 'string' }]),
    ),
  })
  const version = requireVersion(args['expect-version'])
  const digest = args.repository ? requireDigest(args.digest) : null
  const image = digest ? `${args.repository}@${digest}` : args.image
  if (!args.kind || !args.leg || !args.out || !image) throw new Error('--kind, --leg, --out and --image or --repository are required')

  const platform = hostPlatform()
  const container = `sencho-report-${randomBytes(6).toString('hex')}`
  const checks = []
  let described = {}
  let platformManifest = null
  let blockedBy = null
  // `blocks` marks a check the later ones depend on: once it fails, they are
  // recorded as not run instead of repeating its error.
  const check = async (name, fn, { blocks = false } = {}) => {
    if (blockedBy) {
      checks.push({ name, status: 'not-run', detail: `${blockedBy} failed` })
      return
    }
    try {
      checks.push({ name, status: 'pass', detail: await fn() })
    } catch (error) {
      checks.push({ name, status: 'fail', detail: error.message })
      if (blocks) blockedBy = name
    }
  }

  const removeContainer = () => {
    try {
      run('docker', ['rm', '--force', '--volumes', container])
    } catch (error) {
      console.error(`cleanup: ${error.message}`)
    }
  }
  const interrupted = () => { removeContainer(); process.exit(1) }
  process.once('SIGTERM', interrupted)
  process.once('SIGINT', interrupted)

  if (digest) {
    // The registry checks do not need the image, so they run before the pull can block the rest.
    await check('version tag resolves to the digest', () => checkTag(args.repository, version, digest))
    await check('platform manifest', () => { platformManifest = platformDigest(image, platform); return platformManifest })
    await check('cosign signature', () => checkSignature(image, version, digest))
    await check('pull by digest', () => pull(image, platform), { blocks: true })
  }
  await check('native platform', () => {
    described = describeImage(image)
    expect(described.platform === platform, `image is ${described.platform}, runner is ${platform}`)
    return `${platform} image on a ${platform} runner`
  }, { blocks: true })
  if (args['expect-revision']) {
    await check('built from the release commit', () => {
      expect(described.imageRevision === args['expect-revision'], `revision label is ${described.imageRevision}`)
      return described.imageRevision
    })
  }

  let base
  await check('container startup', () => {
    run('docker', ['run', '--detach', '--name', container, '--publish', '127.0.0.1::1852', image])
    base = `http://${run('docker', ['port', container, '1852/tcp']).split('\n')[0]}`
    return 'started'
  }, { blocks: true })
  await check('health endpoint', () => checkHealth(base), { blocks: true })
  await check('reported version', () => checkVersion(base, version))
  await check('sign-in', () => checkLogin(base))
  await check('still running after the checks', () => {
    const state = run('docker', ['inspect', '--format', '{{.State.Status}} {{.RestartCount}}', container])
    expect(state === 'running 0', `state is ${state}`)
    return 'running, no restart'
  })

  if (base && checks.some((entry) => entry.status === 'fail')) {
    try {
      console.log(run('docker', ['logs', '--tail', '200', container]))
    } catch (error) {
      console.error(`container logs: ${error.message}`)
    }
  }
  removeContainer()

  const exclusions = digest
    ? [
        ...COMMON_EXCLUSIONS,
        'Only the full version tag is checked. The latest and X.Y tags are not: they move to newer releases, so an older version need not match them.',
        'SBOM and VEX attestations and the recovery helper image are not verified.',
      ]
    : [
        ...COMMON_EXCLUSIONS,
        'linux/arm64 is not covered before publication: that image is only built by the multi-platform push.',
        'The pushed image is a separate multi-platform build of the same commit and inputs, so its digest and labels differ from this one.',
      ]
  const report = buildReport({
    kind: args.kind, leg: args.leg, image, digest, platformDigest: platformManifest, version, ...described, platform, checks, exclusions,
  })
  publish(args.out, report, renderReport(report))
  process.exitCode = report.verdict === 'pass' ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
