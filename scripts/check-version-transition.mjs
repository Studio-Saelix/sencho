#!/usr/bin/env node

/**
 * Fails a pull request that carries an unapproved version transition.
 *
 * release-please computes the next version from conventional commits on main.
 * This repository ships pre-1.0 with feature-driven minors: a compatible
 * `feat:` proposes the next minor (0.98.7 to 0.99.0) and `fix:`, `perf:`,
 * `security:` and `revert:` propose the next patch (0.98.7 to 0.98.8). A
 * breaking change is an approved minor before 1.0, not an automatic major.
 * `Release-As` overrides, breaking markers and every major step, including the
 * step into 1.0.0, remain maintainer decisions.
 *
 * This check detects exactly the markers release-please treats as a breaking
 * change or an exact version and requires the `version-transition-approved`
 * label before one can pass. It deliberately does not calculate the published
 * version: release-please stays the only version engine. It does derive the
 * natural candidate from the commits since the last release, so a feature-led
 * minor passes without a label while an override or an unapproved breaking
 * change does not.
 *
 * The release PR is the exception. release-please derives its version from the
 * commits already on main, not from markers in its own body, so for that PR
 * the check compares the base manifest with the proposed manifest and with the
 * commits since the base tag. A feature-led minor passes, a patch step passes,
 * a downgrade fails closed, and a breaking change, an exact-version override,
 * or an unreadable candidate needs the label. Scanning every commit message
 * (not only the release PR's own commit) also closes the gap where a
 * `BEGIN_COMMIT_OVERRIDE` added to an already-merged PR can add a breaking note
 * with no new commit to review.
 *
 * Usage:
 *   PR_TITLE=... PR_BODY=... PR_AUTHOR=... PR_HEAD_REF=... PR_APPROVED=...
 *   PR_COMMITS_FILE=... node scripts/check-version-transition.mjs
 *
 * Exits 0 when the pull request is a compatible change or carries an approval,
 * and 1 with an explanation when it does not, when a marker is unapproved, or
 * when an input it needs cannot be read.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const MANIFEST_FILE = '.release-please-manifest.json'
const MANIFEST_REF = 'origin/main'
const RELEASE_PR_AUTHOR = 'sencho-quartermaster[bot]'
const RELEASE_BRANCH_PREFIX = 'release-please--'
const APPROVAL_LABEL = 'version-transition-approved'

// A conventional subject with a `!` immediately before the colon. Any type and
// any scope counts, including `feature!`, which release-please aliases to
// `feat`, and any type text the bundled parser accepts before the bang.
const BREAKING_SUBJECT = /^[^\s()!:]+(?:\([^()]*\))?!:/

// The two footer spellings the Conventional Commits specification allows. A
// footer separates its token with ":" or " #", the two forms the parser
// release-please bundles accepts, so a valid footer cannot slip past the scan.
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE(?::| #)/i

// release-please's exact-version override note.
const RELEASE_AS = /^Release[- ]As(?::| #)/i

// The heading release-please writes above a breaking-change note. A release PR
// body is the generated notes, so this is where a merged `BEGIN_COMMIT_OVERRIDE`
// shows up when it added no commit of its own.
const BREAKING_NOTES = /^#{1,6}\s*(?:⚠\ufe0f?\s*)?BREAKING CHANGES?\b/i

// Conventional Commit subject: type, optional scope, optional breaking bang.
const CONVENTIONAL_SUBJECT = /^([A-Za-z][A-Za-z0-9_-]*)(?:\([^()]*\))?(!)?:/

// Types release-please reads as a feature release, a patch release, or no
// release of their own. Unknown types stay no-bump; release-please would leave
// them out of a version decision too.
const FEATURE_TYPES = new Set(['feat', 'feature'])
const PATCH_TYPES = new Set(['fix', 'perf', 'revert', 'security', 'deps'])

// One leading list marker, so a bullet cannot hide a footer from the scan.
const LIST_MARKER = /^(?:[-*]\s*|\d+\.\s*)/

const BUMP_RANK = { none: 0, patch: 1, minor: 2, major: 3 }

function collectMarkers(text, where, found) {
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim().replace(LIST_MARKER, '')
    if (
      BREAKING_SUBJECT.test(line) ||
      BREAKING_FOOTER.test(line) ||
      RELEASE_AS.test(line)
    ) {
      found.push({ where, line })
    }
  }
}

/**
 * Scan the title, the body, and every full commit message for the markers
 * release-please reads as a breaking change or an exact version.
 *
 * The body is scanned in full, including `BEGIN_COMMIT_OVERRIDE` blocks and
 * fenced text: release-please reads the override block as the commit, so a
 * marker inside one counts. Each line is trimmed and one leading `-`, `*`, or
 * numbered list marker is stripped, so formatting cannot hide a marker.
 */
