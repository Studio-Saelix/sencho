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
 * An unknown verdict never passes silently. Unknown means the index is
 * unreachable, is not an array, is empty, or lists no security release for the
 * image's major line. In warn mode it prints a warning annotation and exits 0.
 * In fail mode it prints the same annotation as an error and exits 1, so a
 * release cannot ship unchecked. Two recorded overrides turn that failure into
 * a warning:
 *   --override <reason>   or the NODE_RUNTIME_CHECK_OVERRIDE environment
 *                         variable, for a nodejs.org outage. The reason is
 *                         printed so the release audit can quote it.
 *   --index-file <path>   a pinned index snapshot, read instead of the network.
 * An image whose version cannot be read exits 1 in both modes, and so does a
 * Dockerfile whose final stage installs or copies its own node (the arm64
 * check reads the runtime base image, so that would make it read the wrong one).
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

/**
 * Lines of the final Dockerfile stage that bring in a node other than the base
 * image's: an apk install of nodejs or a copied `node` binary. A copied
 * node_modules directory is fine.
 */
export function finalStageNodeViolations(dockerfile) {
  const joined = dockerfile.replace(/\\\r?\n/g, ' ')
  const lines = joined.split(/\r?\n/)
  let start = 0
  lines.forEach((line, i) => {
    if (/^\s*FROM\s/i.test(line)) start = i
  })
  return lines
    .slice(start + 1)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('#'))
    .filter(
      (line) =>
        /\bapk\s+(?:\S+\s+)*?add\b.*(?:^|[\s'"])(?:nodejs|nodejs-current|node)(?:[=<>~][^\s]*)?(?:['"\s]|$)/.test(line) ||
        (/^(?:COPY|ADD)\s/i.test(line) && /(?:^|[\s/])node(?:\s|$)/.test(line)),
    )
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

  const label = opts.label ?? opts.platform ?? 'image'
  const override = (opts.override ?? process.env.NODE_RUNTIME_CHECK_OVERRIDE ?? '').trim()

  if (opts.dockerfile) {
    const violations = finalStageNodeViolations(readFile(opts.dockerfile, 'utf8'))
    if (violations.length > 0) {
      annotate('error', `[${label}] the final Dockerfile stage brings in its own node (${violations.join(' | ')}); the arm64 check reads the runtime base image and would read the wrong runtime`)
      return 1
    }
  }

  let runtime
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
  console.log(`[${label}] image Node ${runtime.version}, OpenSSL ${runtime.openssl}`)
  if (opts.indexFile) console.log(`[${label}] using the pinned Node release index snapshot ${opts.indexFile}`)

  // The verdict is unknown: warn mode warns, fail mode fails unless overridden.
  const unknown = (why) => {
    const message = `[${label}] the runtime was NOT checked against Node security releases: ${why}`
    if (opts.mode === 'warn') {
      annotate('warning', message)
      return 0
    }
    if (override) {
      annotate('warning', `${message}. Overridden by NODE_RUNTIME_CHECK_OVERRIDE: ${override}`)
      return 0
    }
    annotate('error', `${message}. Fix the cause and re-run, or record an override with NODE_RUNTIME_CHECK_OVERRIDE=<reason>`)
    return 1
  }

  let index
  try {
    index = opts.indexFile ? JSON.parse(readFile(opts.indexFile, 'utf8')) : await fetchIndex(fetchImpl, fetchOptions)
  } catch (err) {
    return unknown(`could not read the Node release index (${err.message})`)
  }

  const verdict = evaluate(runtime.version, index)
  switch (verdict.status) {
    case 'unreadable':
      annotate('error', `[${label}] unrecognised Node version "${runtime.version}"`)
      return 1
    case 'index-invalid':
      return unknown('the Node release index is not an array')
    case 'no-security-release':
      return unknown(`the release index lists no security release for the v${verdict.major} line`)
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
