#!/usr/bin/env node

/**
 * Writes a plain-language "### Highlights" block at the top of the newest
 * CHANGELOG.md version section on a release-please PR branch.
 *
 * release-please only produces commit subjects. Operators reading the GitHub
 * release, the Changelog tab, or What's New in the app need an overview, not a
 * list of pull request titles. This script asks an LLM once per distinct set
 * of changes for a few short paragraphs and stores them in the changelog
 * section, which the publish workflow re-publishes as the GitHub Release body.
 * The Release PR diff is where a maintainer reviews the text before merging.
 *
 * Block layout, inserted before the first "### " category heading:
 *
 *   ### Highlights
 *
 *   <!-- highlights-hash: 0123456789abcdef -->
 *
 *   First paragraph.
 *
 *   Second paragraph.
 *
 * The hash covers the cleaned change list. When the stored block's hash matches
 * and the block has text, the LLM is not called again, so a rerun against an
 * untouched release branch (a retried workflow, a manual dispatch) is a no-op.
 *
 * Whenever main moves, release-please force-rewrites the release branch and the
 * Release PR body, which drops the block. The workflow saves the CHANGELOG.md of
 * the open release branch before that happens and passes it in as
 * HIGHLIGHTS_PREVIOUS_CHANGELOG. A block found there is the reviewed text: it is
 * put back byte for byte and the model is not asked again. If the change list
 * moved since the block was written, the text is still kept (a maintainer's
 * edits are never discarded) but the hash no longer matches, and `--check` fails
 * until someone reads it against the new list and updates the hash line.
 * Nothing is regenerated over an existing block; only a release branch that has
 * no block at all gets a generated draft.
 *
 * A generated draft carries `<!-- highlights-reviewed: no -->` under the hash
 * line. `--check` fails while that line is there, so a draft never passes as
 * reviewed text, including one regenerated after a failed run lost the saved
 * copy. The maintainer removes the line after reading the block. When a carried
 * block meets a new change list under a new release version, the writer also
 * records `<!-- highlights-carried-from: X.Y.Z -->` so the check can say the
 * version change is why it fired.
 *
 * Trust: a block that is already on the branch, or carried over from it, is
 * maintainer text and is kept as written. Only the model's draft is sanitized.
 *
 * Modes:
 *   (none)                    write or restore the block in ./CHANGELOG.md
 *   --check                   exit 1 when the block no longer matches the change list
 *   --sync-pr-body <file>     copy ./CHANGELOG.md's block into a Release PR body file
 *
 * The block is written here and read by two other parsers that must stay in
 * sync with it: frontend/src/lib/releaseHighlights.ts and the website Worker's
 * extractHighlights (heading text, heading depth, comment form).
 *
 * Fail soft: a missing key, an API error, or an unusable answer never fails the
 * workflow. It prints a warning (also written to the job summary, so a green run
 * that shipped no block is visible), removes a stale block (accuracy over
 * presence), and leaves the rest of the changelog untouched.
 *
 * Inputs (env):
 *   DEEPSEEK_API_KEY (optional)             without it the step warns and does nothing
 *   HIGHLIGHTS_PREVIOUS_CHANGELOG (optional) path to the release branch's CHANGELOG.md
 *                                            from before release-please rewrote it
 */

import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { parseVersionSection, splitLines } from './credit-changelog-contributors.mjs'

export const HIGHLIGHTS_HEADING = '### Highlights'

const CATEGORY_HEADING_RE = /^###\s+(.+?)\s*$/
const ANY_HEADING_RE = /^ {0,3}#{1,3}\s/
const HIGHLIGHTS_HEADING_RE = /^###\s+Highlights\s*$/
const HASH_RE = /^<!--\s*highlights-hash:\s*([0-9a-f]{16})\s*-->$/
export const UNREVIEWED_MARKER = '<!-- highlights-reviewed: no -->'
const UNREVIEWED_RE = /^<!--\s*highlights-reviewed:\s*no\s*-->$/
const CARRIED_RE = /^<!--\s*highlights-carried-from:\s*(\d+(?:\.\d+)*)\s*-->$/
const isMarkerLine = (line) => {
  const text = line.trim()
  return HASH_RE.test(text) || UNREVIEWED_RE.test(text) || CARRIED_RE.test(text)
}
const MAX_HIGHLIGHTS_CHARS = 6000
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions'
const REQUEST_TIMEOUT_MS = 60_000
const ATTEMPTS = 2
const RETRY_DELAY_MS = 3000