export function findMarkers({ title = '', body = '', commits = [] } = {}) {
  const found = []

  collectMarkers(title, 'title', found)
  collectMarkers(body, 'body', found)

  for (const commit of commits ?? []) {
    collectMarkers(commit, 'commit', found)
  }

  return found
}

/** True when the release-please generated notes carry a breaking-change heading. */
export function hasBreakingNotes(body) {
  return String(body ?? '')
    .split(/\r?\n/)
    .some((line) => BREAKING_NOTES.test(line.trim()))
}

/** True when one commit message carries a breaking subject or footer. */
function hasBreakingLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .some((rawLine) => {
      const line = rawLine.trim().replace(LIST_MARKER, '')
      return BREAKING_SUBJECT.test(line) || BREAKING_FOOTER.test(line)
    })
}

/**
 * True when the candidate carries a breaking change in a commit, in the PR
 * body, or in the generated release notes. Used by the release PR decision,
 * which otherwise reads only manifests.
 */
export function hasBreakingChange({ commits = [], body = '' } = {}) {
  return hasBreakingNotes(body) || (commits ?? []).some((commit) => hasBreakingLine(commit))
}

/** Exact-version override lines found in the candidate's commits. */
export function findReleaseAs(commits = []) {
  const found = []
  for (const commit of commits ?? []) {
    for (const rawLine of String(commit).split(/\r?\n/)) {
      const line = rawLine.trim().replace(LIST_MARKER, '')
      if (RELEASE_AS.test(line)) found.push(line)
    }
  }
  return found
}

/**
 * A release PR is one opened by the release app on a release branch. Both
 * halves are required: a conventional release title alone is not enough, and
 * neither is a matching branch or a matching author on its own.
 */
export function isReleasePr({ author = '', headRef = '' } = {}) {
  return (
    author === RELEASE_PR_AUTHOR &&
    typeof headRef === 'string' &&
    headRef.startsWith(RELEASE_BRANCH_PREFIX)
  )
}

/**
 * The root package version from a parsed release-please manifest, or null when
 * it cannot be read. Every caller treats null as a hard failure.
 */
export function manifestVersion(manifest) {
  const version = manifest?.['.']
  return typeof version === 'string' ? version : null
}

function parseVersionParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(version ?? '').trim(),
  )

  if (!match) {
    return null
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

export function parseVersion(version) {
  const parts = parseVersionParts(version)
  return parts
    ? { major: parts.major, minor: parts.minor, patch: parts.patch }
    : null
}

/**
 * Numeric SemVer precedence, including numeric pre-release identifiers. A
 * string comparison would order 0.100.0 before 0.99.0; this orders components
 * as numbers. Returns null when either version cannot be parsed.
 */
export function compareVersions(a, b) {
  const left = parseVersionParts(a)
  const right = parseVersionParts(b)

  if (!left || !right) {
    return null
  }

  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) {
      return left[key] > right[key] ? 1 : -1
    }
  }

  if (left.prerelease.length === 0 && right.prerelease.length > 0) return 1
  if (left.prerelease.length > 0 && right.prerelease.length === 0) return -1

  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let i = 0; i < length; i++) {
    const l = left.prerelease[i]
    const r = right.prerelease[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/.test(l)
    const rn = /^\d+$/.test(r)
    if (ln && rn) return Number(l) > Number(r) ? 1 : -1
    return l > r ? 1 : -1
  }

  return 0
}

