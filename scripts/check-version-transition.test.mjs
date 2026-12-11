/**
 * Tests for scripts/check-version-transition.mjs
 *
 * Run:  node --test scripts/check-version-transition.test.mjs
 *
 * The decision tests assert against the literal outcome a maintainer sees: a
 * failure string (which must name the approval label) or null.
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  checkVersionTransition,
  compareVersions,
  findMarkers,
  findReleaseAs,
  hasBreakingChange,
  isReleasePr,
  manifestVersion,
  nextVersion,
  releaseBump,
  versionTransition,
} from './check-version-transition.mjs'

const BOT = 'sencho-quartermaster[bot]'
const RELEASE_BRANCH = 'release-please--branches--main--components--sencho'

function pr(overrides = {}) {
  return {
    title: 'feat: add a settings row',
    body: '## Summary\n\nAdds a setting.',
    commits: ['feat: add a settings row'],
    approved: false,
    author: 'contributor',
    headRef: 'feat/add-a-settings-row',
    commitsRead: true,
    ...overrides,
  }
}

function releasePr(overrides = {}) {
  return pr({
    title: 'chore(main): release 0.98.1',
    body: '## Release notes',
    commits: ['chore(main): release 0.98.1'],
    author: BOT,
    headRef: RELEASE_BRANCH,
    baseManifest: { '.': '0.98.0' },
    headManifest: { '.': '0.98.1' },
    candidateCommits: ['fix: correct a label'],
    candidateCommitsRead: true,
    ...overrides,
  })
}

function lines(found) {
  return found.map((marker) => `${marker.where}: ${marker.line}`)
}

// ---------------------------------------------------------------------------
// findMarkers
// ---------------------------------------------------------------------------

describe('findMarkers', () => {
  it('finds a breaking subject with no scope', () => {
    assert.deepEqual(lines(findMarkers({ title: 'feat!: replace the proxy' })), [
      'title: feat!: replace the proxy',
    ])
  })

  it('finds a breaking subject with a scope', () => {
    assert.deepEqual(lines(findMarkers({ title: 'fix(api)!: drop the old field' })), [
      'title: fix(api)!: drop the old field',
    ])
  })

  it('finds feature!, which release-please treats as feat', () => {
    assert.deepEqual(lines(findMarkers({ title: 'feature!: replace the proxy' })), [
      'title: feature!: replace the proxy',
    ])
  })

  it('finds a breaking subject in any type text the parser accepts', () => {
    for (const subject of [
      'feat_thing!: replace the proxy',
      'docs/api!: replace the proxy',
      '123!: replace the proxy',
    ]) {
      assert.deepEqual(lines(findMarkers({ title: subject })), [`title: ${subject}`])
    }
  })

  it('does not treat the same type text as breaking without the bang', () => {
    assert.deepEqual(findMarkers({ title: 'feat_thing: add a row' }), [])
  })

  it('finds both breaking footer spellings', () => {
    const spaced = findMarkers({ body: 'BREAKING CHANGE: the field is gone' })
    const hyphenated = findMarkers({ body: 'BREAKING-CHANGE: the field is gone' })

    assert.deepEqual(lines(spaced), ['body: BREAKING CHANGE: the field is gone'])
    assert.deepEqual(lines(hyphenated), ['body: BREAKING-CHANGE: the field is gone'])
  })

  it('finds a breaking footer regardless of case', () => {
    assert.deepEqual(lines(findMarkers({ body: 'breaking change: the field is gone' })), [
      'body: breaking change: the field is gone',
    ])
  })

  it('finds a breaking footer with the " #" separator', () => {
    const spaced = findMarkers({ body: 'BREAKING CHANGE #123' })
    const hyphenated = findMarkers({ body: 'BREAKING-CHANGE #123' })

    assert.deepEqual(lines(spaced), ['body: BREAKING CHANGE #123'])
    assert.deepEqual(lines(hyphenated), ['body: BREAKING-CHANGE #123'])
  })

  it('does not treat the words alone as a footer', () => {
    assert.deepEqual(findMarkers({ body: 'BREAKING CHANGE policy applies.' }), [])
    assert.deepEqual(findMarkers({ body: 'BREAKING CHANGES are listed below.' }), [])
  })

  it('finds a footer behind a bullet or a numbered list marker', () => {
    assert.deepEqual(lines(findMarkers({ body: '- BREAKING CHANGE: the field is gone' })), [
      'body: BREAKING CHANGE: the field is gone',
    ])
    assert.deepEqual(lines(findMarkers({ body: '* BREAKING CHANGE: the field is gone' })), [
      'body: BREAKING CHANGE: the field is gone',
    ])
    assert.deepEqual(lines(findMarkers({ body: '1. BREAKING CHANGE: the field is gone' })), [
      'body: BREAKING CHANGE: the field is gone',
    ])
  })

  it('finds Release-As in the body', () => {
    assert.deepEqual(lines(findMarkers({ body: 'Release-As: 1.0.0' })), [
      'body: Release-As: 1.0.0',
    ])
    assert.deepEqual(lines(findMarkers({ body: 'Release As: 1.0.0' })), [
      'body: Release As: 1.0.0',
    ])
  })

  it('finds Release-As with the " #" separator', () => {
    assert.deepEqual(lines(findMarkers({ body: 'Release-As #1.0.0' })), [
      'body: Release-As #1.0.0',
    ])
    assert.deepEqual(lines(findMarkers({ body: 'Release As #1.0.0' })), [
      'body: Release As #1.0.0',
    ])
  })

  it('finds Release-As inside a commit override block', () => {
    const body = [
      'Please merge this one manually.',
      '',
      'BEGIN_COMMIT_OVERRIDE',
      'Release-As: 0.99.0',
      'END_COMMIT_OVERRIDE',
    ].join('\n')

    assert.deepEqual(lines(findMarkers({ body })), ['body: Release-As: 0.99.0'])
  })

  it('finds a breaking footer inside a fenced block', () => {
    const body = ['```text', 'BREAKING CHANGE: the field is gone', '```'].join('\n')

    assert.deepEqual(lines(findMarkers({ body })), [
      'body: BREAKING CHANGE: the field is gone',
    ])
  })

  it('scans every line of a full commit message', () => {
    const commit = [
      'feat: add a settings row',
      '',
      'The row is opt-in.',
      '',
      'BREAKING CHANGE: the old key is gone',
    ].join('\n')

    assert.deepEqual(lines(findMarkers({ commits: [commit] })), [
      'commit: BREAKING CHANGE: the old key is gone',
    ])
  })

  it('finds a breaking subject in a commit', () => {
    assert.deepEqual(lines(findMarkers({ commits: ['feat!: replace the proxy'] })), [
      'commit: feat!: replace the proxy',
    ])
  })

  it('passes a plain feat', () => {
    assert.deepEqual(findMarkers(pr()), [])
  })

  it('passes prose that mentions the policy without a marker line', () => {
    const body = [
      'This change is compatible: it adds a column with a default and removes',
      'nothing. The release policy bans an unapproved bang before the colon or a',
      'breaking footer in any commit that lands on main.',
    ].join('\n')

    assert.deepEqual(findMarkers({ body }), [])
  })

  it('does not treat a marker in the middle of a line as a footer', () => {
    assert.deepEqual(findMarkers({ body: 'This note explains BREAKING CHANGE: why.' }), [])
  })

  it('does not treat a version name in running text as a marker', () => {
    assert.deepEqual(findMarkers({ body: 'Ships in 0.99.0 if approved.' }), [])
  })

  it('passes the pull request template', () => {
    const template = readFileSync(
      new URL('../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url),
      'utf8',
    )

    assert.deepEqual(findMarkers({ body: template }), [])
  })
})

// ---------------------------------------------------------------------------
// isReleasePr
// ---------------------------------------------------------------------------

describe('isReleasePr', () => {
  it('accepts the release app on a release branch', () => {
    assert.equal(isReleasePr({ author: BOT, headRef: RELEASE_BRANCH }), true)
  })

  it('rejects the release app on any other branch', () => {
    assert.equal(isReleasePr({ author: BOT, headRef: 'chore/release' }), false)
  })

  it('rejects a human on a release branch', () => {
    assert.equal(isReleasePr({ author: 'contributor', headRef: RELEASE_BRANCH }), false)
  })

  it('does not consider the title', () => {
    // The signature has no title, so an impersonating title cannot change the
    // answer. This case exists to pin that down.
    assert.equal(isReleasePr({ author: BOT, headRef: 'release-please--other' }), true)
  })
})

// ---------------------------------------------------------------------------
// manifestVersion and versionTransition
// ---------------------------------------------------------------------------

describe('manifestVersion', () => {
  it('reads the root package version', () => {
    assert.equal(manifestVersion({ '.': '0.98.0' }), '0.98.0')
  })

  it('returns null for a missing or unreadable manifest', () => {
    assert.equal(manifestVersion({}), null)
    assert.equal(manifestVersion({ '.': 98 }), null)
    assert.equal(manifestVersion(null), null)
  })
})

describe('versionTransition', () => {
  it('names the digit that moved', () => {
    assert.equal(versionTransition('0.98.0', '0.98.1'), 'patch')
    assert.equal(versionTransition('0.98.0', '0.99.0'), 'minor')
    assert.equal(versionTransition('0.98.0', '1.0.0'), 'major')
    assert.equal(versionTransition('0.98.0', '0.98.0'), 'none')
  })

  it('returns null when either version is unparsable', () => {
    assert.equal(versionTransition('0.98.0', 'next'), null)
    assert.equal(versionTransition(null, '0.98.1'), null)
  })
})

describe('compareVersions', () => {
  it('orders numeric components, not strings', () => {
    assert.equal(compareVersions('0.100.0', '0.99.9'), 1)
    assert.equal(compareVersions('0.99.0', '0.100.0'), -1)
    assert.equal(compareVersions('0.101.0', '0.100.9'), 1)
    assert.equal(compareVersions('1.0.0', '0.101.0'), 1)
    assert.equal(compareVersions('0.98.7', '0.98.7'), 0)
  })

  it('orders a prerelease below its release', () => {
    assert.equal(compareVersions('0.99.0', '0.99.0-rc.1'), 1)
    assert.equal(compareVersions('0.99.0-rc.1', '0.99.0-rc.2'), -1)
  })

  it('returns null for an unreadable version', () => {
    assert.equal(compareVersions('0.98.0', 'latest'), null)
    assert.equal(compareVersions(null, '0.98.0'), null)
  })
})

// ---------------------------------------------------------------------------
// Candidate bump fixtures
// ---------------------------------------------------------------------------

const CANDIDATES = JSON.parse(
  readFileSync(new URL('./fixtures/release-candidates.json', import.meta.url), 'utf8'),
)

describe('release candidate fixtures', () => {
  for (const candidate of CANDIDATES) {
    it(candidate.name, () => {
      const preMajor = Number(candidate.base.split('.')[0]) === 0
      assert.equal(releaseBump(candidate.commits, { preMajor }), candidate.bump)
      assert.equal(nextVersion(candidate.base, candidate.bump), candidate.expected)
    })
  }

  it('a mixed candidate takes the highest bump once', () => {
    const commits = ['fix: one', 'security: two', 'feat: three', 'feat: four']
    assert.equal(releaseBump(commits, { preMajor: true }), 'minor')
    assert.equal(nextVersion('0.98.7', releaseBump(commits, { preMajor: true })), '0.99.0')
  })

  it('keeps numeric ordering across the three-digit minors', () => {
    assert.equal(nextVersion('0.99.0', 'minor'), '0.100.0')
    assert.equal(nextVersion('0.100.0', 'minor'), '0.101.0')
    assert.equal(nextVersion('0.100.9', 'patch'), '0.100.10')
  })
})

describe('candidate marker helpers', () => {
  it('finds a breaking change in a commit or the generated notes', () => {
    assert.equal(hasBreakingChange({ commits: ['feat!: replace the proxy'] }), true)
    assert.equal(
      hasBreakingChange({ commits: ['fix: one'], body: '### ⚠ BREAKING CHANGES\n\nThe field is gone.' }),
      true,
    )
    assert.equal(hasBreakingChange({ commits: ['feat: add a row'], body: '## Release notes' }), false)
  })

  it('finds exact-version overrides in a commit', () => {
    assert.deepEqual(findReleaseAs(['fix: one\n\nRelease-As: 0.99.0']), ['Release-As: 0.99.0'])
    assert.deepEqual(findReleaseAs(['fix: one']), [])
  })
})

// ---------------------------------------------------------------------------
// checkVersionTransition: marker scanning
// ---------------------------------------------------------------------------

describe('checkVersionTransition markers', () => {
  it('passes a plain feat', () => {
    assert.equal(checkVersionTransition(pr()), null)
  })

  it('fails a breaking title with no approval', () => {
    const failure = checkVersionTransition(pr({ title: 'feat!: replace the proxy' }))

    assert.match(failure, /version-transition-approved/)
    assert.match(failure, /title: feat!: replace the proxy/)
  })

  it('passes a breaking title with the approval label', () => {
    assert.equal(
      checkVersionTransition(pr({ title: 'feat!: replace the proxy', approved: true })),
      null,
    )
  })

  it('fails a breaking footer in the body with no approval', () => {
    const failure = checkVersionTransition(
      pr({ body: 'The field is gone.\n\nBREAKING CHANGE: remove the old key' }),
    )

    assert.match(failure, /version-transition-approved/)
  })

  it('fails Release-As in a commit with no approval', () => {
    const failure = checkVersionTransition(
      pr({ commits: ['feat: add a row', '', 'Release-As: 1.0.0'] }),
    )

    assert.match(failure, /commit: Release-As: 1\.0\.0/)
  })

  it('fails a " #" breaking footer with no approval', () => {
    for (const footer of ['BREAKING CHANGE #123', 'BREAKING-CHANGE #123']) {
      const failure = checkVersionTransition(
        pr({ body: `The old key is gone.\n\n${footer}` }),
      )

      assert.match(failure, /version-transition-approved/)
      assert.match(failure, new RegExp(`body: ${footer}`))
    }
  })

  it('fails " #" footer forms in a commit with no approval', () => {
    for (const footer of ['BREAKING CHANGE #123', 'Release-As #1.0.0']) {
      const failure = checkVersionTransition(
        pr({ commits: [`feat: add a row\n\n${footer}`] }),
      )

      assert.match(failure, new RegExp(`commit: ${footer}`))
    }
  })

  it('passes the " #" footer forms with the approval label', () => {
    assert.equal(
      checkVersionTransition(
        pr({
          body: 'BREAKING CHANGE #123',
          commits: ['feat: add a row\n\nRelease-As #1.0.0'],
          approved: true,
        }),
      ),
      null,
    )
  })

  it('fails closed when the commits could not be read', () => {
    const failure = checkVersionTransition(pr({ commitsRead: false }))

    assert.match(failure, /could not be read/)
  })

  it('stays closed when the commits could not be read even with approval', () => {
    const failure = checkVersionTransition(pr({ commitsRead: false, approved: true }))

    assert.match(failure, /could not be read/)
  })
})

// ---------------------------------------------------------------------------
// checkVersionTransition: release PR backstop
// ---------------------------------------------------------------------------

describe('checkVersionTransition release PRs', () => {
  it('passes a natural patch step', () => {
    assert.equal(checkVersionTransition(releasePr()), null)
  })

  it('does not depend on the pull request commit file for a release branch', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          commits: [],
          commitsRead: false,
          candidateCommits: ['feat: add a settings row'],
        }),
      ),
      null,
    )
  })

  it('ignores release-note prose that is not a breaking heading', () => {
    const body = 'BEGIN_COMMIT_OVERRIDE\nfeat: replace the proxy\nEND_COMMIT_OVERRIDE'

    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['feat: replace the proxy'],
          body,
        }),
      ),
      null,
    )
  })

  it('passes a feature-driven minor with no approval', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['feat: add a settings row'],
        }),
      ),
      null,
    )
  })

  it('passes a feature-driven minor after the two-digit line', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.100.0',
          baseManifest: { '.': '0.99.1' },
          headManifest: { '.': '0.100.0' },
          candidateCommits: ['feat: add a fleet filter'],
        }),
      ),
      null,
    )
  })

  it('passes the next feature after a three-digit minor', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.101.0',
          baseManifest: { '.': '0.100.1' },
          headManifest: { '.': '0.101.0' },
          candidateCommits: ['feat: add a recovery summary'],
        }),
      ),
      null,
    )
  })

  it('passes a mixed feature and fix with one minor', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['fix: correct a label', 'feat: add a settings row'],
        }),
      ),
      null,
    )
  })

  it('fails a minor step that hides a fix-only candidate with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: ['fix: correct a label'],
      }),
    )

    assert.match(failure, /0\.99\.0 from 0\.98\.7/)
    assert.match(failure, /minor version transition/)
    assert.match(failure, /natural next version is 0\.98\.8/)
    assert.match(failure, /version-transition-approved/)
  })

  it('fails a breaking-driven minor with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: ['feat!: replace the proxy contract'],
      }),
    )

    assert.match(failure, /breaking change/)
    assert.match(failure, /approved\n?minor/)
    assert.match(failure, /version-transition-approved/)
  })

  it('passes a breaking-driven minor with the approval label', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['feat!: replace the proxy contract'],
          approved: true,
        }),
      ),
      null,
    )
  })

  it('fails a major step with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 1.0.0',
        headManifest: { '.': '1.0.0' },
        candidateCommits: ['feat!: reach 1.0'],
        approved: false,
      }),
    )

    assert.match(failure, /1\.0\.0 from 0\.98\.0/)
    assert.match(failure, /major version transition/)
  })

  it('passes a major step with recorded approval and the label', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 1.0.0',
          headManifest: { '.': '1.0.0' },
          candidateCommits: ['feat!: reach 1.0'],
          approved: true,
        }),
      ),
      null,
    )
  })

  it('fails the step into 1.0 from the last minor with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 1.0.0',
        baseManifest: { '.': '0.99.0' },
        headManifest: { '.': '1.0.0' },
        candidateCommits: ['feat!: reach 1.0'],
      }),
    )

    assert.match(failure, /1\.0\.0 from 0\.99\.0/)
    assert.match(failure, /version-transition-approved/)
  })

  it('passes an ordinary feature release after 1.0', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 1.1.0',
          baseManifest: { '.': '1.0.0' },
          headManifest: { '.': '1.1.0' },
          candidateCommits: ['feat: add a settings row'],
        }),
      ),
      null,
    )
  })

  it('fails an ordinary breaking release after 1.0', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 2.0.0',
        baseManifest: { '.': '1.4.2' },
        headManifest: { '.': '2.0.0' },
        candidateCommits: ['fix: remove the old field\n\nBREAKING CHANGE: the v1 field is gone'],
      }),
    )

    assert.match(failure, /2\.0\.0 from 1\.4\.2/)
    assert.match(failure, /major version transition/)
    assert.match(failure, /version-transition-approved/)
  })

  it('passes a breaking release after 1.0 with the approval label', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 2.0.0',
          baseManifest: { '.': '1.4.2' },
          headManifest: { '.': '2.0.0' },
          candidateCommits: ['fix: remove the old field\n\nBREAKING CHANGE: the v1 field is gone'],
          approved: true,
        }),
      ),
      null,
    )
  })

  it('fails an exact-version override to a minor with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: ['fix: correct a label\n\nRelease-As: 0.99.0'],
      }),
    )

    assert.match(failure, /natural next version is 0\.98\.8/)
    assert.match(failure, /exact-version override or a release-note change/)
    assert.match(failure, /version-transition-approved/)
  })

  it('passes an exact-version override with the approval label', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 0.99.0',
          baseManifest: { '.': '0.98.7' },
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['fix: correct a label\n\nRelease-As: 0.99.0'],
          approved: true,
        }),
      ),
      null,
    )
  })

  it('fails a Release-As override that matches the natural patch', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.98.8',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.98.8' },
        candidateCommits: ['fix: correct a label\n\nRelease-As: 0.98.8'],
      }),
    )

    assert.match(failure, /explicit Release-As override/)
    assert.match(failure, /version-transition-approved/)
  })

  it('fails a merged PR override that only adds a breaking note', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: ['fix: correct a label'],
        body: '### ⚠ BREAKING CHANGES\n\nThe old field is gone.',
      }),
    )

    assert.match(failure, /breaking change/)
    assert.match(failure, /version-transition-approved/)
  })

  it('fails a downgrade even with the approval label', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.98.6',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.98.6' },
        candidateCommits: ['fix: correct a label'],
        approved: true,
      }),
    )

    assert.match(failure, /downgrade/)
    assert.match(failure, /approval label cannot permit it/)
  })

  it('fails a numeric downgrade from three digits back to two', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.100.0' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: ['feat: add a settings row'],
      }),
    )

    assert.match(failure, /downgrade/)
  })

  it('fails a patch that hides a feature with no approval', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.98.8',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.98.8' },
        candidateCommits: ['feat: add a settings row'],
      }),
    )

    assert.match(failure, /natural next version is 0\.99\.0/)
    assert.match(failure, /version-transition-approved/)
  })

  it('passes regeneration when a new feature joins a fix-only candidate', () => {
    const base = {
      title: 'chore(main): release 0.98.8',
      baseManifest: { '.': '0.98.7' },
      headManifest: { '.': '0.98.8' },
      candidateCommits: ['fix: correct a label'],
    }
    assert.equal(checkVersionTransition(releasePr(base)), null)

    assert.equal(
      checkVersionTransition(
        releasePr({
          ...base,
          title: 'chore(main): release 0.99.0',
          headManifest: { '.': '0.99.0' },
          candidateCommits: ['fix: correct a label', 'feat: add a settings row'],
        }),
      ),
      null,
    )

    const failure = checkVersionTransition(
      releasePr({
        ...base,
        title: 'chore(main): release 0.100.0',
        headManifest: { '.': '0.100.0' },
        candidateCommits: [
          'fix: correct a label',
          'feat: add a settings row',
          'feat!: replace the proxy contract',
        ],
      }),
    )
    assert.match(failure, /breaking change/)
  })

  it('treats a pre-release base on the 0.x line as pre-1.0', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 1.0.0',
        baseManifest: { '.': '0.99.0-rc.1' },
        headManifest: { '.': '1.0.0' },
        candidateCommits: ['feat!: reach 1.0'],
      }),
    )

    assert.match(failure, /1\.0\.0 from 0\.99\.0-rc\.1/)
    assert.match(failure, /version-transition-approved/)
  })

  it('treats a pre-release base on the 1.x line as post-1.0', () => {
    assert.equal(
      checkVersionTransition(
        releasePr({
          title: 'chore(main): release 1.1.0',
          baseManifest: { '.': '1.0.0-rc.1' },
          headManifest: { '.': '1.1.0' },
          candidateCommits: ['feat: add a settings row'],
        }),
      ),
      null,
    )
  })

  it('fails closed when the candidate commits cannot be read', () => {
    const failure = checkVersionTransition(
      releasePr({
        title: 'chore(main): release 0.99.0',
        baseManifest: { '.': '0.98.7' },
        headManifest: { '.': '0.99.0' },
        candidateCommits: [],
        candidateCommitsRead: false,
      }),
    )

    assert.match(failure, /commits since the last release could not be read/)
    assert.match(failure, /fails closed/)
  })

  it('fails closed when a manifest version cannot be parsed', () => {
    const failure = checkVersionTransition(
      releasePr({ baseManifest: { '.': 'not-a-version' } }),
    )

    assert.match(failure, /could not be compared: not-a-version to 0\.98\.1/)
    assert.match(failure, /fails closed/)
  })

  it('fails closed when the head manifest is missing', () => {
    const failure = checkVersionTransition(releasePr({ headManifest: null }))

    assert.match(failure, /could not be read from \.release-please-manifest\.json/)
  })

  it('fails closed when the base manifest is missing', () => {
    const failure = checkVersionTransition(releasePr({ baseManifest: null }))

    assert.match(failure, /could not be read from \.release-please-manifest\.json/)
  })

  it('fails a human on a release branch who carries a breaking marker', () => {
    const failure = checkVersionTransition(
      pr({
        title: 'feat!: replace the proxy',
        author: 'contributor',
        headRef: RELEASE_BRANCH,
        baseManifest: { '.': '0.98.0' },
        headManifest: { '.': '0.99.0' },
      }),
    )

    assert.match(failure, /version-transition-approved/)
    assert.match(failure, /title: feat!: replace the proxy/)
  })

  it('fails the release app on another branch that carries a breaking marker', () => {
    const failure = checkVersionTransition(
      pr({
        title: 'feat!: replace the proxy',
        author: BOT,
        headRef: 'chore/release',
      }),
    )

    assert.match(failure, /version-transition-approved/)
    assert.match(failure, /title: feat!: replace the proxy/)
  })
})

// ---------------------------------------------------------------------------
// Release configuration
// ---------------------------------------------------------------------------

describe('release-please configuration', () => {
  const config = JSON.parse(
    readFileSync(new URL('../release-please-config.json', import.meta.url), 'utf8'),
  )
  const root = config.packages['.']

  it('turns feat into the next minor before 1.0', () => {
    assert.equal(root['bump-patch-for-minor-pre-major'], false)
  })

  it('keeps a pre-1.0 breaking change on the minor line', () => {
    assert.equal(root['bump-minor-pre-major'], true)
  })
})
