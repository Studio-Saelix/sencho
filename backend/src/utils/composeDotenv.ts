/**
 * The environment-file reader Compose uses for a project's interpolation
 * environment, and for the `env_file` values a service's container receives
 * (`ComposeEnvFiles.assigned`, `format: raw` included).
 *
 * Compose does not read these files with a dotenv(1) parser. A quoted value may
 * span lines, a double-quoted value expands backslash escapes and then `${VAR}`
 * references, an unquoted value ends at " #", `export` is optional, and a
 * reference resolves against the process environment first and then the
 * assignments already read (earlier files, and earlier lines of the same file).
 * `COMPOSE_FILE` and `COMPOSE_PATH_SEPARATOR` come out of that reading, so a
 * reader that disagrees picks a different project than the deploy ran.
 *
 * A file whose bytes begin with a UTF-8 BOM is read from after it, the way
 * Compose trims one before parsing. It is the file's first bytes only: a BOM
 * anywhere else is a name character Compose rejects.
 *
 * Anything this reader cannot reproduce exactly (an unterminated quote, a
 * malformed template, a required variable with no value, a name it cannot
 * parse) throws `ComposeEnvFileError`. Callers turn that into an explicit
 * unknown rather than a guessed layer set.
 *
 * Mirrors compose-go dotenv/parser.go, dotenv/env.go, and template/template.go.
 * The raw reader has no upstream file to mirror: it follows what `docker compose
 * config` renders for a `format: raw` file.
 */

/** Resolves a name: a string when set (possibly empty), undefined when unset. */
export type ComposeEnvLookup = (name: string) => string | undefined;

/** The text cannot be read the way Compose reads it. */
export class ComposeEnvFileError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ComposeEnvFileError';
  }
}

/** Compose's chain separator when COMPOSE_PATH_SEPARATOR is unset or empty. */
export const DEFAULT_PATH_SEPARATOR = ':';

/**
 * Bounds for a caller that reads env files it does not trust. Interpolation
 * copies the value of every variable a line names, so a few kilobytes of
 * `${A}${A}` over a value that doubles on each line can build gigabytes.
 */
export interface ComposeEnvLimits {
  /** Longest value, before interpolation, in UTF-16 code units. */
  maxRawValue: number;
  /** Code units one statement may copy out of the variables it names. */
  maxStatementReads: number;
  /** Deepest `${` nesting a value may have; deeper costs quadratic time. */
  maxTemplateDepth: number;
  /**
   * Code units every statement may copy and store, counted across every reader
   * that shares this object, so many small readers cannot add up to a large one.
   */
  shared: { remaining: number };
}

/**
 * The deepest brace nesting in `text`. Every `{` counts as a level, not only
 * `${`, because the expander's own walk (`firstBraceClose`) counts any `{` and
 * skips the byte after it, so a `{` it does not close would otherwise keep a
 * template open that a `${`-only count had already closed. It over-counts, which
 * only errs toward refusing a deeper value.
 */
export function templateNestingDepth(text: string): number {
  let depth = 0;
  let deepest = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') {
      depth += 1;
      if (depth > deepest) deepest = depth;
    } else if (text[i] === '}' && depth > 0) {
      depth -= 1;
    }
  }
  return deepest;
}

/** Raised when env-file text passes a {@link ComposeEnvLimits} bound. */
export class ComposeEnvLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComposeEnvLimitError';
  }
}

/** The byte-order mark Compose drops from the start of an env file's bytes. */
const UTF8_BOM = '\uFEFF';

const DOUBLE_QUOTE = '"';
const SINGLE_QUOTE = "'";
const COMMENT = '#';