/**
 * Which digit moved between two versions: `major`, `minor`, `patch`, or `none`.
 * Returns null when either version cannot be parsed, so an unreadable manifest
 * can never be mistaken for a compatible step.
 */
export function versionTransition(baseVersion, headVersion) {
  const base = parseVersion(baseVersion)
  const head = parseVersion(headVersion)

  if (!base || !head) {
    return null
  }

  if (head.major !== base.major) {
    return 'major'
  }

  if (head.minor !== base.minor) {
    return 'minor'
  }

  if (head.patch !== base.patch) {
    return 'patch'
  }

  return 'none'
}

/**
 * The natural release-please bump for a candidate. A breaking change is a
 * minor before 1.0 (matching `bump-minor-pre-major`) and a major after it. A
 * feature is a minor. Fix, performance, security, revert and dependency
 * commits are a patch. Internal-only changes are no bump. A mixed candidate
 * takes the highest bump once.
 */
export function releaseBump(commits = [], { preMajor = true } = {}) {
  let bump = 'none'

  for (const commit of commits ?? []) {
    const subject = String(commit).split(/\r?\n/)[0].trim()
    const match = CONVENTIONAL_SUBJECT.exec(subject)
    let next = 'none'

    if (hasBreakingLine(commit)) {
      next = preMajor ? 'minor' : 'major'
    } else if (match && FEATURE_TYPES.has(match[1].toLowerCase())) {
      next = 'minor'
    } else if (match && PATCH_TYPES.has(match[1].toLowerCase())) {
      next = 'patch'
    }

    if (BUMP_RANK[next] > BUMP_RANK[bump]) {
      bump = next
    }
  }

  return bump
}

/**
 * Apply a bump to a base version with numeric components. `none` returns the
 * base's numeric core. Returns null for an unreadable base.
 */
export function nextVersion(baseVersion, bump = 'none') {
  const base = parseVersion(baseVersion)
  if (!base) return null

  if (bump === 'major') return `${base.major + 1}.0.0`
  if (bump === 'minor') return `${base.major}.${base.minor + 1}.0`
  if (bump === 'patch') return `${base.major}.${base.minor}.${base.patch + 1}`
  return `${base.major}.${base.minor}.${base.patch}`
}

function isApproved(approved) {
  return approved === true || approved === 'true'
}

function markerFailure(markers) {
  const lines = markers.map((marker) => `  ${marker.where}: ${marker.line}`)

  return [
    'This pull request carries a breaking marker or an exact-version override,',
    'and no maintainer has approved a version transition.',
    '',
    'Found:',
    ...lines,
    '',
    'release-please reads these markers as a breaking change or an exact',
    'version:',
    '  a conventional subject with "!" before the colon, such as feat!: or fix(x)!:',
    '  a BREAKING CHANGE or BREAKING-CHANGE footer, separated by ":" or " #"',
    '  a Release-As or Release As override, separated by ":" or " #"',
    '',
    'A compatible feature is fine without a marker: it proposes the next minor.',
    'If this change really is a version transition, a maintainer applies the',
    `${APPROVAL_LABEL} label to this pull request.`,
  ].join('\n')
}

function releaseTransitionFailure(baseVersion, headVersion, transition, details) {
  const lines = [
    `This release pull request proposes ${headVersion} from ${baseVersion}, a`,
    `${transition} version transition, and no maintainer has approved it.`,
    '',
  ]

  if (transition === 'major') {
    lines.push(
      'A major step, including the step into 1.0.0, needs recorded founder',
      'approval as well as the label. General availability is not automatic.',
      '',
    )
  }

  if (details.exactOverride) {
    lines.push(
      'The candidate carries an explicit Release-As override, which stays a',
      'maintainer decision even when it matches the natural next version.',
      '',
    )
  }

  if (details.override) {
    lines.push(
      `The candidate's natural next version is ${details.naturalVersion}, so this`,
      'is an exact-version override or a release-note change that moves the',
      'version off what the committed change proposes.',
      '',
    )
  }

  if (details.breaking) {
    lines.push(
      'The candidate carries a breaking change. Before 1.0 that is an approved',
      'minor with documented compatibility and migration evidence, not an',
      'automatic major.',
      '',
    )
  }

  lines.push(
    'If the transition is intended, a maintainer applies the',
    `${APPROVAL_LABEL} label to this pull request.`,
  )

  return lines.join('\n')
}

