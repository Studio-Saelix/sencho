/**
 * Path lookup and reads for a cloned repository tree, and for a stack folder
 * that a pull filled.
 *
 * A declared path is normalized, then resolved one component at a time against
 * the tree. A relative link that stays inside the tree is followed; an absolute
 * link target, or one that steps above the root, stops the lookup. Nothing past
 * that link is looked up, which keeps the answer a function of the cloned
 * revision alone. `.git` is never part of the tree, however a path reaches it.
 *
 * Lookups are synchronous because the Compose parser reads included files
 * through a synchronous callback, and every reader of the clone must agree on
 * what a path names.
 */
import fs from 'fs';
import path from 'path';
import { isPathWithinBase } from '../utils/validation';

/** Same bound the kernel puts on links in one lookup. */
const MAX_LINKS = 40;
// A read-only open ignores the mode; it is given for static analyzers that
// expect one on every open.
const READ_MODE = 0o600;

/** An entry of the tree, with the link-free path that names it. */
export interface RepoEntry {
    kind: 'found';
    abs: string;
    /** `abs` relative to the root, with `/` between its parts; empty for the root. */
    path: string;
    stat: fs.Stats;
}

/**
 * Why a path names no usable entry of the tree. Only `missing` means there is
 * nothing at the path; it carries the link-free path that was looked for.
 * `link` is the path's own last component being a link when links were not to
 * be followed there, `outside` is a path or link that leads out of the tree,
 * `git-meta` is `.git` or anything below it, and `unreadable` is every lookup
 * that could not be finished: a link loop, a path that goes through a file, or
 * an error of the filesystem.
 */
export type RepoLookup = RepoEntry | { kind: 'missing'; path: string } | { kind: 'link' | 'outside' | 'git-meta' | 'unreadable' };

function linkSegments(target: string): string[] {
    return target.split(path.sep === '\\' ? /[\\/]/ : '/').filter((seg) => seg !== '' && seg !== '.');
}

function readFlags(): number {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    // The last two are absent on Windows, where they do not apply.
    return O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
}

/** Callers report a neutral reason; the cause is kept here. The OS message names absolute paths, the code does not. */
function logFailure(action: string, e: unknown): void {
    console.error(`[RepoTree] Could not ${action}:`, (e as NodeJS.ErrnoException).code ?? 'unknown error');
}

function isSameFile(a: fs.Stats, b: fs.Stats): boolean {
    // Windows reports a different device number for a path and an open handle.
    return a.ino === b.ino && a.size === b.size && (process.platform === 'win32' || a.dev === b.dev);
}

export class RepoTree {
    private readonly declaredRoot: string;
    private readonly root: string;

    constructor(dir: string) {
        this.declaredRoot = path.resolve(dir);
        this.root = fs.realpathSync(this.declaredRoot);
    }

    /** Whether a declared path stays in the tree before any link is considered. */
    contains(relPath: string): boolean {
        return isPathWithinBase(path.resolve(this.declaredRoot, relPath), this.declaredRoot);
    }

    /** Look up a repository path; `followLast` decides whether its last component may be a link. */
    lookup(relPath: string, opts: { followLast: boolean }): RepoLookup {
        if (!this.contains(relPath)) return { kind: 'outside' };
        const pending = path.relative(this.declaredRoot, path.resolve(this.declaredRoot, relPath)).split(path.sep).filter(Boolean);
        let current = this.root;
        let next = current;
        let links = 0;
        try {
            while (pending.length > 0) {
                const segment = pending.shift()!;
                if (segment === '..') {
                    if (current === this.root) return { kind: 'outside' };
                    current = path.dirname(current);
                    continue;
                }
                if (segment.toLowerCase() === '.git') return { kind: 'git-meta' };
                next = path.join(current, segment);
                if (!fs.lstatSync(next).isSymbolicLink()) {
                    current = next;
                    continue;
                }
                if (pending.length === 0 && !opts.followLast) return { kind: 'link' };
                links += 1;
                if (links > MAX_LINKS) return { kind: 'unreadable' };
                const target = fs.readlinkSync(next);
                if (path.isAbsolute(target)) return { kind: 'outside' };
                pending.unshift(...linkSegments(target));
            }
            return { kind: 'found', abs: current, path: this.relative(current), stat: fs.lstatSync(current) };
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing', path: this.relative(path.join(next, ...pending)) };
            logFailure('look up a path', e);
            return { kind: 'unreadable' };
        }
    }

    private relative(abs: string): string {
        return path.relative(this.root, abs).split(path.sep).join('/');
    }

    /** Whether a path leads to an entry of the tree, or to nothing. */
    keeps(relPath: string): boolean {
        const { kind } = this.lookup(relPath, { followLast: true });
        return kind === 'found' || kind === 'missing';
    }

    /**
     * List a folder of the tree, or null when the path is not one, or no longer
     * names the same folder after it is read.
     */
    async list(relPath: string): Promise<fs.Dirent[] | null> {
        const found = this.lookup(relPath, { followLast: false });
        if (found.kind !== 'found') return null;
        const abs = path.resolve(found.abs);
        if (abs !== this.root && !abs.startsWith(this.root + path.sep)) return null;
        try {
            const entries = await fs.promises.readdir(abs, { withFileTypes: true });
            const now = this.lookup(relPath, { followLast: false });
            return now.kind === 'found' && now.stat.ino === found.stat.ino ? entries : null;
        } catch (e) {
            logFailure('list a folder', e);
            return null;
        }
    }

    /**
     * Read a file `lookup` found. Throws when it cannot be opened or the path
     * no longer leads to the same file.
     */
    async read(entry: RepoEntry): Promise<Buffer> {
        const handle = await fs.promises.open(this.contained(entry), readFlags(), READ_MODE);
        try {
            this.assertUnchanged(entry, await handle.stat());
            return await handle.readFile();
        } finally {
            await handle.close();
        }
    }

    /** `read` for the synchronous parser callback. */
    readSync(entry: RepoEntry): Buffer {
        const fd = fs.openSync(this.contained(entry), readFlags(), READ_MODE);
        try {
            this.assertUnchanged(entry, fs.fstatSync(fd));
            return fs.readFileSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    }

    private contained(entry: RepoEntry): string {
        const abs = path.resolve(entry.abs);
        if (!abs.startsWith(this.root + path.sep)) throw new Error('Path is not a file of the repository');
        return abs;
    }

    /**
     * The opened file must be the one that was looked up, and its path must
     * still lead to it inside the tree: an open follows whatever the folders
     * on the way are at that moment.
     */
    private assertUnchanged(entry: RepoEntry, opened: fs.Stats): void {
        const now = this.lookup(path.relative(this.root, entry.abs), { followLast: false });
        if (!opened.isFile() || now.kind !== 'found' || !isSameFile(entry.stat, opened) || !isSameFile(now.stat, opened)) {
            throw new Error('The repository tree changed while it was being read');
        }
    }
}

/**
 * `RepoTree.keeps` for a folder that need not exist: a path in such a folder
 * leads nowhere. A pull writes no links, but the operator or a container can
 * put one in a stack folder.
 */
export function staysInFolder(dir: string, relPath: string): boolean {
    try {
        return new RepoTree(dir).keeps(relPath);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
        logFailure('open a folder', e);
        return false;
    }
}
