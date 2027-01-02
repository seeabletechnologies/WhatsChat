// @ts-check
import { describe, expect, it, vi } from 'vitest';
import { BatchProcessor } from '../batch-processor.js';
import { batch, fakeBridge, fakeMemory } from './fakes.js';

/** @param {Partial<{ claim: any, reply: any, fail: any, answer: any }>} [overrides] */
function fakeApi(overrides = {}) {
    return {
        claim: vi.fn((/** @type {string} */ id) => Promise.resolve({ ok: true, batch: batch({ id }) })),
        reply: vi.fn(() => Promise.resolve({ ok: true, bubbles: 1 })),
        fail: vi.fn(() => Promise.resolve({ ok: true })),
        answer: vi.fn((/** @type {string} */ _id, /** @type {string} */ text) => Promise.resolve({ ok: true, send: true, text })),
        ...overrides,
    };
}

/**
 * @param {ReturnType<typeof fakeApi>} api
 * @param {import('../st-bridge.js').Bridge} bridge
 * @param {boolean} [restore]
 */
function processor(api, bridge, restore = true) {
    return new BatchProcessor({
        api: /** @type {any} */ (api),
        bridge,
        memory: fakeMemory(),
        settings: () => ({ restorePreviousChat: restore }),
        setIntervalImpl: () => 0,
        clearIntervalImpl: () => undefined,
    });
}