const MANIFEST_FAILURE = [
  `The release version could not be read from ${MANIFEST_FILE}.`,
  `The base is read from ${MANIFEST_REF} and the head from the pull request.`,
  'This check fails closed, so it cannot pass until both are readable.',
].join('\n')

const CANDIDATE_FAILURE = [
  'The commits since the last release could not be read, so the natural next',
  'version cannot be checked. This check fails closed.',
].join('\n')

/**
 * True below 1.0.0, where a breaking change ships as a minor rather than a
 * major and a feature ships as a minor rather than a patch.
 */
function isPreMajor(version) {
  const parsed = parseVersion(version)
  return parsed !== null && parsed.major === 0
}

/**
 * The release PR decision.
 *
 * A downgrade always fails, with or without the label: a published version is
 * never reused. A patch step passes when it is the natural patch. A pre-1.0
 * minor passes when it is feature-driven with no breaking marker, no override,
 * and no unreadable candidate; a breaking-driven minor needs the label. A major
 * step needs it at every version, including the step into 1.0.0. A version that
 * is not the natural candidate is an exact-version override and needs the
 * label. An unreadable manifest or commit range fails closed.
 */
function checkReleaseTransition({
  approved,
  baseManifest,
  headManifest,
  candidateCommits = [],
  candidateCommitsRead = true,
  body = '',
}) {
  const baseVersion = manifestVersion(baseManifest)
  const headVersion = manifestVersion(headManifest)

  if (!baseVersion || !headVersion) {
    return MANIFEST_FAILURE
  }

  const comparison = compareVersions(headVersion, baseVersion)

  if (comparison === null) {
    return [
      `The manifest versions could not be compared: ${baseVersion} to ${headVersion}.`,
      'This check fails closed.',
    ].join('\n')
  }

  if (comparison < 0) {
    return [
      `This release pull request proposes ${headVersion} from ${baseVersion}, a`,
      'downgrade. A published version is never reused or moved backwards, and',
      'the approval label cannot permit it. Let release-please compute forward',
      `from ${baseVersion}.`,
    ].join('\n')
  }

  if (comparison === 0) {
    return null
  }

  const transition = versionTransition(baseVersion, headVersion)

  if (!transition) {
    return [
      `The manifest versions could not be compared: ${baseVersion} to ${headVersion}.`,
      'This check fails closed.',
    ].join('\n')
  }

  if (!candidateCommitsRead) {
    return CANDIDATE_FAILURE
  }

  const overrides = findReleaseAs(candidateCommits)
  const breaking = hasBreakingChange({ commits: candidateCommits, body })
  const bump = releaseBump(candidateCommits, { preMajor: isPreMajor(baseVersion) })
  const naturalVersion = nextVersion(baseVersion, bump)

  if (!naturalVersion) {
    return MANIFEST_FAILURE
  }

  const override = headVersion !== naturalVersion

  if (transition === 'major') {
    return isApproved(approved)
      ? null
      : releaseTransitionFailure(baseVersion, headVersion, transition, {
          naturalVersion,
          override,
          exactOverride: overrides.length > 0,
          breaking,
        })
  }

  if (transition === 'minor') {
    const featureDriven =
      bump === 'minor' && !breaking && overrides.length === 0 && !override

    if (featureDriven || isApproved(approved)) {
      return null
    }

    return releaseTransitionFailure(baseVersion, headVersion, transition, {
      naturalVersion,
      override,
      exactOverride: overrides.length > 0,
      breaking,
    })
  }

  // A patch step is ordinary when it is the natural patch. A patch that hides
  // a feature, a breaking change, or an exact-version override needs the label.
  if ((override || overrides.length > 0) && !isApproved(approved)) {
    return releaseTransitionFailure(baseVersion, headVersion, transition, {
      naturalVersion,
      override,
      exactOverride: overrides.length > 0,
      breaking,
    })
  }

  return null
}