/** The escape sequences Compose expands inside a double-quoted value. */
const ESCAPE_SEQUENCE = /(\\(?:[abcfnrtv$"\\]|0\d{0,3}))/g;

/**
 * Go's `\s` in the `export` prefix pattern, which RE2 defines as the ASCII set
 * below. JavaScript's `\s` also matches Unicode separators, so using it here
 * would accept `export\u2000FOO=1`, which Compose rejects as a name character.
 */
const EXPORT_PREFIX = /^export[\t\n\f\r ]+/;

/** Go's octal escape: a backslash and exactly three octal digits. */
const OCTAL_ESCAPE = /^\\[0-7]{3}$/;

const GO_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '"': '"',
  '\\': '\\',
};

/** Go's isSpace: whitespace except the line break, which ends an unquoted value. */
function isEnvSpace(char: string): boolean {
  return char === ' '
    || char === '\t'
    || char === '\v'
    || char === '\f'
    || char === '\r'
    || char === '\x85'
    || char === '\xa0';
}

/**
 * Go's unicode.IsSpace, which Compose uses at the statement level and to trim a
 * name and an unquoted value. It is Unicode's White_Space property, including
 * the line break this file's other predicate deliberately excludes.
 *
 * It is not JavaScript's `\s`: that set adds U+FEFF, which Compose keeps as an
 * ordinary character everywhere except the file's first bytes. Trimming it
 * changes a layer name (`compose.yaml\uFEFF` becomes `compose.yaml`) and so
 * recovers a project the deploy never ran. The property also covers the
 * separators (`\u1680`, `\u2000`-`\u200a`) Compose accepts before an assignment,
 * which a line-break-only skip would reject.
 */
const GO_UNICODE_SPACE = /^\p{White_Space}$/u;

function isUnicodeSpace(char: string): boolean {
  return GO_UNICODE_SPACE.test(char);
}

/** Trim the whitespace Go trims from a name or an unquoted value. */
function trimRightUnicodeSpace(text: string): string {
  let end = text.length;
  // Every White_Space code point is in the basic plane, so a code unit is a rune.
  while (end > 0 && isUnicodeSpace(text[end - 1])) end--;
  return text.slice(0, end);
}

/** Trim the whitespace Go trims from the start of a line. */
function trimLeftUnicodeSpace(text: string): string {
  let start = 0;
  while (start < text.length && isUnicodeSpace(text[start])) start++;
  return text.slice(start);
}

function isNameStart(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_';
}

function isNameRest(char: string): boolean {
  return isNameStart(char) || (char >= '0' && char <= '9');
}

/**
 * Go's unicode.IsLetter / unicode.IsNumber, which is the check Compose makes on
 * an assignment name: any Unicode letter or number is a name character, not
 * only the ASCII range. This is the assignment grammar alone. The template
 * grammar above stays ASCII, because a reference Compose resolves is read with
 * its own rules.
 *
 * The character tables are the ones this Node build ships, so a letter added to
 * Unicode after the Compose binary was built is accepted here and refused
 * there. That direction is the safe one: over-accepting a name Compose refuses
 * cannot block a stack Compose runs, and the deploy still fails on Compose's
 * own error.
 */
const NAME_LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;

/** The name at `from`, or '' when the text does not start with one. */
function readName(text: string, from: number): string {
  if (from >= text.length || !isNameStart(text[from])) return '';
  let end = from + 1;
  while (end < text.length && isNameRest(text[end])) end++;
  return text.slice(from, end);
}

/**
 * Compose's template pattern. A literal `{` is text inside a default; only
 * `${` starts another template. The `}` that ends a match is the pattern's
 * own closer, which is why `${UNSET:-foo{bar}` is a complete template.
 *
 * The default is `[^\n]*`, not `.*`. Go's dot excludes only LF, while
 * JavaScript's also excludes CR and the U+2028/U+2029 separators. A `\r`
 * escape, a literal CR, or a U+2028/U+2029 separator inside a default is
 * valid Compose; with `.*` the template would not match and the file would be
 * refused as malformed.
 */
const COMPOSE_TEMPLATE =
  /\$(?:(\$)|([_a-zA-Z][_a-zA-Z0-9]*)|\{(?:([_a-zA-Z][_a-zA-Z0-9]*(?::?[-+?]([^\n]*))?)\}|()))/g;

/**
 * Where Compose cuts a matched template so the remainder is expanded on its
 * own. A `{` counts as a nesting level and the following byte is skipped, the
 * same walk as compose-go's `getFirstBraceClosingIndex`. -1 leaves the regex
 * match whole, which is still a valid template when the pattern found a closer.
 */
function firstBraceClose(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
    if (text[i] === '{') {
      depth++;
      i++;
    }
  }
  return -1;
}

/**
 * Expand the shell escape sequences Compose recognizes in a double-quoted
 * value. `\$` becomes `$$`, which the interpolation pass then reads as a
 * literal dollar. Anything else the sequence regex matched is unquoted with
 * Go's `strconv.UnquoteChar`, as Compose does, and a sequence Go refuses is
 * kept as written.
 *
 * Go accepts `\ooo` only as exactly three octal digits holding a byte, and
 * Compose rewrites a `\0` prefix to `\` before that call. A spelling that fails
 * the unquote comes back in the rewritten form, so `"\012"` is the two-character
 * `\12` rather than a newline and `"\0"` is a single backslash. Turning either
 * into another character would select a different layer set than the deploy ran.
 */
export function expandComposeEnvEscapes(raw: string): string {
  return raw.replace(ESCAPE_SEQUENCE, (match) => {
    if (match === '\\$') return '$$';
    const body = match.startsWith('\\0') ? `\\${match.slice(2)}` : match;
    if (body.length === 2 && body[1] in GO_ESCAPES) return GO_ESCAPES[body[1]];
    if (OCTAL_ESCAPE.test(body)) {
      const value = parseInt(body.slice(1), 8);
      if (value <= 255) return String.fromCharCode(value);
    }
    return body;
  });
}

/**
 * Substitute `${VAR}` and `$VAR` the way Compose does. A name that is unset
 * expands to the empty string (Compose warns and continues); a malformed
 * template or a required variable with no value is an error, because Compose
 * fails the run there and no layer set can be claimed.
 */
function expandMatchedTemplate(matched: string, lookup: ComposeEnvLookup): string {
  const close = firstBraceClose(matched);
  const cut = close > -1 && close < matched.length - 1;
  const body = cut ? matched.slice(0, close + 1) : matched;
  const rest = cut ? matched.slice(close + 1) : '';
  const pattern = new RegExp(COMPOSE_TEMPLATE.source);
  const found = pattern.exec(body);
  if (!found || found[0] !== body) {
    throw new ComposeEnvFileError(`Invalid template: "${matched}"`);
  }
  let value: string;
  if (found[1] !== undefined) value = '$';
  else if (found[2] !== undefined) value = lookup(found[2]) ?? '';
  else if (found[3] !== undefined) value = substituteBraced(found[3], lookup);
  else throw new ComposeEnvFileError(`Invalid template: "${matched}"`);
  return rest === '' ? value : value + expandComposeEnvTemplate(rest, lookup);
}

export function expandComposeEnvTemplate(text: string, lookup: ComposeEnvLookup): string {
  // A fresh lastIndex per call: a default expands recursively while the outer
  // replace is still walking the same pattern.
  const pattern = new RegExp(COMPOSE_TEMPLATE.source, 'g');
  return text.replace(pattern, (matched) => expandMatchedTemplate(matched, lookup));
}

/** One `${...}` body: a name, optionally followed by a substitution operator. */
function substituteBraced(inner: string, lookup: ComposeEnvLookup): string {
  const invalid = (): never => {
    throw new ComposeEnvFileError(`Invalid template: "\${${inner}}"`);
  };
  const name = readName(inner, 0);
  if (name === '') invalid();
  const rest = inner.slice(name.length);
  if (rest === '') return lookup(name) ?? '';
  const twoChar = rest.slice(0, 2);
  const oneChar = rest[0];
  if (twoChar === ':-' || twoChar === ':?' || twoChar === ':+') {
    return applyOperator(name, twoChar, rest.slice(2), lookup);
  }
  if (oneChar === '-' || oneChar === '?' || oneChar === '+') {
    return applyOperator(name, oneChar, rest.slice(1), lookup);
  }
  return invalid();
}

function applyOperator(name: string, operator: string, argument: string, lookup: ComposeEnvLookup): string {
  const value = lookup(name);
  const set = value !== undefined;
  const nonEmpty = set && value !== '';
  switch (operator) {
    case ':-':
      return nonEmpty ? (value as string) : expandComposeEnvTemplate(argument, lookup);
    case '-':
      return set ? (value as string) : expandComposeEnvTemplate(argument, lookup);
    case ':+':
      return nonEmpty ? expandComposeEnvTemplate(argument, lookup) : '';
    case '+':
      return set ? expandComposeEnvTemplate(argument, lookup) : '';
    case ':?':
      if (!nonEmpty) {
        const reason = argument === '' ? '' : `: ${expandComposeEnvTemplate(argument, lookup)}`;
        throw new ComposeEnvFileError(`required variable ${name} is missing a value${reason}`);
      }
      return value as string;
    default:
      if (!set) {
        const reason = argument === '' ? '' : `: ${expandComposeEnvTemplate(argument, lookup)}`;
        throw new ComposeEnvFileError(`required variable ${name} is missing a value${reason}`);
      }
      return value as string;
  }
}

/** Skip whitespace, line breaks, and whole comment lines. */
function skipToStatement(text: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < text.length && isUnicodeSpace(text[i])) i++;
    if (i >= text.length) return i;
    if (text[i] !== COMMENT) return i;
    const lineEnd = text.indexOf('\n', i);
    if (lineEnd === -1) return text.length;
    i = lineEnd + 1;
  }
}