describe('BatchProcessor', () => {
    it('claims, opens the chat, generates with the note, replies and restores', async () => {
        const api = fakeApi();
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();

        expect(api.claim).toHaveBeenCalledWith('batch-1');
        expect(log).toEqual([
            'waitUntilIdle',
            'openChat Seraphina.png Seraphina - WhatsApp',
            'addUserMessage hey\nyou there?',
            'setNote You are texting.',
            'generateReply',
            'clearNote',
            'restoreChat Other - chat',
        ]);
        expect(api.reply).toHaveBeenCalledWith('batch-1', {
            text: 'Seraphina: hello!',
            chatFile: 'Seraphina - WhatsApp',
            characterName: 'Seraphina',
            userName: 'Lewis',
        });
    });

    it('reports the chat it created for a contact without one', async () => {
        const api = fakeApi({
            claim: vi.fn(() => Promise.resolve({ ok: true, batch: batch({ chatFile: null }) })),
        });
        const { bridge } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch({ chatFile: null }));
        await p.whenIdle();
        expect(api.reply).toHaveBeenCalledWith('batch-1', expect.objectContaining({ chatFile: 'Seraphina - new' }));
    });

    it('skips the note when there is none', async () => {
        const api = fakeApi({ claim: vi.fn(() => Promise.resolve({ ok: true, batch: batch({ note: null }) })) });
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(log.some((l) => l.startsWith('setNote'))).toBe(false);
        expect(log).toContain('clearNote');
    });

    it('does nothing when another tab claimed the batch', async () => {
        const api = fakeApi({ claim: vi.fn(() => Promise.resolve({ ok: false, reason: 'claimed-by-other' })) });
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(log).toEqual([]);
        expect(api.reply).not.toHaveBeenCalled();
    });

    it('fails the batch, clears the note and restores the chat when generation fails', async () => {
        const api = fakeApi();
        const { bridge, log } = fakeBridge({
            generateReply: vi.fn(() => Promise.reject(new Error('No API connected'))),
        });
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(api.fail).toHaveBeenCalledWith('batch-1', 'No API connected', 'Seraphina - WhatsApp');
        expect(bridge.clearNote).toHaveBeenCalled();
        expect(log.at(-1)).toBe('restoreChat Other - chat');
        expect(bridge.notify).toHaveBeenCalledWith("Couldn't reply to Alice: No API connected", 'error');
    });

    it('warns when the server would not send the reply', async () => {
        const api = fakeApi({ reply: vi.fn(() => Promise.resolve({ ok: false, reason: 'empty-reply' })) });
        const { bridge } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(bridge.notify).toHaveBeenCalledWith(expect.stringContaining('empty'), 'warning');
        expect(api.fail).not.toHaveBeenCalled();
    });

    it('leaves the chat open when restoring is turned off', async () => {
        const api = fakeApi();
        const { bridge } = fakeBridge();
        const p = processor(api, bridge, false);
        p.offer(batch());
        await p.whenIdle();
        expect(bridge.restoreChat).not.toHaveBeenCalled();
    });

    it('handles batches one at a time, in order, ignoring repeats and dropped ones', async () => {
        const api = fakeApi();
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch({ id: 'a', text: 'first' }));
        p.offer(batch({ id: 'b', text: 'second' }));
        p.offer(batch({ id: 'c', text: 'third' }));
        p.offer(batch({ id: 'b', text: 'second, updated' }));
        p.dropped('c');
        await p.whenIdle();
        expect(api.claim.mock.calls.map((/** @type {unknown[]} */ c) => c[0])).toEqual(['a', 'b']);
        expect(log.filter((l) => l.startsWith('generateReply')).length).toBe(2);
    });

    it('reports a failure before any chat was opened without a chat', async () => {
        const api = fakeApi();
        const { bridge } = fakeBridge({ openChat: vi.fn(() => Promise.reject(new Error('Character gone'))) });
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(api.fail).toHaveBeenCalledWith('batch-1', 'Character gone', undefined);
    });

    it('can re-read the chat from disk before writing, and lets a hook skip a batch', async () => {
        const api = fakeApi();
        const { bridge, log } = fakeBridge();
        const afterBatch = vi.fn();
        let allow = false;
        const p = new BatchProcessor({
            api: /** @type {any} */ (api),
            bridge,
            memory: fakeMemory(),
            settings: () => ({ restorePreviousChat: false }),
            rereadChat: true,
            beforeClaim: () => allow,
            afterBatch,
            setIntervalImpl: () => 0,
            clearIntervalImpl: () => undefined,
        });
        p.offer(batch({ id: 'skipped' }));
        await p.whenIdle();
        expect(api.claim).not.toHaveBeenCalled();
        expect(afterBatch).not.toHaveBeenCalled();

        allow = true;
        p.offer(batch({ id: 'handled' }));
        await p.whenIdle();
        expect(log.slice(0, 3)).toEqual(['waitUntilIdle', 'openChat Seraphina.png Seraphina - WhatsApp', 'reloadOpenChat']);
        expect(afterBatch).toHaveBeenCalledOnce();
    });

    /** @param {any} [answer] */
    const jobApi = (answer) =>
        fakeApi({
            claim: vi.fn(() => Promise.resolve({ ok: true, batch: batch({ kind: 'initiate', prompt: 'Would you text?', text: '', note: null }) })),
            ...(answer ? { answer: vi.fn(() => Promise.resolve(answer)) } : {}),
        });

    it('asks a question quietly, and only puts the accepted answer in the chat', async () => {
        const api = jobApi({ ok: true, send: true, text: 'accepted text' });
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(api.answer).toHaveBeenCalledWith('batch-1', 'hey, how did it go?');
        expect(log).toEqual([
            'waitUntilIdle',
            'openChat Seraphina.png Seraphina - WhatsApp',
            'askQuietly Would you text?',
            'addCharacterMessage accepted text',
            'restoreChat Other - chat',
        ]);
        expect(api.reply).toHaveBeenCalledWith('batch-1', expect.objectContaining({ text: 'accepted text' }));
    });

    it('leaves the chat alone when nothing should be sent, or asking fails', async () => {
        const declined = jobApi({ ok: true, send: false });
        const first = fakeBridge();
        const p = processor(declined, first.bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(first.log.some((l) => l.startsWith('add'))).toBe(false);
        expect(declined.reply).not.toHaveBeenCalled();
        expect(declined.fail).not.toHaveBeenCalled();

        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const failing = jobApi();
        const second = fakeBridge({ askQuietly: vi.fn(() => Promise.reject(new Error('No API'))) });
        const q = processor(failing, second.bridge);
        q.offer(batch());
        await q.whenIdle();
        expect(failing.fail).toHaveBeenCalledWith('batch-1', 'No API', 'Seraphina - WhatsApp');
        expect(second.bridge.notify).not.toHaveBeenCalled();
    });

    it('corrects a cut-off reply in the chat before adding the new messages', async () => {
        const interrupted = { original: 'one two', received: 'one' };
        const api = fakeApi({ claim: vi.fn(() => Promise.resolve({ ok: true, batch: batch({ interrupted }) })) });
        const { bridge, log } = fakeBridge();
        const p = processor(api, bridge);
        p.offer(batch());
        await p.whenIdle();
        expect(bridge.trimLastReply).toHaveBeenCalledWith(interrupted);
        expect(log.indexOf('trimLastReply one')).toBeGreaterThan(log.findIndex((l) => l.startsWith('openChat')));
        expect(log.indexOf('trimLastReply one')).toBeLessThan(log.findIndex((l) => l.startsWith('addUserMessage')));
    });

    it('renews its claim while working and stops afterwards', async () => {
        const api = fakeApi();
        const { bridge } = fakeBridge();
        /** @type {(() => void) | null} */
        let renew = null;
        const cleared = vi.fn();
        const p = new BatchProcessor({
            api: /** @type {any} */ (api),
            bridge,
            memory: fakeMemory(),
            settings: () => ({ restorePreviousChat: true }),
            setIntervalImpl: (callback) => {
                renew = callback;
                return 42;
            },
            clearIntervalImpl: cleared,
        });
        p.offer(batch());
        await p.whenIdle();
        expect(renew).not.toBeNull();
        /** @type {() => void} */ (/** @type {unknown} */ (renew))();
        expect(api.claim).toHaveBeenCalledTimes(2);
        expect(cleared).toHaveBeenCalledWith(42);
    });

    describe('notes', () => {
        /** @param {any} api @param {ReturnType<typeof fakeMemory>} memory @param {import('../st-bridge.js').Bridge} bridge */
        const withMemory = (api, memory, bridge) =>
            new BatchProcessor({
                api, bridge, memory, settings: () => ({ restorePreviousChat: true }), setIntervalImpl: () => 0, clearIntervalImpl: () => undefined,
            });

        it('brings them up to date after a reply, once the previous chat is back', async () => {
            const memory = fakeMemory();
            const { bridge, log } = fakeBridge({
                generateReply: () => {
                    log.push(`answering ${memory.answering}`);
                    return Promise.resolve('hi');
                },
            });
            memory.afterReply.mockImplementation(() => {
                log.push('notes');
                return Promise.resolve();
            });
            const p = withMemory(fakeApi(), memory, bridge);
            p.offer(batch());
            await p.whenIdle();
            expect(log).toContain('answering +447700900123');
            expect(log.slice(-2)).toEqual(['restoreChat Other - chat', 'notes']);
            expect(memory.answering).toBe('');
            expect(memory.afterReply).toHaveBeenCalledWith({
                characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp', contactId: '+447700900123',
            });
        });

        it('lets someone waiting for a reply go first, and skips them if the reply failed', async () => {
            const memory = fakeMemory();
            const p = withMemory(fakeApi(), memory, fakeBridge().bridge);
            p.offer(batch({ id: 'a' }));
            p.offer(batch({ id: 'b' }));
            await p.whenIdle();
            expect(memory.afterReply).toHaveBeenCalledOnce();

            const failing = fakeMemory();
            const broken = fakeBridge({ generateReply: () => Promise.reject(new Error('no API')) });
            const q = withMemory(fakeApi(), failing, broken.bridge);
            q.offer(batch());
            await q.whenIdle();
            expect(failing.afterReply).not.toHaveBeenCalled();
            expect(failing.answering).toBe('');
        });

        it('passes on when the text was really sent', async () => {
            const { bridge } = fakeBridge();
            const p = withMemory(fakeApi({ claim: vi.fn(() => Promise.resolve({ ok: true, batch: batch({ receivedAt: 1234 }) })) }), fakeMemory(), bridge);
            p.offer(batch());
            await p.whenIdle();
            expect(bridge.addUserMessage).toHaveBeenCalledWith('hey\nyou there?', 1234);
        });
    });
});