/**
 * The whole decision, as one pure function.
 *
 * A release PR is judged against its manifests and the commits since the base
 * tag. Any other PR is judged against its markers: none passes, and any marker
 * needs the approval label. An input that could not be read fails closed, even
 * when the label is present.
 */
export function checkVersionTransition({
  title = '',
  body = '',
  commits = [],
  approved = false,
  author = '',
  headRef = '',
  baseManifest = null,
  headManifest = null,
  candidateCommits = [],
  candidateCommitsRead = true,
  commitsRead = true,
} = {}) {
  if (isReleasePr({ author, headRef })) {
    return checkReleaseTransition({
      approved,
      baseManifest,
      headManifest,
      candidateCommits,
      candidateCommitsRead,
      body,
    })
  }

  if (!commitsRead) {
    return [
      'The commit messages for this pull request could not be read.',
      'This check fails closed, so it cannot pass until they are.',
    ].join('\n')
  }

  const markers = findMarkers({ title, body, commits })

  if (markers.length === 0 || isApproved(approved)) {
    return null
  }

  return markerFailure(markers)
}

/**
 * Read the release manifest at a git ref. Any failure returns null, which the
 * decision reports as a closed gate rather than an approval.
 */
function readManifestFromGit(ref) {
  try {
    return JSON.parse(
      execFileSync('git', ['show', `${ref}:${MANIFEST_FILE}`], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    )
  } catch {
    return null
  }
}

/**
 * Read the release manifest from the working tree. Any failure returns null,
 * which the decision reports as a closed gate rather than an approval.
 */
function readManifestFromWorkspace() {
  try {
    return JSON.parse(readFileSync(resolve(repoRoot, MANIFEST_FILE), 'utf8'))
  } catch {
    return null
  }
}

function parseCommits(text) {
  return String(text ?? '')
    .split('\u0000')
    .map((commit) => commit.trim())
    .filter((commit) => commit !== '')
}

function readCommits(commitsFile) {
  if (!commitsFile) {
    return { commits: [], commitsRead: false }
  }

  try {
    return { commits: parseCommits(readFileSync(commitsFile, 'utf8')), commitsRead: true }
  } catch {
    return { commits: [], commitsRead: false }
  }
}

/**
 * Read the commits since the released tag. This is the candidate release-please
 * parses for the release PR, including commits that were merged without the PR
 * needing a new push.
 */
function readCommitsSinceRelease(baseVersion) {
  if (!baseVersion) {
    return { candidateCommits: [], candidateCommitsRead: false }
  }

  try {
    const output = execFileSync(
      'git',
      ['log', '--format=%B%x00', `v${baseVersion}..${MANIFEST_REF}`],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    return { candidateCommits: parseCommits(output), candidateCommitsRead: true }
  } catch {
    return { candidateCommits: [], candidateCommitsRead: false }
  }
}

export function main(env = process.env) {
  const input = {
    title: env.PR_TITLE ?? '',
    body: env.PR_BODY ?? '',
    approved: env.PR_APPROVED ?? '',
    author: env.PR_AUTHOR ?? '',
    headRef: env.PR_HEAD_REF ?? '',
    ...readCommits(env.PR_COMMITS_FILE ?? ''),
  }

  if (isReleasePr(input)) {
    input.baseManifest = readManifestFromGit(MANIFEST_REF)
    input.headManifest = readManifestFromWorkspace()
    Object.assign(input, readCommitsSinceRelease(manifestVersion(input.baseManifest)))
  }

  const failure = checkVersionTransition(input)

  if (failure) {
    console.error(failure)
    process.exit(1)
  }

  console.log('OK: the version transition check passed.')
}

const runningDirectly =
  process.argv[1] &&
  (process.argv[1].endsWith('check-version-transition.mjs') ||
    process.argv[1].endsWith('check-version-transition'))

if (runningDirectly) {
  main()
}
