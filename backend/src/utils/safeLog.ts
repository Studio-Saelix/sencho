import { randomUUID } from 'crypto';
import { getErrorMessage } from './errors';
import { getPilotBridgeSecret } from '../services/pilotBridgeAuth';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\r\n\t\x00-\x1F\x7F]/g;

/**
 * Strip CR, LF, tab, and other ASCII control characters from a value before
 * embedding it in a log line. Prevents log-injection attacks where untrusted
 * input could forge multi-line log entries or terminal escape sequences.
 *
 * Use at every site where a user-controlled string flows into console.log /
 * console.warn / console.error, including via template literals.
 */
export function sanitizeForLog(value: unknown): string {
  const s = typeof value === 'string' ? value : String(value);
  return redactAgeSecretKeys(s.replace(CONTROL_CHARS_REGEX, ''));
}

/** Longest run of separator characters a key may be broken by and still be followed. */
const KEY_GAP_MAX = 64;
/** Letters and digits redacted after the prefix: a standard key's data, or the post-quantum form's. */
const KEY_DATA_MAX = 58;
const PQ_KEY_DATA_MAX = 160;
/**
 * What may follow a run of backslashes to make one escaped character: `\n`,
 * `\t`, `\a`, `\e`, `\"`, `\x0B`, `\u000b`, `\u{b}`, `\U0000000b`, octal
 * `\013`. The run itself may be any length, so an escape whose backslash was
 * escaped again (`\\x0B`, `\\\\n`) reads as one escape too. A run with no body
 * after it is a run of separators.
 */
const BACKSLASH_BODY = /x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f]{1,6}\}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[0-7]{1,3}|[nrtbfvaeE"'/]/y;
/**
 * A percent escape (`%0B`) or an HTML entity (`&#11;`, `&#x0B;`, `&nbsp;`),
 * each also with its leader escaped again any number of times (`%250B`,
 * `&amp;amp;#11;`).
 */
const OTHER_ESCAPE = /%(?:25)*[0-9A-Fa-f]{2}|&(?:amp;)*(?:#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/y;

/**
 * The escape at `i`: how much text it takes, and how many characters it
 * stands for, which is what counts toward a gap. An escape written again any
 * number of times still stands for one character; a run of backslashes with
 * no body after it stands for as many. Null when no escape starts there.
 * Linear in what it reads.
 */
function escapeAt(value: string, i: number): { length: number; stands: number } | null {
  const code = value.charCodeAt(i);
  if (code === 0x5c) {
    // The run is counted here rather than in the pattern, so a long run of
    // backslashes is read once instead of retried from every position.
    let j = i;
    while (j < value.length && value.charCodeAt(j) === 0x5c) j += 1;
    BACKSLASH_BODY.lastIndex = j;
    const body = BACKSLASH_BODY.exec(value);
    return body ? { length: j - i + body[0].length, stands: 1 } : { length: j - i, stands: j - i };
  }
  if (code === 0x25 || code === 0x26) {
    OTHER_ESCAPE.lastIndex = i;
    const escape = OTHER_ESCAPE.exec(value);
    return escape ? { length: escape[0].length, stands: 1 } : null;
  }
  return null;
}

/** One character as the key view reads it: an ASCII letter or digit, lower-cased, or null. */
function keyViewChar(ch: string): string | null {
  if (ch.length === 1) {
    const code = ch.charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a)) return ch;
    if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code + 0x20);
  }
  // A fullwidth or other compatibility form of a letter or digit reads as it.
  if (ch.charCodeAt(0) > 0x7f) {
    const folded = ch.normalize('NFKC');
    if (/^[0-9A-Za-z]$/.test(folded)) return folded.toLowerCase();
  }
  return null;
}

/** The key view of a text: its letters and digits, each with where it starts in the text. */
interface KeyView {
  /**
   * Lower-cased letters and digits; `|` marks a run of more than 64
   * separators, an escape counting as the one character it stands for.
   */
  flat: string;
  /** Where each view character starts in the text; a `|` takes the next letter's start. */
  origin: number[];
}

/**
 * Build one reading of the text. With `escapes` set, every escape a serialized
 * line writes for one character is a separator (reading A); without it, only
 * the backslash and the `%` and `&` leaders are, and the characters after them
 * are read as they stand (reading B). A character after a backslash is either
 * an escape body or a letter of the key, and the text cannot say which: `\a`
 * is a bell in a C string and the `a` of `C:\age-secret-key-1...` in a path.
 */
