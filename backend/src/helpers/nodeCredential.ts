/**
 * The form of a node credential that goes on the wire. Whitespace around a header
 * value is lost on the way, so a node reads the credential without it, and
 * anything here that reasons about the credential has to reason about that same
 * form. Applied where credentials are stored and read back.
 */
export function canonicalNodeCredential(value: string): string {
  return value.trim();
}