/**
 * Read one file's assignments into `assign`, resolving references through
 * `lookup` (the process environment, then everything already read).
 */
function parseEnvFileText(
  content: string,
  lookup: ComposeEnvLookup,
  assign: (name: string, value: string) => void,
  limits?: Pick<ComposeEnvLimits, 'maxRawValue' | 'maxTemplateDepth'>,
): void {
  const maxRawValue = limits?.maxRawValue ?? Infinity;
  const maxDepth = limits?.maxTemplateDepth ?? Infinity;
  const checkRaw = (raw: string, decoded = raw): void => {
    // The depth is read from the text that is interpolated: an escape such as
    // `\044` or `\173` decodes to `$` or `{`, so counting the raw text alone
    // would miss a template the escapes spell.
    if (raw.length > maxRawValue || (maxDepth !== Infinity && templateNestingDepth(decoded) > maxDepth)) {
      throw new ComposeEnvLimitError('a value is longer or nested deeper than the limit');
    }
  };
  let cursor = 0;
  for (;;) {
    cursor = skipToStatement(content, cursor);
    if (cursor >= content.length) return;

    const statementStart = cursor;
    // `statement` is a suffix of `content`, so the offset it loses to the
    // `export` prefix is exactly the difference in length.
    let statement = content.slice(statementStart);
    // Go matches the prefix with an ASCII-only regexp, then trims the rest of
    // the isSpace run with TrimLeftFunc. A separator that is not ASCII
    // whitespace (`\v`, NBSP, NEL) survives the regexp and is trimmed after it;
    // leaving it in the name would hide the assignment from this reader.
    const exportMatch = EXPORT_PREFIX.exec(statement);
    if (exportMatch) {
      let remainder = exportMatch[0].length;
      while (remainder < statement.length && isEnvSpace(statement[remainder])) remainder++;
      statement = statement.slice(remainder);
    }
    cursor = content.length - statement.length;

    let keyEnd = -1;
    let inherited = false;
    // Read by code point, as Compose reads by rune: a name may hold a character
    // outside the basic plane, and half of one is not a name character.
    let offset = 0;
    for (const char of statement) {
      const at = offset;
      offset += char.length;
      if (isEnvSpace(char)) continue;
      if (char === '=' || char === ':' || char === '\n') {
        keyEnd = at;
        inherited = char === '\n';
        break;
      }
      if (char === '_' || char === '.' || char === '-' || char === '[' || char === ']') continue;
      if (NAME_LETTER_OR_NUMBER.test(char)) continue;
      throw new ComposeEnvFileError(`unexpected character ${JSON.stringify(char)} in a variable name`);
    }
    if (keyEnd === -1) {
      // Compose treats a file that ends right after a name as an inherited
      // assignment (a bare `NAME`, or `export NAME`, with no line break).
      const key = trimRightUnicodeSpace(statement);
      if (key === '' || key.includes(' ')) throw new ComposeEnvFileError('a variable name cannot contain a space');
      const inheritedValue = lookup(key);
      if (inheritedValue !== undefined) assign(key, inheritedValue);
      return;
    }

    const key = trimRightUnicodeSpace(statement.slice(0, keyEnd));
    if (key.includes(' ')) throw new ComposeEnvFileError('a variable name cannot contain a space');
    cursor += keyEnd + 1;

    if (inherited) {
      // `export NAME` on its own inherits the name's current value, or sets
      // nothing when it has none.
      const inheritedValue = lookup(key);
      if (inheritedValue !== undefined) assign(key, inheritedValue);
      continue;
    }

    cursor = skipEnvSpaces(content, cursor);
    const quote = content[cursor];
    if (quote === DOUBLE_QUOTE || quote === SINGLE_QUOTE) {
      const { raw, next } = readQuotedValue(content, cursor, quote);
      const decoded = quote === DOUBLE_QUOTE ? expandComposeEnvEscapes(raw) : raw;
      checkRaw(raw, decoded);
      const value = quote === DOUBLE_QUOTE ? expandComposeEnvTemplate(decoded, lookup) : raw;
      assign(key, value);
      cursor = next;
      continue;
    }

    const lineEnd = content.indexOf('\n', cursor);
    const end = lineEnd === -1 ? content.length : lineEnd;
    const commentAt = content.slice(cursor, end).indexOf(' #');
    // Go trims Unicode White_Space, which keeps U+FEFF: only a file's leading
    // BOM is dropped, so a provenance marker or stray editor artifact at the end
    // of a value is a filename character Compose selects with.
    const rawValue = trimRightUnicodeSpace(
      commentAt === -1 ? content.slice(cursor, end) : content.slice(cursor, cursor + commentAt),
    );
    checkRaw(rawValue);
    assign(key, expandComposeEnvTemplate(rawValue, lookup));
    cursor = lineEnd === -1 ? content.length : lineEnd + 1;
  }
}

