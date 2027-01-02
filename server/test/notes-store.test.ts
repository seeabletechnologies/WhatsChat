import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NotesStore } from '../src/core/notes-store.js';
import { silentLogger } from '../src/util/logger.js';
import { idSequence } from './helpers.js';

const CHAT = { characterAvatar: 'Seraphina.png', chatFile: '../../Seraphina - 2027' };
const OTHER = { ...CHAT, chatFile: 'another' };

let dir: string;
let store: NotesStore;

beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'whatschat-notes-'));
    store = new NotesStore(path.join(dir, 'notes'), silentLogger, idSequence('n'));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

async function onlyFile(): Promise<string> {
    const files = await readdir(path.join(dir, 'notes'));
    expect(files).toHaveLength(1);
    return path.join(dir, 'notes', files[0] ?? '');
}

describe('NotesStore', () => {
    it('keeps each chat\u2019s notes in time order, privately, across restarts', async () => {
        await store.change(CHAT, { read: { from: null, to: 50 }, add: [{ at: 30, text: 'Second.' }, { at: 10, until: 20, text: 'First.' }] });
        const file = await onlyFile();
        expect(path.basename(file)).toMatch(/^[0-9a-f]{32}\.json$/); // never the chat's own name
        expect((await stat(file)).mode & 0o777).toBe(0o600);

        const again = new NotesStore(path.join(dir, 'notes'), silentLogger, idSequence('m'));
        expect(await again.get(CHAT)).toEqual({
            readTo: 50,
            notes: [{ id: 'n-2', at: 10, until: 20, text: 'First.' }, { id: 'n-1', at: 30, text: 'Second.' }],
        });
        expect(await again.get(OTHER)).toEqual({ readTo: null, notes: [] });
    });

    it('applies changes one at a time, so none are lost', async () => {
        await store.change(CHAT, { add: [{ at: 1, text: 'a' }, { at: 2, text: 'b' }] });
        await Promise.all([
            store.change(CHAT, { remove: ['n-1', 'unknown'] }),
            store.change(CHAT, { edit: { id: 'n-2', text: 'B' } }),
            store.change(CHAT, { add: [{ at: 3, text: 'c' }] }),
        ]);
        expect((await store.get(CHAT)).notes.map((n) => n.text)).toEqual(['B', 'c']);
    });

    it('refuses a read that started from somewhere else', async () => {
        await store.change(CHAT, { read: { from: null, to: 50 } });
        expect(await store.change(CHAT, { read: { from: null, to: 60 }, add: [{ at: 1, text: 'a' }] })).toEqual({
            ok: false,
            reason: 'out-of-date',
        });
        expect(await store.get(CHAT)).toEqual({ readTo: 50, notes: [] });
    });

    it('forgets a chat on request', async () => {
        await store.clear(CHAT);
        await store.change(CHAT, { read: { from: null, to: 50 }, add: [{ at: 1, text: 'a' }] });
        await store.clear(CHAT);
        expect(await store.get(CHAT)).toEqual({ readTo: null, notes: [] });
    });

    it('moves an unreadable file aside instead of overwriting it', async () => {
        await store.change(CHAT, { add: [{ at: 1, text: 'a' }] });
        await writeFile(await onlyFile(), '{ broken');
        expect(await store.get(CHAT)).toEqual({ readTo: null, notes: [] });
        expect(await onlyFile()).toContain('.invalid-');
        expect(await readFile(await onlyFile(), 'utf8')).toBe('{ broken');
    });
});