const SYSTEM_PROMPT = [
  'You are writing the release overview section for Sencho changelogs. Sencho is a self-hosted, multi-node Docker Compose management dashboard used by operators.',
  '',
  'Given a version number and a set of changes grouped by category, write that overview.',
  '',
  'Rules:',
  '',
  '- Write like a human maintainer explaining the release to other operators.',
  '- Organize related changes into short paragraphs, one theme per paragraph.',
  '- Prefer 2 to 5 paragraphs depending on release size; a small maintenance release can be a single short paragraph.',
  '- Highlight the most important user-facing improvements first.',
  '- Explain the practical impact of changes when appropriate.',
  '- Do not list commits individually.',
  '- Do not use bullet lists.',
  '- Do not use marketing language or hype.',
  '- Do not mention the version number.',
  '- Do not use em dashes.',
  '- Avoid mechanical phrases such as "This release includes", "This update", "Various improvements", or "Several fixes".',
  '- The output should feel like a changelog overview written by an engineer for other operators.',
  '',
  'Formatting:',
  '',
  '- Plain text only: no markdown headings, links, lists, or HTML.',
  '- Separate paragraphs with a blank line.',
  '- Keep paragraphs short, 1 to 3 sentences each.',
  '- Aim for readability over compression.',
  '',
  'Return only the overview text, with no heading, preamble, or closing remark.',
].join('\n')

// ---------------------------------------------------------------------------
// Section parsing
// ---------------------------------------------------------------------------

/** Strip release-please link groups, closes clauses, and credits from a bullet. */
export function cleanBullet(raw) {
  let text = raw
    .replace(/^[*-]\s+/, '')
    .replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, '')
    .replace(/,?\s*closes\s+\[[^\]]*\]\([^)]*\)(?:\s*,\s*\[[^\]]*\]\([^)]*\))*/gi, '')
    .replace(/,\s*thanks\s+@[\w-]+(?:,\s*@[\w-]+)*\s*$/i, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  const scoped = text.match(/^\*\*(.+?):\*\*\s*(.*)$/)
  if (scoped) text = `${scoped[1]}: ${scoped[2]}`
  return text.replace(/\*\*/g, '').trim()
}

/**
 * Group the section's top-level bullets by their "### " category, in document
 * order. Highlights and Thanks are not changes and are skipped.
 * @returns {Record<string, string[]>}
 */
export function collectChanges(sectionText) {
  const grouped = {}
  let current = null
  for (const { content } of splitLines(sectionText)) {
    const heading = content.match(CATEGORY_HEADING_RE)
    if (heading) {
      const name = heading[1]
      current = name === 'Highlights' || name === 'Thanks' ? null : name
      continue
    }
    if (!current || !/^[*-]\s/.test(content)) continue
    const text = cleanBullet(content)
    if (text) (grouped[current] ??= []).push(text)
  }
  return grouped
}

export function hashChanges(grouped) {
  return createHash('sha256').update(JSON.stringify(grouped)).digest('hex').slice(0, 16)
}

/** Character range of an existing Highlights block, or null. */
function findBlock(sectionText) {
  const lines = splitLines(sectionText)
  let offset = 0
  let start = -1
  for (const line of lines) {
    if (start === -1) {
      if (HIGHLIGHTS_HEADING_RE.test(line.content.trim())) start = offset
    } else if (ANY_HEADING_RE.test(line.content)) {
      return { start, end: offset }
    }
    offset += line.raw.length
  }
  return start === -1 ? null : { start, end: sectionText.length }
}

export function readStoredHash(sectionText) {
  const block = findBlock(sectionText)
  if (!block) return null
  for (const { content } of splitLines(sectionText.slice(block.start, block.end))) {
    const match = content.trim().match(HASH_RE)
    if (match) return match[1]
  }
  return null
}