function skipEnvSpaces(text: string, from: number): number {
  let i = from;
  while (i < text.length && isEnvSpace(text[i])) i++;
  return i;
}

/** The raw text between the quotes, plus the index just past the closing one. */
function readQuotedValue(text: string, openIndex: number, quote: string): { raw: string; next: number } {
  let raw = '';
  let escaped = false;
  for (let i = openIndex + 1; i < text.length; i++) {
    const char = text[i];
    if (char !== quote) {
      if (!escaped && char === '\\') {
        escaped = true;
        continue;
      }
      if (escaped) {
        escaped = false;
        raw += '\\';
      }
      raw += char;
      continue;
    }
    if (escaped) {
      escaped = false;
      raw += char;
      continue;
    }
    return { raw, next: i + 1 };
  }
  throw new ComposeEnvFileError('unterminated quoted value');
}

/**
 * The interpolation environment Compose builds from a stack's env files: the
 * process environment first, then everything read so far, in file order. A name
 * that is set to an empty string is present, which is what separates `${VAR}`
 * and `${VAR:-fallback}`.
 */
export class ComposeEnvFiles {
  private readonly values = new Map<string, string>();

  constructor(
    private readonly processEnv: ComposeEnvLookup,
    private readonly limits?: ComposeEnvLimits,
  ) {}

