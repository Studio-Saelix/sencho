import type { Response } from 'express';

const FREE_UP_SPACE = 'Free up space on the disk that holds Sencho\'s data, then try again.';
const SIGN_IN_DISK_FULL = `Sencho's disk is full, so it cannot sign you in or save account changes. ${FREE_UP_SPACE}`;
const SIGN_OUT_DISK_FULL = `Sencho's disk is full, so it cannot sign you out. ${FREE_UP_SPACE}`;

/** True only when a write failed for lack of space, in SQLite or in the file system. */
export function isDiskFullError(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === 'SQLITE_FULL' || error.code === 'ENOSPC';
}

/** The message to show for a sign-in that failed: the full disk when that is the cause, otherwise `fallback`. */
export function signInErrorMessage(error: unknown, fallback: string): string {
  return isDiskFullError(error) ? SIGN_IN_DISK_FULL : fallback;
}

/**
 * Answer a request that needed a session or account write: 507 naming the full
 * disk when that is why the write failed, otherwise 500 with `fallback`.
 */
export function sendSignInError(res: Response, error: unknown, fallback: string): void {
  res.status(isDiskFullError(error) ? 507 : 500).json({ error: signInErrorMessage(error, fallback) });
}

/** The same for a sign out that could not be recorded: the session is still live. */
export function sendSignOutError(res: Response, error: unknown, fallback: string): void {
  const full = isDiskFullError(error);
  res.status(full ? 507 : 500).json({ error: full ? SIGN_OUT_DISK_FULL : fallback });
}