/** The review state recorded in a block: draft flag and the version a carried block was written for. */
export function readMarkers(sectionText) {
  const block = findBlock(sectionText)
  const markers = { unreviewed: false, carriedFrom: null }
  if (!block) return markers
  for (const { content } of splitLines(sectionText.slice(block.start, block.end))) {
    const text = content.trim()
    if (UNREVIEWED_RE.test(text)) markers.unreviewed = true
    const carried = text.match(CARRIED_RE)
    if (carried) markers.carriedFrom = carried[1]
  }
  return markers
}

/** The paragraphs of an existing block (hash comment excluded); '' when it has none. */
export function readBlockText(sectionText) {
  const block = findBlock(sectionText)
  if (!block) return ''
  return splitLines(sectionText.slice(block.start, block.end))
    .map((line) => line.content)
    .filter((line) => !HIGHLIGHTS_HEADING_RE.test(line.trim()) && !isMarkerLine(line))
    .join('\n')
    .trim()
}

export function removeHighlights(sectionText) {
  const block = findBlock(sectionText)
  if (!block) return sectionText
  return sectionText.slice(0, block.start) + sectionText.slice(block.end)
}

/**
 * The block as written, from its heading to just before the next heading, with
 * trailing blank lines trimmed; null when there is no block or it has no text.
 */
export function extractBlock(sectionText) {
  if (!readBlockText(sectionText)) return null
  const block = findBlock(sectionText)
  return sectionText.slice(block.start, block.end).replace(/\s+$/, '')
}

/** Insert a block exactly as written before the first category heading (or at the end). */
export function insertBlock(sectionText, rawBlock) {
  const base = removeHighlights(sectionText)
  const block = `${rawBlock.replace(/\s+$/, '')}\n\n`
  const lines = splitLines(base)
  let offset = 0
  for (const line of lines) {
    if (CATEGORY_HEADING_RE.test(line.content)) {
      return base.slice(0, offset) + block + base.slice(offset)
    }
    offset += line.raw.length
  }
  return `${base.replace(/\s*$/, '')}\n\n${block.trimEnd()}\n`
}

/** Add one comment line to a block, directly under its hash line (or under the heading). */
export function addMarkerLine(rawBlock, marker) {
  const lines = splitLines(rawBlock)
  let at = lines.findIndex((line) => HASH_RE.test(line.content.trim()))
  if (at === -1) at = lines.findIndex((line) => HIGHLIGHTS_HEADING_RE.test(line.content.trim()))
  if (at === -1) return rawBlock
  const newline = lines[at].raw.slice(lines[at].content.length) || '\n'
  const head = lines
    .slice(0, at + 1)
    .map((line) => line.raw)
    .join('')
  const tail = lines
    .slice(at + 1)
    .map((line) => line.raw)
    .join('')
  return `${head.endsWith(newline) ? head : head + newline}${marker}${newline}${tail}`
}

/**
 * Insert a freshly generated block before the first category heading (or at
 * the end). A model draft is always marked unreviewed; pass `reviewed` only for
 * text a maintainer has already read.
 */
export function insertHighlights(sectionText, hash, paragraphs, { reviewed = false } = {}) {
  const marker = reviewed ? '' : `${UNREVIEWED_MARKER}\n`
  return insertBlock(
    sectionText,
    `${HIGHLIGHTS_HEADING}\n\n<!-- highlights-hash: ${hash} -->\n${marker}\n${paragraphs}`,
  )
}

// ---------------------------------------------------------------------------
// LLM output
// ---------------------------------------------------------------------------