  lookup(name: string): string | undefined {
    const fromProcess = this.processEnv(name);
    return fromProcess !== undefined ? fromProcess : this.values.get(name);
  }

  /** The value assigned by the files read so far, ignoring the base lookup.
   *  Use this for a container env_file value, where the project environment is
   *  interpolation input and an env_file assignment overrides it. */
  assigned(name: string): string | undefined {
    return this.values.get(name);
  }

  /** The names the files read so far assigned, in file order. A name that only
   *  inherits (`NAME` on its own line) is included when the base lookup or an
   *  earlier file answers it, and left out otherwise, as Compose leaves it out
   *  of the container's environment. */
  assignedNames(): string[] {
    return [...this.values.keys()];
  }

  /**
   * Add values the files read after this call can interpolate, as the
   * environment a service declares for itself. A name the base lookup answers
   * stays answered by it, the same as for a file's assignment.
   */
  seed(entries: Iterable<[string, string]>): void {
    for (const [name, value] of entries) {
      if (this.limits) {
        this.limits.shared.remaining -= value.length;
        if (this.limits.shared.remaining < 0) throw new ComposeEnvLimitError('the env files copy more text than the limit');
      }
      this.values.set(name, value);
    }
  }

  /** Read one file's text, adding its assignments. Throws on unreadable syntax.
   *  `raw` is Compose's `format: raw`: each line is `NAME=value` with the value
   *  kept literally, quotes, `$` and `#` included. */
  read(content: string, options: { raw?: boolean } = {}): void {
    this.readInto(
      content,
      options,
      (name) => this.lookup(name),
      (name, value) => { this.values.set(name, value); },
    );
  }

