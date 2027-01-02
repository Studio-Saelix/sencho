import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { UNDO_PENDING_NOTE, keptFilesNote } from '../helpers/keptFilesNote';
import { sanitizeNotificationMessage } from '../utils/notificationMessage';

let tmpDir: string;
let db: import('../services/DatabaseService').DatabaseService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { DatabaseService } = await import('../services/DatabaseService');
  db = DatabaseService.getInstance();
});

afterAll(() => {
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  db.deleteAllNotifications(0);
});

describe('sanitizeNotificationMessage', () => {
  it('passes plain messages through unchanged', () => {
    expect(sanitizeNotificationMessage('Stack deployed in 4.2s')).toBe('Stack deployed in 4.2s');
  });

  it('redacts KEY=VALUE pairs whose key matches a sensitive suffix', () => {
    const raw = 'compose parse failed: DB_PASSWORD=hunter2 missing closing quote';
    expect(sanitizeNotificationMessage(raw)).toBe('compose parse failed: DB_PASSWORD=<redacted> missing closing quote');
  });

  it('redacts API_KEY, SECRET, TOKEN, CREDENTIAL variants', () => {
    expect(sanitizeNotificationMessage('STRIPE_API_KEY=sk_live_abc')).toContain('STRIPE_API_KEY=<redacted>');
    expect(sanitizeNotificationMessage('JWT_SECRET=eyJabc')).toContain('JWT_SECRET=<redacted>');
    expect(sanitizeNotificationMessage('GITHUB_TOKEN=ghp_abc')).toContain('GITHUB_TOKEN=<redacted>');
    expect(sanitizeNotificationMessage('AWS_CREDENTIALS=foo')).toContain('AWS_CREDENTIALS=<redacted>');
  });

  it('redacts every sensitive KEY=VALUE pair in a single message', () => {
    const raw = 'compose env: DB_PASSWORD=hunter2 API_KEY=abc OTHER=keep';
    const out = sanitizeNotificationMessage(raw);
    expect(out).toContain('DB_PASSWORD=<redacted>');
    expect(out).toContain('API_KEY=<redacted>');
    expect(out).toContain('OTHER=keep');
  });

  it('leaves bare PASS-suffix keys like BYPASS and COMPASS unredacted', () => {
    expect(sanitizeNotificationMessage('BYPASS=true')).toBe('BYPASS=true');
    expect(sanitizeNotificationMessage('COMPASS_URL=https://example.com')).toBe('COMPASS_URL=https://example.com');
  });

  it('leaves non-sensitive uppercase KEY=VALUE untouched', () => {
    expect(sanitizeNotificationMessage('NODE_ENV=production')).toBe('NODE_ENV=production');
    expect(sanitizeNotificationMessage('PORT=1852')).toBe('PORT=1852');
  });

  it('redacts lowercase sensitive keys (compose env vars are commonly lowercase)', () => {
    expect(sanitizeNotificationMessage('db_password=foo')).toBe('db_password=<redacted>');
    expect(sanitizeNotificationMessage('jwt_secret=abc')).toBe('jwt_secret=<redacted>');
    expect(sanitizeNotificationMessage('github_token=ghp_xyz')).toBe('github_token=<redacted>');
  });

  it('still leaves bare PASS-suffix lowercase keys unredacted', () => {
    expect(sanitizeNotificationMessage('bypass=true')).toBe('bypass=true');
    expect(sanitizeNotificationMessage('compass_url=https://example.com')).toBe('compass_url=https://example.com');
  });

  it('redacts HTTP basic auth in URLs', () => {
    const raw = 'pull failed for https://user:pa55@registry.example.com/img';
    expect(sanitizeNotificationMessage(raw)).toBe('pull failed for https://user:<redacted>@registry.example.com/img');
  });

  it('redacts bearer tokens', () => {
    const raw = 'auth header was Bearer abc123xyzdef456';
    expect(sanitizeNotificationMessage(raw)).toBe('auth header was Bearer <redacted>');
  });

  it('truncates messages longer than 1000 characters', () => {
    const raw = 'x'.repeat(2000);
    const out = sanitizeNotificationMessage(raw);
    expect(out.length).toBeLessThanOrEqual(1000);
    expect(out.endsWith('… [truncated]')).toBe(true);
  });

  describe('a long message that names the files a rollback kept', () => {
    const undone = (n: number, name = 'state.db') => Array.from({ length: n }, (_, i) => `rollback-kept/20260114T093012Z-undone/data/${i}/${name}`);
    const compose = ' Container app-web-1 Recreated \n'.repeat(40);

    it.each([1, 5, 7])('keeps the whole note after a Compose output of over 1000 characters, with %i files', (n) => {
      const note = keptFilesNote(undone(n), true);
      const out = sanitizeNotificationMessage(`${compose}The rollback did not bring the previous version back. ${note}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out.startsWith(compose.slice(0, 100))).toBe(true);
      expect(out.endsWith(`… [truncated] ${note}`)).toBe(true);
    });

    it('names fewer files when the note alone is too long, and keeps the count and the steps', () => {
      const files = [...undone(7, `${'deep/'.repeat(20)}state.db`), 'rollback-kept/20260114T093012Z/app.conf'];
      const out = sanitizeNotificationMessage(`${compose}${keptFilesNote(files, true)}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out).toContain(`"${files[0]}"`);
      expect(out).toMatch(/" and \d more\. Containers/);
      expect(out).toContain('"rollback-kept/20260114T093012Z/app.conf".');
      expect(out).toContain('do not delete them');
      expect(out.endsWith('copy the kept file over it, and start the stack.')).toBe(true);
    });

    it('keeps the note that Sencho added, and the limit, when the output before it holds the same sentences', () => {
      const quoted = `${keptFilesNote(['rollback-kept/20250101T000000Z/quoted'])} `;
      const note = keptFilesNote([...undone(1), 'rollback-kept/20260114T093012Z/app.conf'], true);

      for (const output of [quoted + compose, compose + quoted, quoted.repeat(20)]) {
        const out = sanitizeNotificationMessage(`${output}${note}`);
        expect(out.length).toBeLessThanOrEqual(1000);
        expect(out.endsWith(`… [truncated] ${note}`)).toBe(true);
      }
      expect(sanitizeNotificationMessage(quoted.repeat(20)).length).toBeLessThanOrEqual(1000);
    });

    it.each([
      ['a sentence about other files, directly before it', `${keptFilesNote([`rollback-kept/20250101T000000Z/${'q'.repeat(900)}`])} `],
      ['a value with an open quote', 'service "web" refused DB_PASSWORD="abc. '],
    ])('names the real file after %s', (_what, quoted) => {
      const [file] = undone(1);
      const note = keptFilesNote([file], true);
      const out = sanitizeNotificationMessage(`${compose}${quoted}${note}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out.endsWith(`… [truncated] ${note}`)).toBe(true);
      expect(sanitizeNotificationMessage(`Failed. ${quoted}${note}`)).toContain(`"${file}"`);
    });

    it('redacts a secret in the text around it and in a sentence that looks like it', () => {
      const out = sanitizeNotificationMessage(`API_KEY=one ${keptFilesNote(['rollback-kept/API_KEY=two'])} API_KEY=three`);

      expect(out).toBe(`API_KEY=<redacted> ${keptFilesNote(['rollback-kept/API_KEY=<redacted>'])} API_KEY=<redacted>`);
    });

    it('keeps the advice, the steps and the limit in the longest note', () => {
      const long = 'x'.repeat(900);
      const files = [`rollback-kept/20260114T093012Z/${long}`, ...undone(1, long), `rollback-kept/20260114T093012Z-undone-2/data/0/${long}`];
      const out = sanitizeNotificationMessage(`${compose}${keptFilesNote(files, true, true)}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      for (const part of ['1 file.', '2 files.', 'highest number', 'to a new kept name', 'do not delete them', 'and start the stack.']) {
        expect(out).toContain(part);
      }
      expect(out.endsWith(` ${UNDO_PENDING_NOTE}`)).toBe(true);
      expect(out.startsWith(compose.slice(0, 90))).toBe(true);
    });

    it.each(['web', 'n'.repeat(63)])('names the stack, the latest version and the steps with three versions of one file, for the stack %s', (stack) => {
      const file = (version: string) => `rollback-kept/20260114T093012Z-undone${version}/data/config/app/database/main.sqlite3`;
      const opening = `Sencho could not undo all of a rollback of ${stack} that had not finished. `;
      const message = `${opening}${keptFilesNote([file(''), file('-2'), file('-3')], true, true)}`;
      const out = sanitizeNotificationMessage(message);

      expect(message.length).toBeGreaterThan(1000);
      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out.startsWith(opening)).toBe(true);
      expect(out).toContain(`"${file('-3')}"`);
      expect(out.endsWith(`and start the stack. ${UNDO_PENDING_NOTE}`)).toBe(true);
    });

    it('keeps the stack, the advice and the warning in the longest note after a short text', () => {
      const long = 'x'.repeat(900);
      const files = [`rollback-kept/20260114T093012Z/${long}`, ...undone(1, long), `rollback-kept/20260114T093012Z-undone-2/data/0/${long}`];
      const opening = `Sencho could not undo all of a rollback of ${'n'.repeat(63)} that had not finished. `;
      const out = sanitizeNotificationMessage(`${opening}${keptFilesNote(files, true, true)}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out.startsWith(`${opening}Sencho kept content`)).toBe(true);
      for (const part of ['1 file.', '2 files.', 'highest number', 'to a new kept name', 'do not delete them']) expect(out).toContain(part);
      expect(out.endsWith(`and start the stack. ${UNDO_PENDING_NOTE}`)).toBe(true);
    });

    it('counts a file whose name alone is too long', () => {
      const out = sanitizeNotificationMessage(`${compose}${keptFilesNote(undone(1, 'x'.repeat(900)), true)}`);

      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out).toContain('relative to the stack folder: 1 file. Containers');
      expect(out.endsWith('and start the stack.')).toBe(true);
    });
  });

  describe('a stored alert about an undo that is not done, after an error of over 1000 characters', () => {
    const folder = `/srv/compose/web/${'a-long-folder-name/'.repeat(28)}`;
    const opening = 'Rollback restore of web did not complete: ';
    const failed = `${opening}EACCES: permission denied, rename '${folder}app.conf.tmp' -> '${folder}app.conf'. `;
    const names = Array.from({ length: 5 }, (_, i) => `rollback-kept/20260114T093012Z/${'config/'.repeat(12)}${i}.env`);

    it.each([
      ['the warning alone', UNDO_PENDING_NOTE, ''],
      ['a kept file and the warning', keptFilesNote(names.slice(0, 1), true, true), names[0]],
      ['more kept files than fit and the warning', keptFilesNote(names, true, true), names[0]],
      ['a kept file without it', keptFilesNote(names.slice(0, 1), true), names[0]],
    ])('has the stack and %s', async (_what, note, file) => {
      const { NotificationService } = await import('../services/NotificationService');
      const { NodeRegistry } = await import('../services/NodeRegistry');
      expect(failed.length).toBeGreaterThan(1000);
      await NotificationService.getInstance().dispatchAlert('error', 'deploy_failure', `${failed}${note}`, { stackName: 'long-alert' });

      const [{ message }] = db.getStackActivity(NodeRegistry.getInstance().getOwnRecordsNodeId(), 'long-alert', { limit: 5 });
      expect(message.length).toBeLessThanOrEqual(1000);
      expect(message.startsWith(`${opening}EACCES: permission denied, rename '`)).toBe(true);
      expect(message).toContain('… [truncated] ');
      expect(message.split(UNDO_PENDING_NOTE)).toHaveLength(note.endsWith(UNDO_PENDING_NOTE) ? 2 : 1);
      if (!file) return;
      expect(message).toContain(`"${file}"`);
      expect(message).toContain(keptFilesNote([file], true).split('". ')[1]);
    });
  });

  it('collapses COMPOSE_DIR path prefixes', () => {
    const out = sanitizeNotificationMessage(
      'file not found: /opt/docker/sencho/compose/myapp/.env',
      { composeDir: '/opt/docker/sencho/compose' },
    );
    expect(out).toBe('file not found: <compose-dir>/myapp/.env');
  });

});

describe('DatabaseService.getStackActivity', () => {
  it('returns only events for the requested (node, stack)', () => {
    const base = Date.now();
    db.addNotificationHistory(0, { level: 'info', message: 'a-evt', timestamp: base, stack_name: 'a' });
    db.addNotificationHistory(0, { level: 'info', message: 'b-evt', timestamp: base + 1, stack_name: 'b' });
    db.addNotificationHistory(0, { level: 'info', message: 'a-evt-2', timestamp: base + 2, stack_name: 'a' });

    const aOnly = db.getStackActivity(0, 'a', { limit: 50 });
    expect(aOnly.map((e: any) => e.message)).toEqual(['a-evt-2', 'a-evt']);
  });

  it('honors limit and orders newest first', () => {
    const base = Date.now();
    for (let i = 0; i < 5; i++) {
      db.addNotificationHistory(0, { level: 'info', message: `e-${i}`, timestamp: base + i, stack_name: 's' });
    }
    const out = db.getStackActivity(0, 's', { limit: 3 });
    expect(out.length).toBe(3);
    expect(out.map((e: any) => e.message)).toEqual(['e-4', 'e-3', 'e-2']);
  });

  it('legacy timestamp-only cursor excludes equal-or-newer rows', () => {
    const base = Date.now();
    for (let i = 0; i < 5; i++) {
      db.addNotificationHistory(0, { level: 'info', message: `e-${i}`, timestamp: base + i * 10, stack_name: 's' });
    }
    // Cursor at base+20 (= e-2). before=base+20 means timestamp < base+20, so only e-0/e-1 returned.
    const out = db.getStackActivity(0, 's', { limit: 50, before: base + 20 });
    expect(out.map((e: any) => e.message)).toEqual(['e-1', 'e-0']);
  });

  it('composite (timestamp, id) cursor drops only the cursor row and older when many share a ms', () => {
    const ts = Date.now();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      const row = db.addNotificationHistory(0, { level: 'info', message: `e-${i}`, timestamp: ts, stack_name: 's' });
      if (typeof row.id !== 'number') throw new Error('notification row missing id');
      ids.push(row.id);
    }
    // ids[0..4] all share ts. Cursor at the third row's id should return ids[0] and ids[1].
    const cursorId = ids[2];
    if (cursorId === undefined) throw new Error('cursor id missing');
    const out = db.getStackActivity(0, 's', { limit: 50, before: ts, beforeId: cursorId });
    const returnedIds = out.map((e: any) => e.id);
    expect(returnedIds).toEqual([ids[1], ids[0]]);
  });

  it('documents the legacy timestamp-only cursor drops same-ms rows (kept for backward compat)', () => {
    const ts = Date.now();
    for (let i = 0; i < 5; i++) {
      db.addNotificationHistory(0, { level: 'info', message: `e-${i}`, timestamp: ts, stack_name: 's' });
    }
    // The composite-cursor test above proves the fix; this test pins the legacy form's
    // behavior so a client that omits beforeId gets a predictable (if lossy) result.
    const out = db.getStackActivity(0, 's', { limit: 50, before: ts });
    expect(out).toEqual([]);
  });

  it('returns empty array when stack has no events', () => {
    db.addNotificationHistory(0, { level: 'info', message: 'other', timestamp: Date.now(), stack_name: 'other' });
    const out = db.getStackActivity(0, 'missing', { limit: 50 });
    expect(out).toEqual([]);
  });
});

describe('DatabaseService.clearSelfContainerNotificationRouting', () => {
  it('clears routing fields only from self Docker-event monitor notifications', () => {
    const ts = Date.now();
    const byProjectWithoutContainer = db.addNotificationHistory(0, {
      level: 'error',
      category: 'monitor_alert',
      actor_username: 'system:docker-events',
      message: 'sencho project crash without container',
      timestamp: ts,
      stack_name: 'sencho',
    });
    const byContainer = db.addNotificationHistory(0, {
      level: 'error',
      category: 'monitor_alert',
      actor_username: 'system:docker-events',
      message: 'sencho container crash',
      timestamp: ts + 1,
      stack_name: 'other',
      container_name: 'sencho',
    });
    const sameProjectOtherContainer = db.addNotificationHistory(0, {
      level: 'error',
      category: 'monitor_alert',
      actor_username: 'system:docker-events',
      message: 'sencho sidecar crash',
      timestamp: ts + 2,
      stack_name: 'sencho',
      container_name: 'sidecar',
    });
    const otherActor = db.addNotificationHistory(0, {
      level: 'error',
      category: 'monitor_alert',
      actor_username: 'system:monitor',
      message: 'user alert',
      timestamp: ts + 3,
      stack_name: 'sencho',
      container_name: 'sencho',
    });
    const otherStack = db.addNotificationHistory(0, {
      level: 'error',
      category: 'monitor_alert',
      actor_username: 'system:docker-events',
      message: 'web crash',
      timestamp: ts + 4,
      stack_name: 'web',
      container_name: 'web-1',
    });

    const changed = db.clearSelfContainerNotificationRouting(0, {
      containerName: 'sencho',
      composeProjectName: 'sencho',
    });

    expect(changed).toBe(2);
    const rows = new Map(db.getNotificationHistory(0, 50).map(row => [row.message, row] as const));
    expect(rows.get(byProjectWithoutContainer.message)?.stack_name).toBeUndefined();
    expect(rows.get(byProjectWithoutContainer.message)?.container_name).toBeUndefined();
    expect(rows.get(byContainer.message)?.stack_name).toBeUndefined();
    expect(rows.get(byContainer.message)?.container_name).toBeUndefined();
    expect(rows.get(sameProjectOtherContainer.message)?.stack_name).toBe('sencho');
    expect(rows.get(sameProjectOtherContainer.message)?.container_name).toBe('sidecar');
    expect(rows.get(otherActor.message)?.stack_name).toBe('sencho');
    expect(rows.get(otherActor.message)?.container_name).toBe('sencho');
    expect(rows.get(otherStack.message)?.stack_name).toBe('web');
    expect(rows.get(otherStack.message)?.container_name).toBe('web-1');
  });
});

describe('DatabaseService.addNotificationHistory (no per-insert prune)', () => {
  it('keeps a quiet stack visible even after a chatty stack writes past the old 100-row per-node cap', () => {
    const ts = Date.now();
    db.addNotificationHistory(0, { level: 'info', message: 'first', timestamp: ts, stack_name: 'a' });
    // The old per-insert prune kept only the newest 100 rows per node, regardless of stack.
    // Writing 150 rows for stack b would have evicted 'first' from stack a under the old rule.
    for (let i = 0; i < 150; i++) {
      db.addNotificationHistory(0, { level: 'info', message: `chatty-${i}`, timestamp: ts + i + 1, stack_name: 'b' });
    }
    const aActivity = db.getStackActivity(0, 'a', { limit: 50 });
    expect(aActivity.map((e: any) => e.message)).toEqual(['first']);
  });
});

describe('DatabaseService.getStackActivity git categories', () => {
  it('returns git change-plan history categories', () => {
    const ts = Date.now();
    for (const category of ['git_pull_ready', 'git_plan_blocked', 'git_apply', 'git_create'] as const) {
      db.addNotificationHistory(0, {
        level: 'info',
        category,
        message: category,
        timestamp: ts,
        stack_name: 'git-act',
        actor_username: 'alice',
      });
    }
    const out = db.getStackActivity(0, 'git-act', { limit: 50 });
    expect(out.map((e: { category?: string }) => e.category).sort()).toEqual(
      ['git_apply', 'git_create', 'git_plan_blocked', 'git_pull_ready'].sort(),
    );
  });
});
