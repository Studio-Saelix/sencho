#!/usr/bin/env node

/**
 * Fails (or warns) when the Node runtime inside an image is behind the latest
 * Node security release for the same major line.
 *
 * Trivy has no Node runtime analyzer, so the image scan gates cannot see the
 * version of the `node` binary itself. This check reads the version from the
 * image, compares it with https://nodejs.org/dist/index.json (entries carry a
 * `security` flag), and prints the image Node version, the image OpenSSL
 * version and the latest security release, so release evidence can quote them.
 *
 * Usage:
 *   node scripts/check-node-runtime.mjs --image <ref> [--platform linux/arm64]
 *     [--label amd64] [--mode fail|warn] [--index-file <path>]
 *   node scripts/check-node-runtime.mjs --dockerfile Dockerfile ...
 *     reads the runtime image from the last FROM line of the Dockerfile
 *   node scripts/check-node-runtime.mjs --node-version v26.15.0 --openssl 3.5.4 ...
 *     skips docker and checks the given values
 *
 * Modes:
 *   fail (default) exits 1 when the runtime is behind a security release.
 *   warn           prints a warning annotation and exits 0.
 *
 * An unreachable or malformed index.json never passes silently: it prints a
 * warning annotation and exits 0 in both modes, because the verdict is unknown
 * and a nodejs.org outage must not block an unrelated PR or a release re-run.
 * An image whose version cannot be read exits 1 in both modes.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export const INDEX_URL = 'https://nodejs.org/dist/index.json'

export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim())
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

/** The newest security release of one major line, or null when it has none. */
export function latestSecurityRelease(index, major) {
  let best = null
  for (const entry of index) {
    const version = parseVersion(entry?.version)
    if (!version || version.major !== major || entry.security !== true) continue
    if (!best || compareVersions(version, best.parsed) > 0) {
      best = { parsed: version, version: entry.version, date: entry.date ?? '' }
    }
  }
  return best
}

/**
 * Pure verdict. `behind` is true only when a security release of the same major
 * line is newer than the image. A newer non-security release never counts.
 */
export function evaluate(imageVersion, index) {
  const image = parseVersion(imageVersion)
  if (!image) return { status: 'unreadable', imageVersion }
  if (!Array.isArray(index)) return { status: 'index-invalid' }
  const latest = latestSecurityRelease(index, image.major)
  if (!latest) return { status: 'no-security-release', major: image.major }
  const behind = compareVersions(image, latest.parsed) < 0
  return {
    status: behind ? 'behind' : 'current',
    latest: latest.version,
    latestDate: latest.date,
  }
}

/** Fetches index.json with a timeout and a few retries. Returns the array or throws. */
export async function fetchIndex(fetchImpl = fetch, { attempts = 3, timeoutMs = 15000, delayMs = 2000, url = INDEX_URL } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = await res.json()
      if (!Array.isArray(body)) throw new Error('index.json is not an array')
      return body
    } catch (err) {
      lastError = err
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
  throw lastError
}

/** The runtime image of a Dockerfile: the reference of its last FROM line. */
export function lastFromRef(dockerfile) {
  let ref = null
  for (const line of dockerfile.split(/\r?\n/)) {
    const match = /^\s*FROM\s+(?:--\S+\s+)*(\S+)/i.exec(line)
    if (match) ref = match[1]
  }
  return ref
}

function readFromImage(image, platform) {
  const args = ['run', '--rm']
  if (platform) args.push('--platform', platform)
  args.push('--entrypoint', 'node', image, '-p', 'process.version + " " + process.versions.openssl')
  const out = execFileSync('docker', args, { encoding: 'utf8' }).trim()
  const [version, openssl] = out.split(/\s+/)
  return { version, openssl: openssl ?? 'unknown' }
}

function annotate(level, message) {
  console.log(process.env.GITHUB_ACTIONS ? `::${level}::${message}` : `${level.toUpperCase()}: ${message}`)
}

function parseArgs(argv) {
  const opts = { mode: 'fail' }
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!key?.startsWith('--') || value === undefined) throw new Error(`bad argument: ${key}`)
    opts[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value
  }
  if (opts.mode !== 'fail' && opts.mode !== 'warn') throw new Error('--mode must be fail or warn')
  return opts
}

export async function run(argv, { fetchImpl = fetch, fetchOptions = {}, read = readFromImage, readFile = readFileSync } = {}) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (err) {
    console.error(err.message)
    return 2
  }

  let runtime
  const label = opts.label ?? opts.platform ?? 'image'
  try {
    if (opts.nodeVersion) {
      runtime = { version: opts.nodeVersion, openssl: opts.openssl ?? 'unknown' }
    } else {
      const image = opts.image ?? lastFromRef(readFile(opts.dockerfile, 'utf8'))
      if (!image) throw new Error('no --image, --dockerfile or --node-version given')
      runtime = read(image, opts.platform)
    }
  } catch (err) {
    annotate('error', `[${label}] could not read the Node runtime version: ${err.message}`)
    return 1
  }

  let index
  try {
    index = opts.indexFile ? JSON.parse(readFile(opts.indexFile, 'utf8')) : await fetchIndex(fetchImpl, fetchOptions)
  } catch (err) {
    console.log(`[${label}] image Node ${runtime.version}, OpenSSL ${runtime.openssl}`)
    annotate('warning', `[${label}] could not read the Node release index (${err.message}); the runtime was NOT checked against security releases`)
    return 0
  }

  const verdict = evaluate(runtime.version, index)
  console.log(`[${label}] image Node ${runtime.version}, OpenSSL ${runtime.openssl}`)
  switch (verdict.status) {
    case 'unreadable':
      annotate('error', `[${label}] unrecognised Node version "${runtime.version}"`)
      return 1
    case 'index-invalid':
      annotate('warning', `[${label}] the Node release index has an unexpected shape; the runtime was NOT checked`)
      return 0
    case 'no-security-release':
      console.log(`[${label}] the release index lists no security release for the v${verdict.major} line`)
      return 0
    case 'current':
      console.log(`[${label}] latest Node security release: ${verdict.latest} (${verdict.latestDate}); the image is not behind it`)
      return 0
    default: {
      const message = `[${label}] the image runs Node ${runtime.version} but ${verdict.latest} (${verdict.latestDate}) is a newer security release of the same line`
      console.log(`[${label}] latest Node security release: ${verdict.latest} (${verdict.latestDate})`)
      annotate(opts.mode === 'warn' ? 'warning' : 'error', message)
      return opts.mode === 'warn' ? 0 : 1
    }
  }
}

const runningDirectly = process.argv[1]?.endsWith('check-node-runtime.mjs')
if (runningDirectly) {
  process.exit(await run(process.argv.slice(2)))
}
