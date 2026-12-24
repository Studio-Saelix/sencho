import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoTree, staysInFolder, type RepoEntry } from '../helpers/repoTree';

describe.skipIf(process.platform === 'win32')('RepoTree', () => {
    let base: string;
    let clone: string;

    const write = (rel: string, content = 'x\n') => {
        const abs = path.join(base, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
    };
    const kindOf = (rel: string, followLast = false) => new RepoTree(clone).lookup(rel, { followLast }).kind;
    const found = (tree: RepoTree, rel: string): RepoEntry => {
        const entry = tree.lookup(rel, { followLast: false });
        if (entry.kind !== 'found') throw new Error(`unexpected ${entry.kind}`);
        return entry;
    };

    beforeEach(() => {
        base = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-tree-'));
        clone = path.join(base, 'repo');
        write('repo/real/app.env', 'inside\n');
        write('repo/.git/config');
        write('next/app.env', 'other\n');
        // Shares the clone's name as a prefix.
        write('repo-other/app.env', 'other\n');
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(base, { recursive: true, force: true });
    });

    it('follows folder links inside the tree and reports a linked last component', async () => {
        fs.symlinkSync('real', path.join(clone, 'alias'));
        fs.symlinkSync('../alias', path.join(clone, 'real', 'loopback'));
        fs.symlinkSync('real/app.env', path.join(clone, 'leaf.env'));
        const tree = new RepoTree(clone);
        expect((await tree.read(found(tree, 'alias/loopback/app.env'))).toString()).toBe('inside\n');
        expect(tree.readSync(found(tree, 'alias/app.env')).toString()).toBe('inside\n');
        expect(kindOf('leaf.env')).toBe('link');
        expect(kindOf('leaf.env', true)).toBe('found');
    });

    it('works when the tree itself is reached through a link', () => {
        fs.symlinkSync(clone, path.join(base, 'relocated'));
        expect(new RepoTree(path.join(base, 'relocated')).lookup('real/app.env', { followLast: false }).kind).toBe('found');
    });

    it.each([
        ['an absolute target', (b: string) => path.join(b, 'next')],
        ['a relative target', () => '../next'],
        ['a target that shares the tree name as a prefix', () => '../repo-other'],
        ['a target that does not exist', () => '../absent'],
        ['a relative target that steps above the root', () => '../repo/real'],
    ])('stops at a link with %s', (_name, target) => {
        fs.symlinkSync(target(base), path.join(clone, 'out'));
        expect(kindOf('out/app.env')).toBe('outside');
        expect(kindOf('out', true)).toBe('outside');
    });

    it('never treats .git as part of the tree', () => {
        fs.symlinkSync('.git', path.join(clone, 'meta'));
        expect(kindOf('.git/config')).toBe('git-meta');
        expect(kindOf('meta/config')).toBe('git-meta');
        fs.symlinkSync('.GIT', path.join(clone, 'meta-upper'));
        expect(kindOf('.Git/config')).toBe('git-meta');
        expect(kindOf('meta-upper/config')).toBe('git-meta');
    });

    it('tells a missing path from one it cannot resolve', () => {
        fs.symlinkSync('b', path.join(clone, 'a'));
        fs.symlinkSync('a', path.join(clone, 'b'));
        expect(kindOf('real/none.env')).toBe('missing');
        expect(kindOf('a/app.env')).toBe('unreadable');
        expect(kindOf('real/app.env/below')).toBe('unreadable');
        expect(kindOf('../next/app.env')).toBe('outside');
    });

    it('lists folders of the tree only', async () => {
        fs.symlinkSync('../next', path.join(clone, 'out'));
        const tree = new RepoTree(clone);
        expect((await tree.list('real'))?.map((e) => e.name)).toEqual(['app.env']);
        expect(await tree.list('out')).toBeNull();
    });

    it('drops a listing when the folder changes during the read', async () => {
        const tree = new RepoTree(clone);
        const realDir = path.join(clone, 'real');
        const readdir = fs.promises.readdir.bind(fs.promises) as (dir: string, opts: { withFileTypes: true }) => Promise<fs.Dirent[]>;
        vi.spyOn(fs.promises, 'readdir').mockImplementation((async (dir: string, opts: { withFileTypes: true }) => {
            fs.renameSync(realDir, path.join(clone, 'moved'));
            fs.symlinkSync('../next', realDir);
            return readdir(dir, opts);
        }) as unknown as typeof fs.promises.readdir);
        expect(await tree.list('real')).toBeNull();
    });

    it('drops a listing when the path names another folder after the read', async () => {
        const tree = new RepoTree(clone);
        const realDir = path.join(clone, 'real');
        const readdir = fs.promises.readdir.bind(fs.promises) as (dir: string, opts: { withFileTypes: true }) => Promise<fs.Dirent[]>;
        vi.spyOn(fs.promises, 'readdir').mockImplementation((async (dir: string, opts: { withFileTypes: true }) => {
            const entries = await readdir(dir, opts);
            fs.renameSync(realDir, path.join(clone, 'moved'));
            fs.mkdirSync(realDir);
            return entries;
        }) as unknown as typeof fs.promises.readdir);
        expect(await tree.list('real')).toBeNull();
    });

    it('drops a listing the filesystem cannot finish', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(fs.promises, 'readdir').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
        expect(await new RepoTree(clone).list('real')).toBeNull();
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('list a folder'), 'EACCES');
    });

    it('refuses a read when another file took the place of the one looked up', async () => {
        const tree = new RepoTree(clone);
        const entry = found(tree, 'real/app.env');
        // Same size, and written before the first is gone, so only the file itself differs.
        write('repo/real/new.env', 'second\n');
        fs.renameSync(path.join(clone, 'real/new.env'), path.join(clone, 'real/app.env'));
        await expect(tree.read(entry)).rejects.toThrow(/changed/);
        expect(() => tree.readSync(entry)).toThrow(/changed/);
    });

    it('refuses a read when a folder became a link after the lookup', async () => {
        const tree = new RepoTree(clone);
        const entry = found(tree, 'real/app.env');
        fs.renameSync(path.join(clone, 'real'), path.join(clone, 'moved'));
        fs.symlinkSync('../next', path.join(clone, 'real'));
        await expect(tree.read(entry)).rejects.toThrow(/changed/);
        expect(() => tree.readSync(entry)).toThrow(/changed/);
    });

    it('refuses a read when the folder changes while the file is opened', async () => {
        const tree = new RepoTree(clone);
        const entry = found(tree, 'real/app.env');
        const realDir = path.join(clone, 'real');
        const open = fs.promises.open.bind(fs.promises);
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
            fs.renameSync(realDir, path.join(clone, 'moved'));
            fs.symlinkSync('../next', realDir);
            const handle = await open(...args);
            fs.unlinkSync(realDir);
            fs.renameSync(path.join(clone, 'moved'), realDir);
            return handle;
        });
        await expect(tree.read(entry)).rejects.toThrow(/changed/);
    });

    it('tells whether a path stays in a folder, also when nothing is there', () => {
        fs.symlinkSync('real', path.join(clone, 'alias'));
        fs.symlinkSync('../next', path.join(clone, 'beside'));
        fs.symlinkSync('loop', path.join(clone, 'loop'));
        for (const rel of ['', 'real/app.env', 'alias/app.env', 'alias', 'nothing/here']) expect(staysInFolder(clone, rel), rel).toBe(true);
        for (const rel of ['beside', 'beside/app.env', 'beside/nothing', 'loop', '../next/app.env']) expect(staysInFolder(clone, rel), rel).toBe(false);
        expect(staysInFolder(path.join(base, 'nothing'), 'app.env')).toBe(true);
    });
});