function keyView(value: string, escapes: boolean): KeyView {
  const view: string[] = [];
  const origin: number[] = [];
  let gap = 0;
  for (let i = 0; i < value.length;) {
    // Only `\`, `%` and `&` open an escape.
    const escape = escapes ? escapeAt(value, i) : null;
    if (escape !== null) {
      gap += escape.stands;
      i += escape.length;
      continue;
    }
    // Code points, not code units, so a character outside the BMP is one.
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    const read = keyViewChar(ch);
    if (read !== null) {
      if (gap > KEY_GAP_MAX) {
        view.push('|');
        origin.push(i);
      }
      view.push(read);
      origin.push(i);
      gap = 0;
    } else {
      gap += 1;
    }
    i += ch.length;
  }
  return { flat: view.join(''), origin };
}

/** The first view position whose character starts at or after `offset` in the text. */
function viewIndexAt(view: KeyView, offset: number): number {
  let lo = 0;
  let hi = view.origin.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (view.origin[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where a key's window ends in the text on one reading: after `limit` letters
 * and digits from `offset`, or earlier at a run of more than 64 separators.
 * Never before `offset`.
 */
function windowEnd(value: string, view: KeyView, offset: number, limit: number): number {
  const start = viewIndexAt(view, offset);
  let end = start;
  while (end < view.flat.length && end - start < limit && view.flat[end] !== '|') end += 1;
  if (end === start) return offset;
  const last = view.origin[end - 1];
  return last + String.fromCodePoint(value.codePointAt(last)!).length;
}

/**
 * Replace every age secret key in text. A parser that rejects a key quotes it
 * in its error, and a key with typos in it is still the key, since its checksum
 * can correct it. Both log scrubbers run this, so a message that reaches a log
 * line through either one cannot carry a key.
 *
 * No leak is acceptable and over-redaction is: after every occurrence of the
 * prefix the text is redacted as far as a key could reach, whatever it holds.
 * The prefix and the key are read on a view of the text that keeps only
 * letters and digits (a compatibility form such as a fullwidth letter reads as
 * the plain one); everything else is a separator. On that view the prefix is
 * `AGE-SECRET-KEY-1` or `AGE-SECRET-KEY-PQ-1` without its hyphens, and the
 * redaction runs over the next 58 letters and digits (160 for the post-quantum
 * form), stopping earlier only at a run of more than 64 separators (an escape
 * counts as the one character it stands for).
 *
 * A character after a backslash is either an escape body or a letter of the
 * key, so the text is read both ways (`keyView`): once with every escape a
 * serialized line writes for one character as a separator, once with only the
 * backslashes and the `%` and `&` leaders as separators. A prefix found in
 * either reading is redacted, and the window after it is measured on both
 * readings from where the prefix ends, taking the farther end, so an escape
 * that hides a prefix letter in one reading and one that pads the key in the
 * other cannot leave a tail. Every occurrence of the prefix is taken on its
 * own and the ranges are joined, so a mention of the prefix just before a key
 * cannot use up the window and let the key's tail through. Text that only
 * mentions the prefix is redacted with what follows it, by design: product
 * messages name "an age secret key" in words instead. Two passes build the
 * readings and one scans each, so the cost is linear in the input.
 *
 * This is defence in depth: the error paths no longer carry a pasted key at
 * all. Known limits, not followed: a typo inside the prefix itself; a
 * look-alike letter that is not a compatibility form (a Cyrillic `А`); a gap
 * of more than 64 separators inside a key; a key split across two arguments
 * that are scrubbed separately; and other text interleaved into a key.
 */
export function redactAgeSecretKeys(value: string): string {
  // No cheaper pre-check in front of the readings: a pre-check that read the
  // text any other way (normalizing first, say) could decide there is no key
  // where a reading would find one.
  const readings = [keyView(value, true), keyView(value, false)];
  const ranges: Array<{ start: number; end: number; pq: boolean }> = [];
  for (const reading of readings) {
    const prefix = /agesecretkey(pq)?1/g;
    let match: RegExpExecArray | null;
    while ((match = prefix.exec(reading.flat)) !== null) {
      const pq = match[1] !== undefined;
      const lastPrefixChar = reading.origin[match.index + match[0].length - 1];
      const dataStart = lastPrefixChar + String.fromCodePoint(value.codePointAt(lastPrefixChar)!).length;
      const limit = pq ? PQ_KEY_DATA_MAX : KEY_DATA_MAX;
      let end = dataStart;
      for (const other of readings) end = Math.max(end, windowEnd(value, other, dataStart, limit));
      ranges.push({ start: reading.origin[match.index], end, pq });
      // The next search starts just after this prefix, not after its window, so
      // a later prefix inside the window opens a window of its own.
      prefix.lastIndex = match.index + 1;
    }
  }
  // Join the ranges of both readings that overlap or touch, in order of start.
  ranges.sort((a, b) => a.start - b.start);
  const joined: Array<{ start: number; end: number; pq: boolean }> = [];
  for (const range of ranges) {
    const last = joined[joined.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
      last.pq = last.pq || range.pq;
    } else {
      joined.push({ ...range });
    }
  }
  let out = '';
  let from = 0;
  for (const range of joined) {
    out += value.slice(from, range.start) + (range.pq ? 'AGE-SECRET-KEY-PQ-1[redacted]' : 'AGE-SECRET-KEY-1[redacted]');
    from = range.end;
  }
  return out + value.slice(from);
}

/**
 * The closing parentheses at the end of a matched keyword value that are not
 * accounted for by a `(` inside it. A Doctor message wraps the image in
 * parentheses, so those are the sentence's punctuation; the rest are kept
 * redacted. Only `)` characters are ever returned, so everything else in the
 * value stays hidden. A secret that itself ends in `)` gives up the unmatched
 * closers at its end, however many there are; that is the price of the message
 * reading as a sentence, since the two cannot be told apart. The scan is a
 * backward walk plus one count, both linear, so a long run of `)` costs no more
 * than the rest of the pass.
 */
function trailingParentheses(value: string): string {
  let runStart = value.length;
  while (runStart > 0 && value[runStart - 1] === ')') runStart -= 1;
  let opens = 0;
  for (let i = 0; i < runStart; i += 1) {
    if (value[i] === '(') opens += 1;
  }
  return ')'.repeat(Math.max(0, value.length - runStart - opens));
}

/**
 * Replace this boot's Pilot bridge secret wherever it appears in text. The
 * secret is a path segment of every Pilot loopback URL, so a routine failure
 * path that echoes one would otherwise write it to a log or persist it. The
 * replacement is over the exact value this process generated, not a shape
 * rule, so text that merely looks similar is untouched.
 */
export function redactBridgeSecret(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  const secret = getPilotBridgeSecret();
  return text.includes(secret) ? text.split(secret).join('[redacted]') : text;
}

export function redactSensitiveText(value: unknown): string {
  const s = redactAgeSecretKeys(redactBridgeSecret(typeof value === 'string' ? value : String(value)));
  return s
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/=]+/gi, 'Bearer [redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [redacted]')
    // The lookbehind is what keeps this linear. Without it the greedy first
    // segment is retried from every offset of a long run that holds no dot, so
    // a 60 kB label value costs seconds and blocks the event loop; Docker
    // metadata is untrusted and unbounded. It only forbids a match that starts
    // inside a base64url run, which is not where a JWT begins.
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]')
    // Any URL scheme, since a credential rides in postgres://, redis://, and
    // amqp:// strings as readily as in http(s) ones. The user may be empty
    // (redis://:pw@host), and the password runs to the last `@` of the authority,
    // so a raw `@` inside it does not leave its tail behind. The userinfo may
    // also be a lone token with no colon (https://ghp_token@host), which is how a
    // Git provider token is written, so that form is redacted too. Only that
    // token form stops at a quote or a comma, which end a URL in JSON and YAML,
    // so it cannot run on into the next value. The scheme length is bounded to
    // keep a long dotted run from backtracking quadratically.
    // A lone user after ssh:// or sftp:// (or a +ssh form such as git+ssh://) is
    // a login name, not a secret, so only a password after it is redacted there.
    .replace(
      /([a-z][a-z0-9+.-]{0,31}):\/\/(?:([^/\s:@]*:[^/\s]+)|[^/\s:"',]+)@/gi,
      (match, scheme: string, withPassword: string | undefined) =>
        withPassword === undefined && /(?:^|\+)(?:ssh|sftp)$/i.test(scheme) ? match : `${scheme}://[redacted]@`,
    )
    // Scheme-less registry credentials, which lead an image reference
    // (user:password@registry.example.com/repo/image:tag). Compose echoes the
    // reference back in its own errors. Two constraints keep this narrow:
    // the credential must start a token, and the `@` must be followed by a host
    // and a path. The second is what separates a credential from a digest: in
    // repo/image:tag@sha256:... the `@` is followed by an algorithm and hex, and
    // never by a `/`. Without it every digest pin loses its repository and tag,
    // which is the text a GitOps diagnosis is built from. The first keeps a URL
    // path that merely contains `a:b@c/` from being read as a credential.
    // The credential may also lead a protocol-relative reference (//user:pw@host/x),
    // where the `//` is what precedes it. A `//` right after a `:` is a scheme
    // separator, not a protocol-relative authority, so the `(?<!:)` skips it and
    // the scheme rule above decides (which keeps ssh://git@host/x intact). Its
    // password may be absent (ghp_token@ghcr.io/x/app), as in a token-only
    // registry login.
    // The user takes unreserved characters, `%`, a raw `@` (so a lone token that
    // holds one leaves no tail), and the sub-delimiters that do not open a token
    // (`'(),=` do, so a match starts after them), so a percent-encoded name
    // (user%40corp) is caught. The password runs to the
    // last `@` before the first `/` that still leads to a host and a path, so a
    // raw `@` inside it leaves no tail behind. It stops at a quote, which ends an
    // image reference in YAML and JSON, so a digest pin before a quote keeps its
    // text, and it is capped at 1024 characters, which keeps the backtracking
    // over its `@` runs linear in the input.
    // A lone token is indistinguishable from an address with a path
    // (ops@corp.example/team) or a package reference (lodash@4.17.21/dist), which
    // are redacted as well.
    // The narrowing has a known cost: a credential with no path after the host
    // is not caught, and neither is one whose password contains a `/`, a quote,
    // or more than 1024 characters (an unencoded quote or a kilobyte of password
    // is not a credential an image reference carries). The rule
    // also over-matches text shaped like a time and a host, "10:30@host/a", or a
    // query pair, "a&b:c@d/e", which is indistinguishable from a user and
    // password. That direction is deliberate: an over-redacted log line costs a
    // word, an under-redacted one leaks.
    .replace(
      /(^|[\s"'=,()]|(?<!:)\/\/)[A-Za-z0-9._~%!$&*+;@-]+(?::[^/\s"']{1,1024})?@(\[[^\]\s]+\]|[A-Za-z0-9.-]+(?::\d+)?\/)/g,
      (_match, lead: string, host: string) => `${lead}[redacted]@${host}`,
    )
    // Keyword-led secrets, tolerating a JSON/YAML quoting boundary between the
    // key and its separator, so `"PASSWORD": "s3cret"` is caught like
    // `PASSWORD=s3cret`. A value ends at whitespace, a comma, a semicolon, or a
    // quote. The closers left after subtracting the `(` count in the value are
    // the sentence's punctuation; a Doctor message wraps the image in
    // parentheses, and eating that closer left the sentence reading as
    // truncated. The helper returns only `)` characters, so a secret holding one
    // mid-token is still redacted whole.
    .replace(
      /((?:authorization|token|password|secret|api[_-]?key)["']?\s*[:=]\s*["']?)([^\s,;"']+)/gi,
      (_match, prefix: string, value: string) => `${prefix}[redacted]${trailingParentheses(value)}`,
    )
    .replace(/\/home\/[^/\s'"]+/g, '/home/<user>')
    .replace(/\/Users\/[^/\s'"]+/g, '/Users/<user>')
    .replace(/([A-Za-z]):\\Users\\[^\\/\s'"]+/g, '$1:\\Users\\<user>');
}

// The digest a reference may end in: @algorithm:hex, such as @sha256:1a2b...
const IMAGE_DIGEST_TAIL = /@[A-Za-z][A-Za-z0-9]*(?:[+._-][A-Za-z][A-Za-z0-9]*)*:[0-9A-Fa-f]{32,}$/;

/**
 * An image reference with any credential removed. A Compose `image` value has
 * no userinfo, so an `@` that is not the digest separator can only open a
 * credential, and everything before the last one is dropped. This follows the
 * reference's own grammar instead of the text-shape heuristics of
 * `redactSensitiveText`, so it holds for a password with a space, a `/`, a
 * quote, or any length, and for a host with no path. Docker decodes the request
 * path once, so an authored `%40` can open a credential the written spelling
 * hides; decode once more before deciding there is none.
 *
 * This step removes only the reference's userinfo. A value written as-is to a
 * wire field or a log line also needs the text pass for the secret forms a
 * complete image can carry beside it, so use `redactImageForDisplay` there; a
 * caller that runs `redactSensitiveText` itself may use this step alone. Free
 * text that merely contains an image still goes through `redactSensitiveText`.
 */
export function redactImageReference(image: string): string {
  // The decoded spelling is what Docker parses, and a literal `@` can sit
  // before an encoded one (`user@pw%40host/app`), so read the last `@` from the
  // decoded form rather than the authored one.
  const decoded = decodeDockerImagePath(image);
  const reference = splitImageReference(decoded);
  return reference === null ? image : `[redacted]@${reference.rest}`;
}

/**
 * An image value as both a Doctor wire field and the Doctor server log write
 * it: the reference grammar removes a credential whatever characters it holds,
 * then the text pass removes the secret forms a complete value can carry beside
 * it (a `token=` query pair, a `password=`, `api_key=`, or `Bearer` credential,
 * a JWT), including one Compose resolved from an environment variable. The wire
 * and the log name the same image for the same failure, so they must hide the
 * same secret; both call this.
 */
export function redactImageForDisplay(image: string): string {
  return redactSensitiveText(redactImageReference(image));
}

/**
 * Split an image reference into its credential and the rest, or return null
 * when it has no credential. The digest tail is removed before the last `@` is
 * read, so a digest pin is never mistaken for userinfo.
 */
function splitImageReference(image: string): { userinfo: string; rest: string } | null {
  const digest = IMAGE_DIGEST_TAIL.exec(image);
  const head = digest === null ? image : image.slice(0, digest.index);
  const at = head.lastIndexOf('@');
  if (at === -1) return null;
  return {
    userinfo: head.slice(0, at),
    rest: `${head.slice(at + 1)}${digest === null ? '' : digest[0]}`,
  };
}

/**
 * Decode the percent escapes Docker's router resolves before it parses an
 * image request path. Go's `URL.Path` is decoded once, so `%2f` reaches the
 * reference parser as `/` and `%3a` as `:`. A syntactically malformed escape
 * is rejected before routing, but an escape that decodes to an invalid UTF-8
 * byte is not: Go keeps the byte in the path, and the JSON error body rewrites
 * it as U+FFFD. Decode the escape bytes as UTF-8 with replacement so the
 * spelling matches that echo, and keep the valid escapes even beside a broken
 * one.
 */
export function decodeDockerImagePath(image: string): string {
  if (!image.includes('%')) return image;
  try {
    return decodeURIComponent(image);
  } catch {
    const encoder = new TextEncoder();
    const bytes: number[] = [];
    let literalStart = 0;
    for (let i = 0; i < image.length; i += 1) {
      if (image[i] !== '%') continue;
      const hex = image.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) continue;
      for (const byte of encoder.encode(image.slice(literalStart, i))) bytes.push(byte);
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
      literalStart = i + 1;
    }
    for (const byte of encoder.encode(image.slice(literalStart))) bytes.push(byte);
    return decodeUtf8WithReplacement(bytes);
  }
}

/**
 * Decode UTF-8 bytes, replacing each invalid byte with U+FFFD the way Go's JSON
 * encoder does. `TextDecoder` collapses a truncated multi-byte sequence into
 * one replacement character, which would leave the bytes after it looking like
 * a different spelling; Go advances one byte at a time, so a credential cannot
 * hide its tail behind a broken sequence.
 */
function decodeUtf8WithReplacement(bytes: readonly number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const first = bytes[i];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      i += 1;
      continue;
    }
    let size: number;
    let codePoint: number;
    if (first >= 0xC2 && first <= 0xDF) {
      size = 2;
      codePoint = first & 0x1F;
    } else if (first >= 0xE0 && first <= 0xEF) {
      size = 3;
      codePoint = first & 0x0F;
    } else if (first >= 0xF0 && first <= 0xF4) {
      size = 4;
      codePoint = first & 0x07;
    } else {
      out += '\uFFFD';
      i += 1;
      continue;
    }
    if (i + size > bytes.length) {
      out += '\uFFFD';
      i += 1;
      continue;
    }
    let valid = true;
    for (let j = 1; j < size; j += 1) {
      const next = bytes[i + j];
      if ((next & 0xC0) !== 0x80) {
        valid = false;
        break;
      }
      codePoint = (codePoint << 6) | (next & 0x3F);
    }
    const overlong = size === 3 && codePoint < 0x800;
    const surrogate = codePoint >= 0xD800 && codePoint <= 0xDFFF;
    const outOfRange = size === 4 && (codePoint < 0x10000 || codePoint > 0x10FFFF);
    if (!valid || overlong || surrogate || outOfRange) {
      out += '\uFFFD';
      i += 1;
      continue;
    }
    out += String.fromCodePoint(codePoint);
    i += size;
  }
  return out;
}

/** How many `cause` links to fold into a log message before giving up on it. */
const MAX_CAUSE_DEPTH = 3;

/**
 * A caught value's message, ready to sit in a log line.
 *
 * The one spelling of the four steps every failure log needs: a message (a
 * non-`Error` throw has none), the cause chain folded in, sensitive text
 * removed, control characters stripped.
 *
 * The chain is folded in here rather than by logging the raw error beside this
 * string, which is the shape this replaced: `console.error` inspects an `Error`
 * by printing its stack, and a stack's first line is the message that the second
 * step just redacted, so passing both put the secret back. Wrapped errors are
 * also the ones that need the chain: a rejected `fetch` reads only `fetch
 * failed`, and the reason an operator can act on (`ECONNREFUSED`,
 * `getaddrinfo ENOTFOUND`) is on its `cause`, which `getErrorMessage` does not
 * reach on its own.
 *
 * Pass the image a failure is about in `options.imageRef` when the caught error
 * may quote it. Docker echoes the reference in its errors, and a password can
 * hold a `/`, a space, or a quote that the text-shape rules deliberately do not
 * treat as one, so the reference's own grammar has to run first. Docker may
 * also quote only the repository name it parsed from the request path, which it
 * decodes once and may normalize into a Docker Hub form, so an image whose
 * authored or decoded spelling carries a credential has that whole structured
 * field redacted rather than reconstructed. A digest pin with no userinfo is
 * left intact.
 */
export function errorMessageForLog(error: unknown, options?: { imageRef?: string }): string {
  const message = messageWithCause(error);
  const text = options?.imageRef ? redactImageInText(message, options.imageRef) : message;
  return sanitizeForLog(redactSensitiveText(redactBridgeSecret(text)));
}

/** Replace a known image reference and any credential fragment Docker echoes after rewriting it. */
function redactImageInText(text: string, imageRef: string): string {
  // Docker receives the reference inside a URL path and its router decodes that
  // path once before the reference parser sees it, so the daemon can echo a
  // spelling the Compose file never held. The decoded spelling is also the
  // credential boundary: a literal `@` in the authored spelling can sit inside
  // the password (`user@pw%40host/app`), so only the decoded split may decide
  // what is credential-free. Replace an authored occurrence with that decoded
  // rest, never with the authored rest that may still hold the password tail.
  const decoded = decodeDockerImagePath(imageRef);
  const reference = splitImageReference(decoded);
  if (reference === null) return text;

  // The literal marker is attacker-controlled text: a credential can contain
  // it, and a previous call's output contains it too. The quoted-name passes
  // have to tell text these passes reduced from text the daemon quoted, so
  // every replacement writes this per-call sentinel and the result turns it
  // back into the marker. The suffix pass writes a second sentinel around the
  // fields it settled, so the no-suffix pass can tell a quote that already
  // ended at the daemon's own closing parenthesis from one that may continue
  // past a `)` inside the credential. Random suffixes keep the input from
  // forging either.
  const sentinel = `\u0000${randomUUID()}\u0000`;
  const settled = `\u0000${randomUUID()}\u0000`;
  const spellings = imageRef.includes('%')
    ? [...new Set([imageRef, decoded])]
    : [imageRef];
  let out = text;
  for (const spelling of spellings) {
    out = out.split(spelling).join(`${sentinel}@${reference.rest}`);
  }

  const bareFragments = new Set<string>();
  const anchoredFragments = new Set<string>();
  // The authored spelling is useful for a partial echo the daemon took before
  // decoding, but only when its literal `@` is the same separator the decoded
  // spelling ends at. A `%40` after the last literal `@` moves the separator
  // into the encoded part, and the authored split would then treat the password
  // tail as a repository.
  const authored = authoredImageReference(imageRef);
  const encodedSeparator = authoredSeparatorPrefix(imageRef);
  for (const candidate of authored === null || authored.userinfo === reference.userinfo
    ? [reference]
    : [reference, authored]) {
    const { userinfo } = candidate;
    if (userinfo.includes(':') || userinfo.length >= 8) bareFragments.add(userinfo);
    const slash = userinfo.indexOf('/');
    const tail = slash === -1 ? '' : userinfo.slice(slash + 1);
    // Anchoring each fragment to the host's `@` keeps a short password piece
    // from rewriting unrelated words. A `user:password` userinfo is
    // credential-shaped even when short, and a long token is distinctive, so
    // an echo of either is removed even without the host's `@`. A short
    // token-only userinfo is removed only before the `@`: replacing a bare
    // two- or three-letter token would rewrite ordinary words, and Docker's
    // echo keeps the `@`.
    anchoredFragments.add(userinfo);
    if (tail) anchoredFragments.add(tail);
  }
  if (encodedSeparator !== null) {
    if (encodedSeparator.includes(':') || encodedSeparator.length >= 8) {
      bareFragments.add(encodedSeparator);
    }
    anchoredFragments.add(encodedSeparator);
  }

  for (const fragment of bareFragments) {
    if (!/[A-Za-z0-9]/.test(fragment)) continue;
    out = out.split(fragment).join(sentinel);
  }
  // Remove a fragment anchored to the host's `@` before the quoted-name pass,
  // so a quote that still holds the host keeps its redacted host/path context
  // instead of collapsing to a bare marker. Punctuation-only pieces carry no
  // credential value, and replacing them would mangle the rest of the message.
  // The authored spelling can hide that anchor behind `%40`, so cover it too.
  for (const fragment of anchoredFragments) {
    if (!/[A-Za-z0-9]/.test(fragment)) continue;
    out = out.split(`${fragment}@`).join(`${sentinel}@`);
    out = out.split(`${fragment}%40`).join(`${sentinel}%40`);
  }
  // The invalid-reference error quotes the repository name the daemon parsed,
  // which can come from a path it decoded, a Docker Hub name it normalized, or
  // a byte the JSON body rewrote as U+FFFD. Reconstructing every form is not
  // exhaustive, so redact the structured field as a whole whenever the authored
  // or decoded spelling carries a credential: the failure reason and the
  // redacted reference stay, and only the name is lost. A field an earlier pass
  // already reduced keeps the host context it still holds, but only when that
  // context is validated against the credential-free part of the reference.
  out = redactQuotedRepositoryNames(out, reference.rest, sentinel, settled);
  // A different daemon error shape may quote a name without either known
  // suffix. Its closing parenthesis is ambiguous, so every field the suffix
  // pass did not settle takes the rest of the message with it.
  out = redactNoSuffixQuotedNames(out, sentinel, settled);
  return out.split(settled).join('').split(sentinel).join(REDACTION_MARKER);
}

/**
 * Split the authored spelling only when its literal `@` is the separator the
 * decoded spelling ends at. An encoded `@` after the last literal one is the
 * real separator, and splitting the authored form there would call the
 * password tail a repository.
 */
function authoredImageReference(image: string): { userinfo: string; rest: string } | null {
  if (!image.includes('%')) return splitImageReference(image);
  if (encodedSeparatorIndex(image) > headWithoutDigest(image).lastIndexOf('@')) return null;
  return splitImageReference(image);
}

/** The reference without its `@algorithm:hex` digest tail. */
function headWithoutDigest(image: string): string {
  const digest = IMAGE_DIGEST_TAIL.exec(image);
  return digest === null ? image : image.slice(0, digest.index);
}

/**
 * The position of an encoded `@` that can be the credential separator: it must
 * sit in the authority, before the first `/`. A `%40` in the repository path is
 * ordinary text, not a separator, so search the authority alone rather than
 * letting a later path escape hide an earlier separator.
 */
function encodedSeparatorIndex(image: string): number {
  if (!image.includes('%')) return -1;
  const slash = image.indexOf('/');
  const authority = slash === -1 ? image : image.slice(0, slash);
  return authority.toLowerCase().lastIndexOf('%40');
}

/**
 * The authored credential text when `%40` is the separator and the authored
 * split above is therefore unusable. A partial echo of that spelling still
 * has to lose the password before the encoded `@`. A digest's literal `@` is
 * not the credential separator, so read the last literal `@` from the
 * digest-free head.
 */
function authoredSeparatorPrefix(image: string): string | null {
  const encodedAt = encodedSeparatorIndex(image);
  if (encodedAt === -1 || encodedAt <= headWithoutDigest(image).lastIndexOf('@')) return null;
  return image.slice(0, encodedAt);
}

const REDACTION_MARKER = '[redacted]';

/** The suffixes Docker's reference parser follows a quoted repository name with. */
const QUOTED_REPOSITORY_NAME_SUFFIXES = [
  ' must be lowercase',
  ', cannot specify 64-byte hexadecimal strings',
];

/**
 * Normalize a quoted repository name that an earlier pass reduced, or return
 * null when the name may still carry a credential. A bare `[redacted]` proves
 * nothing: a credential can contain the literal, and the daemon can quote it
 * inside a longer name. The per-call sentinel proves this call produced the
 * text, and the caller only uses this helper where a known suffix gives the
 * daemon's own closing parenthesis, so a previous call's marker shape can be
 * kept there for idempotence. A kept field is returned in sentinel form: a
 * bare marker stays bare, and `sentinel@` (or marker@) keeps only a prefix of
 * the credential-free rest of the reference, which by construction contains no
 * credential.
 */
function keptRedactedContext(quotedName: string, safeRest: string, sentinel: string): string | null {
  const marker = quotedName.startsWith(sentinel)
    ? sentinel
    : quotedName.startsWith(REDACTION_MARKER)
      ? REDACTION_MARKER
      : null;
  if (marker === null) return null;
  if (quotedName === marker) return sentinel;
  if (!quotedName.startsWith(`${marker}@`)) return null;
  const context = quotedName.slice(marker.length + 1);
  if (!safeRest.startsWith(context)) return null;
  return `${sentinel}${quotedName.slice(marker.length)}`;
}

/**
 * Redact the repository name Docker quotes in an invalid-reference error.
 *
 * A credential can hold a `)` and even one of the suffixes, so the name ends at
 * the last `)` that one of those suffixes follows rather than at the first. The
 * scan is linear: a regular expression over the same text backtracks
 * quadratically on a message built from many `repository name (` runs.
 */
function redactQuotedRepositoryNames(text: string, safeRest: string, sentinel: string, settled: string): string {
  const phrase = 'repository name (';
  let out = '';
  let copied = 0;
  let searchFrom = 0;
  while (true) {
    const openAt = text.indexOf(phrase, searchFrom);
    if (openAt === -1) break;
    // Greedy on purpose: a name can contain a suffix phrase, so the last match
    // is the daemon's closing parenthesis. A span that crosses several quoted
    // fields does not keep its context, so over-redacting two names stays the
    // safe direction. The scan consumes to the last close, so the loop stays
    // linear over the message.
    let closeAt = -1;
    for (let i = openAt + phrase.length; i < text.length; i += 1) {
      if (text[i] !== ')') continue;
      for (const suffix of QUOTED_REPOSITORY_NAME_SUFFIXES) {
        if (text.startsWith(suffix, i + 1)) {
          closeAt = i;
          break;
        }
      }
    }
    if (closeAt === -1) break;
    const quotedName = text.slice(openAt + phrase.length, closeAt);
    const kept = keptRedactedContext(quotedName, safeRest, sentinel);
    out += `${text.slice(copied, openAt)}repository name (${settled}${kept ?? sentinel})`;
    copied = closeAt + 1;
    searchFrom = closeAt + 1;
  }
  out += text.slice(copied);
  return out;
}

/**
 * Redact a quoted repository name that has no known daemon suffix. Only the
 * phrase is rewritten, so a short prefix such as `Pass` does not rewrite the
 * same word elsewhere in the message, and the scan is linear in the message
 * length.
 *
 * Without a recognised suffix there is no trusted end to the name: a `)` in a
 * credential would make the first one too early and leave the tail behind.
 * Even a field this call reduced can be followed by more of the credential, so
 * only a field the suffix pass settled keeps its text; any other field takes
 * the rest of the message with it. That drops the failure reason after an
 * unrecognised shape, which is the safe direction: keeping it would keep the
 * credential tail the same ambiguity hides.
 */
function redactNoSuffixQuotedNames(text: string, sentinel: string, settled: string): string {
  const phrase = 'repository name (';
  let out = '';
  let copied = 0;
  let searchFrom = 0;
  while (true) {
    const openAt = text.indexOf(phrase, searchFrom);
    if (openAt === -1) break;
    const closeAt = text.indexOf(')', openAt + phrase.length);
    const quotedName = closeAt === -1 ? '' : text.slice(openAt + phrase.length, closeAt);
    if (closeAt !== -1 && quotedName.startsWith(settled)) {
      searchFrom = closeAt + 1;
      continue;
    }
    out += `${text.slice(copied, openAt)}repository name (${sentinel})`;
    copied = text.length;
    break;
  }
  out += text.slice(copied);
  return out;
}

function messageWithCause(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    parts.push(current.message);
    current = current.cause;
  }
  // A throw that is not an `Error` has no message to fold, and reads as `unknown`.
  return parts.length > 0 ? parts.join(': ') : getErrorMessage(error, 'unknown');
}