  /**
   * Read one file's text at lower precedence: a name the process environment or
   * an earlier file already answers keeps that value, and only the names left
   * unanswered are added. Compose reads a project directory's `.env` this way
   * after `COMPOSE_FILE` moves the project away from the stack root.
   *
   * The file's own references still resolve against everything already read
   * (and earlier lines of this file), so its values are interpolated the same
   * way a normal read would interpolate them.
   */
  readLowerPrecedence(content: string, options: { raw?: boolean } = {}): void {
    const collected = new Map<string, string>();
    this.readInto(
      content,
      options,
      (name) => this.lookup(name) ?? collected.get(name),
      (name, value) => { collected.set(name, value); },
    );
    for (const [name, value] of collected) {
      if (this.lookup(name) === undefined) this.values.set(name, value);
    }
  }

  private readInto(
    content: string,
    options: { raw?: boolean },
    lookup: ComposeEnvLookup,
    assign: (name: string, value: string) => void,
  ): void {
    if (options.raw) {
      this.readRaw(content, lookup, assign);
      return;
    }
    // Compose reads a file's bytes and drops a leading BOM before parsing it
    // (`bytes.TrimPrefix(data, utf8BOM)`), which is what an editor-saved file
    // starts with. Only the first character is considered, so a BOM elsewhere
    // stays the character Compose rejects in a name.
    const text = content.startsWith(UTF8_BOM) ? content.slice(1) : content;
    const limits = this.limits;
    if (limits === undefined) {
      parseEnvFileText(text, lookup, assign);
      return;
    }
    // A statement's reads are what its interpolation copies out of variables;
    // the shared total also counts what it stores.
    let statementReads = 0;
    const spend = (amount: number): void => {
      limits.shared.remaining -= amount;
      if (limits.shared.remaining < 0) throw new ComposeEnvLimitError('the env files copy more text than the limit');
    };
    parseEnvFileText(
      text,
      (name) => {
        const value = lookup(name);
        if (value !== undefined) {
          statementReads += value.length;
          if (statementReads > limits.maxStatementReads) throw new ComposeEnvLimitError('a value expands past the limit');
          spend(value.length);
        }
        return value;
      },
      (name, value) => {
        statementReads = 0;
        spend(value.length);
        assign(name, value);
      },
      limits,
    );
  }

  private readRaw(content: string, lookup: ComposeEnvLookup, assign: (name: string, value: string) => void): void {
    // Compose's raw reader skips blank lines and lines whose first non-space
    // character is `#`, rejects a name that holds a space or a tab, and lets a
    // line with no `=` inherit the name's value. "Space" at the start of a line
    // is Go's unicode.IsSpace, so a leading U+0085 (NEL), which JavaScript's
    // `trimStart` leaves in place, is trimmed. It drops a BOM at the start of
    // the file, as it does for a dotenv file; a BOM later in the file is kept as
    // an ordinary character, and one in a name (` \ufeffSP=1` names `\ufeffSP`).
    // Such a file is refused rather than read, so a name carrying a BOM is never
    // guessed at.
    const text = content.startsWith(UTF8_BOM) ? content.slice(1) : content;
    if (text.includes(UTF8_BOM)) throw new ComposeEnvFileError('a raw env file has a byte order mark past its start');
    for (const line of text.split('\n')) {
      const entry = trimLeftUnicodeSpace(line.endsWith('\r') ? line.slice(0, -1) : line);
      if (entry === '' || entry.startsWith(COMMENT)) continue;
      const eq = entry.indexOf('=');
      const name = eq === -1 ? entry : entry.slice(0, eq);
      if (name === '' || /[ \t]/.test(name)) throw new ComposeEnvFileError('a raw variable name is empty or contains a space or tab');
      if (eq !== -1) {
        assign(name, entry.slice(eq + 1));
        continue;
      }
      const inherited = lookup(name);
      if (inherited !== undefined) assign(name, inherited);
    }
  }
}