/** Anything left after sanitizing that could still render as markup, a link, or a mention. */
const RESIDUE_RE = /[<>[\]@]|&(?:#\w+|[A-Za-z]\w*);|:\/\/|www\.|(?:^|\s)\/\//i
const MAX_SANITIZE_PASSES = 5

/** Apply a removal until it stops matching, so taking one match out cannot assemble another. */
function replaceUntilStable(text, pattern, replacement) {
  let current = text
  for (;;) {
    const next = current.replace(pattern, replacement)
    if (next === current) return current
    current = next
  }
}

function sanitizeOnce(raw) {
  const PREFIX_RE = /^\s*(?:#{1,6}(?:\s+|$)|[*+-](?:\s+|$)|\d+[.)](?:\s+|$)|>\s*)/
  let markup = raw.replace(/\r\n?/g, '\n')
  markup = replaceUntilStable(markup, /&(?:#\w+|[A-Za-z]\w*);/g, '')
  markup = replaceUntilStable(markup, /<!--[\s\S]*?-->/g, '')
  markup = markup.replace(/<!--[\s\S]*$/, '')
  markup = replaceUntilStable(markup, /<\/?[A-Za-z][^<>\n]*>/g, '')
  markup = replaceUntilStable(markup, /!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
  const paragraphs = markup
    .replace(/[<>[\]]/g, '')
    .replace(/(?:https?:\/\/|www\.)[^\s)]+/gi, '')
    .replace(/(^|[\s(])\/\/\S+/g, '$1')
    .replace(/@/g, '')
    .split(/\n{2,}/)
    .map((p) =>
      p
        .split('\n')
        .map((line) => {
          let out = line
          while (PREFIX_RE.test(out)) out = out.replace(PREFIX_RE, '')
          return out.trim()
        })
        .filter((line) => line && !/^(?:`{3,}|~{3,})/.test(line) && !/^(?:[-*_=]\s*){3,}$/.test(line))
        .join(' '),
    )
    .map((p) => p.replace(/\s*\u2014\s*/g, ', ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  return paragraphs.join('\n\n')
}

/**
 * Reduce model output to plain paragraphs. Commit titles are untrusted input
 * that end up in a published release body, so anything that GitHub or the
 * in-app renderer could turn into markup, a link, an image, a mention, a fence
 * or a heading is removed: HTML tags and comments (an unclosed comment drops
 * everything after it), HTML character references, every markdown link or
 * image (the text is kept, the target is dropped), all angle and square
 * brackets, bare and protocol-relative URLs, every "@", code fence lines,
 * thematic breaks, and heading, list and quote prefixes (stripped repeatedly,
 * so "- ### x" cannot leave a heading behind). Em dashes become commas. Inline
 * code and #123 references are left alone.
 *
 * One pass can assemble what an earlier step removed (a stripped "@" joining
 * "ww" and "w.host", a tag split across lines that the paragraph join puts back
 * together), so the passes repeat until the text stops changing, and the result
 * is rejected if anything markup-like is still there after a few passes.
 * @returns {string | null} null when nothing usable remains, the answer is
 *   longer than MAX_HIGHLIGHTS_CHARS, or it cannot be made plain
 */
export function sanitizeHighlights(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_HIGHLIGHTS_CHARS * 4) return null
  let text = raw
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass++) {
    const next = sanitizeOnce(text)
    if (next === text) break
    text = next
  }
  if (text === '' || text.length > MAX_HIGHLIGHTS_CHARS || RESIDUE_RE.test(text)) return null
  return text
}

export async function generateHighlights(version, grouped, apiKey, fetchImpl = fetch, retryDelayMs = RETRY_DELAY_MS) {
  const failures = []
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1 && retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    try {
      const res = await fetchImpl(DEEPSEEK_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          model: 'deepseek-v4-flash',
          // Observed on this model in the website Worker: with reasoning on, its
          // tokens are billed against max_tokens first and the answer comes back
          // empty with finish_reason "length".
          thinking: { type: 'disabled' },
          temperature: 0.3,
          max_tokens: 1400,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `Version ${version}\n\nChanges (grouped by category):\n${JSON.stringify(grouped, null, 2)}`,
            },
          ],
        }),
      })
      if (!res.ok) {
        const failure = new Error(`DeepSeek returned ${res.status}`)
        // A rejected key or request will be rejected again; only 429 and 5xx are worth a retry.
        failure.retryable = res.status === 429 || res.status >= 500
        throw failure
      }
      const data = await res.json()
      const choice = data?.choices?.[0]
      // A cut-off answer ends mid-sentence, which is worse than no overview.
      if (choice?.finish_reason === 'length') throw new Error('DeepSeek answer was cut off')
      const content = choice?.message?.content
      const text = sanitizeHighlights(content)
      if (!text) {
        throw new Error(
          typeof content === 'string' && content.length > MAX_HIGHLIGHTS_CHARS
            ? 'DeepSeek overview was too long'
            : 'DeepSeek returned no usable overview',
        )
      }
      return text
    } catch (err) {
      failures.push(err.message)
      if (err.retryable === false) break
    }
  }
  throw new Error(failures.join('; then '))
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function warn(message) {
  console.log(`::warning title=Release highlights::${message}`)
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (!summary) return
  try {
    appendFileSync(summary, `Release highlights: ${message}\n\n`)
  } catch (err) {
    // The annotation above already carries the message; a broken summary file must not fail the step.
    console.error(`Could not write the job summary: ${err.message}`)
  }
}

function versionOf(sectionText) {
  return sectionText.match(/^##\s+\[([\d.]+)]/)?.[1]
}

/** The newest section of a changelog with its version and change list, or null when it has no changes. */
function readNewestSection(text) {
  const section = parseVersionSection(text)
  if (!section) return null
  const sectionText = text.slice(section.start, section.end)
  const version = versionOf(sectionText)
  const grouped = collectChanges(sectionText)
  if (!version || Object.keys(grouped).length === 0) return null
  return { section, sectionText, version, grouped, hash: hashChanges(grouped) }
}

function reviewMessage(stored, hash, version, carriedFrom) {
  const versionMoved = carriedFrom && carriedFrom !== version
  const cause = versionMoved
    ? `The release version changed from ${carriedFrom} to ${version}, and with it the change list moved since these Highlights were written`
    : 'The change list moved since these Highlights were written'
  return (
    `${cause} (stored ${stored ?? 'none'}, now ${hash}). ` +
    `Read them against the Release PR, edit what no longer fits, then set the hash line in the block to ` +
    `<!-- highlights-hash: ${hash} -->.`
  )
}

const DRAFT_MESSAGE =
  `These Highlights are an unreviewed draft. Read them, edit what needs it, then delete the line ` +
  `${UNREVIEWED_MARKER} from the block in CHANGELOG.md on the release branch.`

/**
 * Compute the new CHANGELOG text. Returns the input unchanged when nothing
 * needs doing. Never throws for generation problems.
 *
 * Order of precedence for the newest section:
 *   1. a block that is already there stays, whatever its hash (a stale hash is
 *      reported, not repaired);
 *   2. otherwise the block from `previousText`, the release branch as it was
 *      before release-please rewrote it, is put back exactly as written;
 *   3. otherwise a draft is generated.
 */
export async function applyToChangelog(
  text,
  apiKey,
  fetchImpl = fetch,
  retryDelayMs = RETRY_DELAY_MS,
  previousText = null,
) {
  const newest = readNewestSection(text)
  if (!newest) {
    if (parseVersionSection(text)) warn('The newest changelog section has no change bullets to summarize; skipping.')
    else warn('No version heading found in CHANGELOG.md; skipping.')
    return text
  }
  const { section, sectionText, version, hash } = newest
  const splice = (next) => text.slice(0, section.start) + next + text.slice(section.end)

  if (readBlockText(sectionText)) {
    const stored = readStoredHash(sectionText)
    if (stored === hash) console.log(`Highlights for ${version} are up to date (${hash}).`)
    else warn(reviewMessage(stored, hash, version, readMarkers(sectionText).carriedFrom))
    return text
  }

  const previousSection = previousText ? parseVersionSection(previousText) : null
  const carried = previousSection ? extractBlock(previousText.slice(previousSection.start, previousSection.end)) : null
  if (carried) {
    const stored = readStoredHash(carried)
    let kept = carried
    if (stored === hash) {
      console.log(`Kept the highlights for ${version} (${hash}).`)
    } else {
      // Remember which version the text was written for, once, so the check can say why it fired.
      const writtenFor = versionOf(previousText.slice(previousSection.start, previousSection.end))
      if (writtenFor && writtenFor !== version && !readMarkers(carried).carriedFrom) {
        kept = addMarkerLine(carried, `<!-- highlights-carried-from: ${writtenFor} -->`)
      }
      warn(reviewMessage(stored, hash, version, readMarkers(kept).carriedFrom))
    }
    return splice(insertBlock(sectionText, kept))
  }

  const withoutHollowBlock = splice(removeHighlights(sectionText))
  if (!apiKey) {
    warn('DEEPSEEK_API_KEY is not set; the release will ship without a Highlights block.')
    return withoutHollowBlock
  }
  try {
    const paragraphs = await generateHighlights(version, newest.grouped, apiKey, fetchImpl, retryDelayMs)
    console.log(`Wrote a draft of the highlights for ${version} (${hash}); it stays flagged until a maintainer removes the unreviewed line.`)
    return splice(insertHighlights(sectionText, hash, paragraphs))
  } catch (err) {
    warn(`Could not generate highlights (${err.message}); the release will ship without a Highlights block.`)
    return withoutHollowBlock
  }
}

/**
 * Judge a changelog as it stands. `review` means a block with text whose hash
 * is not the hash of the current change list, and `draft` means it still carries
 * the unreviewed line (alone or together with a moved list). Both fail the
 * check. A missing block is only noted, because shipping without one is allowed.
 * @returns {{ status: 'ok' | 'missing' | 'review' | 'draft' | 'skip', message: string }}
 */
export function checkChangelog(text) {
  const newest = readNewestSection(text)
  if (!newest) return { status: 'skip', message: 'The newest changelog section has no change bullets.' }
  if (!readBlockText(newest.sectionText)) {
    return { status: 'missing', message: `The ${newest.version} section has no Highlights block.` }
  }
  const stored = readStoredHash(newest.sectionText)
  const { unreviewed, carriedFrom } = readMarkers(newest.sectionText)
  const moved = stored !== newest.hash
  if (!unreviewed && !moved) return { status: 'ok', message: `Highlights match the change list (${stored}).` }
  const reasons = []
  if (unreviewed) reasons.push(DRAFT_MESSAGE)
  if (moved) reasons.push(reviewMessage(stored, newest.hash, newest.version, carriedFrom))
  return { status: unreviewed ? 'draft' : 'review', message: reasons.join(' ') }
}

/**
 * Make a Release PR body carry the same block as CHANGELOG.md, which is what
 * the published notes are built from. release-please rebuilds the body from
 * commit subjects on every rewrite, so the block has to be put back there too.
 * @returns {{ body: string, changed: boolean }}
 */
export function syncPrBody(body, changelogText) {
  const unchanged = { body, changed: false }
  const log = parseVersionSection(changelogText)
  const pr = parseVersionSection(body)
  if (!log || !pr) return unchanged
  const logSection = changelogText.slice(log.start, log.end)
  const prSection = body.slice(pr.start, pr.end)
  if (versionOf(logSection) !== versionOf(prSection)) return unchanged

  const wanted = extractBlock(logSection)
  if (extractBlock(prSection) === wanted) return unchanged
  const next = wanted ? insertBlock(prSection, wanted) : removeHighlights(prSection)
  return { body: body.slice(0, pr.start) + next + body.slice(pr.end), changed: true }
}

function readOrExit(path, label) {
  try {
    return readFileSync(path, 'utf-8')
  } catch (err) {
    console.error(`Cannot read ${label}: ${err.message}`)
    process.exit(1)
  }
}

export async function main(argv = process.argv.slice(2)) {
  const changelogPath = resolve(process.cwd(), 'CHANGELOG.md')
  const text = readOrExit(changelogPath, 'CHANGELOG.md')

  if (argv[0] === '--check') {
    const { status, message } = checkChangelog(text)
    if (status === 'review' || status === 'draft') {
      console.log(`::error title=Highlights need review::${message}`)
      process.exit(1)
    }
    console.log(status === 'missing' ? `::notice title=Release highlights::${message}` : message)
    return
  }

  if (argv[0] === '--sync-pr-body') {
    if (!argv[1]) {
      console.error('Usage: release-highlights.mjs --sync-pr-body <body-file>')
      process.exit(2)
    }
    const bodyPath = resolve(process.cwd(), argv[1])
    const { body, changed } = syncPrBody(readOrExit(bodyPath, 'the PR body file'), text)
    if (changed) writeFileSync(bodyPath, body, 'utf-8')
    console.log(changed ? 'changed' : 'unchanged')
    return
  }

  const previousPath = process.env.HIGHLIGHTS_PREVIOUS_CHANGELOG
  const previousText = previousPath ? readOrExit(resolve(process.cwd(), previousPath), 'the previous changelog') : null
  const next = await applyToChangelog(text, process.env.DEEPSEEK_API_KEY, fetch, RETRY_DELAY_MS, previousText)
  if (next !== text) writeFileSync(changelogPath, next, 'utf-8')
}

const runningDirectly =
  process.argv[1] &&
  (process.argv[1].endsWith('release-highlights.mjs') || process.argv[1].endsWith('release-highlights'))

if (runningDirectly) {
  await main()
}
