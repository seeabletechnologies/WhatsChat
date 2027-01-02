// @ts-check
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api-client.js';
import { ChatMemory } from '../memory.js';
import { fakeBridge } from './fakes.js';

const CHAT = { characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' };
const HOME = Date.parse('2027-01-02T17:03:00Z');
const NOW = Date.parse('2027-01-02T19:40:00Z');

/** @param {string} mes @param {number | null} at @param {boolean} [is_user] */
function message(mes, at, is_user = true) {
    return { name: is_user ? 'Alice' : 'Seraphina', mes, is_user, is_system: false, ...(at === null ? {} : { send_date: new Date(at).toISOString() }) };
}

/** A stand-in for the server's notes that behaves like the real one. */
function fakeNotes(view = {}) {
    /** @type {any} */
    const state = { linked: true, timeZone: 'Europe/London', times: true, keep: true, every: 20, readTo: null, notes: [], ...view };
    let id = 0;
    return {
        state,
        getNotes: vi.fn(() => Promise.resolve(structuredClone(state))),
        changeNotes: vi.fn((/** @type {any} */ _chat, /** @type {any} */ change) => {
            if (change.read && change.read.from !== state.readTo) return Promise.resolve(/** @type {any} */ ({ ok: false, reason: 'out-of-date' }));
            if (change.read) state.readTo = change.read.to;
            state.notes = state.notes
                .filter((/** @type {any} */ n) => !change.remove?.includes(n.id))
                .concat((change.add ?? []).map((/** @type {any} */ n) => ({ ...n, id: `n${String(++id)}` })))
                .sort((/** @type {any} */ a, /** @type {any} */ b) => a.at - b.at);
            return Promise.resolve(/** @type {any} */ ({ ok: true, chat: structuredClone({ readTo: state.readTo, notes: state.notes }) }));
        }),
    };
}

beforeEach(() => {
    vi.spyOn(console, 'warn').mockReturnValue(undefined);
});

describe('ChatMemory before a prompt', () => {
    /** @param {any} [view] @param {any} [overrides] */
    function setup(view, overrides = {}) {
        const api = fakeNotes(view);
        const { bridge } = fakeBridge({ getActiveChat: () => ({ kind: 'character', ...CHAT }), ...overrides });
        return { api, bridge, memory: new ChatMemory({ api, bridge, now: () => NOW }) };
    }

    it('adds send times, the current time and the notes', async () => {
        const { bridge, memory } = setup({ notes: [{ id: 'a', at: HOME, text: 'Alice got home.' }] });
        const messages = [message('im back home', HOME), message('yay', HOME + 60_000, false), message('hey', NOW - 5_000)];
        await memory.beforePrompt(messages, 'normal');
        expect(messages[0]?.mes).toBe('[Sat 2 Jan 2027, 17:03] im back home');
        expect(messages[2]?.mes).toBe('[Sat 2 Jan 2027, 19:39, 2 hours 36 minutes later] hey');
        expect(bridge.setMemories).toHaveBeenLastCalledWith(expect.stringContaining('Today, Sat 2 Jan 2027\n- 17:03: Alice got home.'));
        expect(bridge.setTimeNote).toHaveBeenLastCalledWith(expect.stringContaining("It's now Saturday 2 January 2027, 19:40"));
    });

    it('leaves other chats alone, and clears what it added for the last one', async () => {
        for (const overrides of [{}, { getActiveChat: () => ({ kind: 'group', groupId: '1', chatFile: 'x' }) }]) {
            const { bridge, memory } = setup({ linked: false }, overrides);
            const messages = [message('hi', HOME)];
            await memory.beforePrompt(messages, 'normal');
            expect(messages[0]?.mes).toBe('hi');
            expect(bridge.setMemories).toHaveBeenLastCalledWith('');
            expect(bridge.setTimeNote).toHaveBeenLastCalledWith('');
        }
    });

    it('respects both switches', async () => {
        const notes = [{ id: 'a', at: HOME, text: 'Alice got home.' }];
        const off = setup({ times: false, notes });
        const messages = [message('hi', HOME)];
        await off.memory.beforePrompt(messages, 'normal');
        expect(messages[0]?.mes).toBe('hi');
        expect(off.bridge.setTimeNote).toHaveBeenLastCalledWith('');
        expect(off.bridge.setMemories).toHaveBeenLastCalledWith(expect.stringContaining('Alice got home.'));

        const noNotes = setup({ keep: false, notes });
        await noNotes.memory.beforePrompt([message('hi', HOME)], 'normal');
        expect(noNotes.bridge.setMemories).toHaveBeenLastCalledWith('');
    });

    it('gives quiet questions the send times but not a second clock', async () => {
        const { bridge, memory } = setup();
        const messages = [message('hi', HOME)];
        await memory.beforePrompt(messages, 'quiet');
        expect(messages[0]?.mes).toMatch(/^\[Sat 2 Jan/);
        expect(bridge.setTimeNote).toHaveBeenLastCalledWith('');
    });

    it('drops notes about messages deleted from the end', async () => {
        const { bridge, memory } = setup({ notes: [{ id: 'a', at: HOME, text: 'Kept.' }, { id: 'b', at: HOME + 5, text: 'Rewound.' }] });
        await memory.beforePrompt([message('hi', HOME)], 'normal');
        const shown = vi.mocked(bridge.setMemories).mock.lastCall?.[0];
        expect(shown).toContain('Kept.');
        expect(shown).not.toContain('Rewound.');
    });

    it('says who is being answered, as their first chat isn\u2019t saved yet', async () => {
        const { api, memory } = setup();
        memory.answering = '+447700900123';
        await memory.beforePrompt([message('hi', HOME)], 'normal');
        expect(api.getNotes).toHaveBeenCalledWith({ ...CHAT, contactId: '+447700900123' }, expect.any(Number));
    });

    it('never stops a reply when the notes can\u2019t be fetched', async () => {
        const { api, memory } = setup();
        api.getNotes.mockRejectedValueOnce(new ApiError(404, null));
        await memory.beforePrompt([message('hi', HOME)], 'normal');
        expect(console.warn).not.toHaveBeenCalled();
        api.getNotes.mockRejectedValueOnce(new Error('timeout'));
        await memory.beforePrompt([message('hi', HOME)], 'normal');
        expect(console.warn).toHaveBeenCalledOnce();
    });
});

describe('ChatMemory writing notes', () => {
    /** An answer to a request with the usual room. @param {string} text @param {boolean | null} [cutOff] */
    const said = (text, cutOff = false) => ({ text, cutOff, limit: 8192 });

    /** @param {{ count: number, view?: any, storage?: any, answer?: (prompt: any) => string | ReturnType<typeof said> }} options */
    function setup({ count, view, storage, answer = () => '#1 Alice got home.' }) {
        const api = fakeNotes(view);
        const messages = Array.from({ length: count }, (_, i) => message(`text ${String(i)}`, HOME + i * 60_000, i % 2 === 0));
        const askPlainly = vi.fn((/** @type {any} */ prompt) => {
            const text = answer(prompt);
            return Promise.resolve(typeof text === 'string' ? said(text) : text);
        });
        const { bridge } = fakeBridge({ askPlainly, readChat: vi.fn(() => Promise.resolve({ messages, characterName: 'Seraphina' })) });
        return { api, bridge, askPlainly, messages, memory: new ChatMemory({ api, bridge, storage, now: () => NOW }) };
    }

    it('waits until enough has built up, then notes it with the time of the message', async () => {
        const { api, askPlainly, messages, memory } = setup({ count: 25 });
        await memory.afterReply(CHAT);
        expect(askPlainly).not.toHaveBeenCalled();

        messages.push(message('one more', HOME + 25 * 60_000));
        await memory.afterReply(CHAT);
        expect(askPlainly).toHaveBeenCalledOnce();
        expect(api.state.notes).toEqual([{ id: 'n1', at: HOME, text: 'Alice got home.' }]);
        expect(api.state.readTo).toBe(HOME + 19 * 60_000);
    });

    it('reads one part of a long chat per reply, and all of it on request', async () => {
        const auto = setup({ count: 200 });
        await auto.memory.afterReply(CHAT);
        expect(auto.askPlainly).toHaveBeenCalledOnce();

        const asked = setup({ count: 200, view: { keep: false } });
        const progress = vi.fn();
        expect(await asked.memory.catchUp(CHAT, progress)).toBe(4);
        expect(progress.mock.calls.map(([p]) => p.read)).toEqual([60, 120, 180, 200]);
        expect(asked.api.state.readTo).toBe(HOME + 199 * 60_000);
    });

    it('doesn\u2019t write notes when they\u2019re turned off or the chat isn\u2019t a contact\u2019s', async () => {
        for (const view of [{ keep: false }, { linked: false }]) {
            const { askPlainly, bridge, memory } = setup({ count: 100, view });
            await memory.afterReply(CHAT);
            expect(askPlainly).not.toHaveBeenCalled();
            expect(bridge.readChat).not.toHaveBeenCalled();
        }
    });

    it('moves on when there was nothing to note', async () => {
        const { api, memory } = setup({ count: 30, answer: () => 'NOTHING' });
        await memory.afterReply(CHAT);
        expect(api.state.notes).toEqual([]);
        expect(api.state.readTo).toBe(HOME + 23 * 60_000);
    });

    it('doesn\u2019t skip anything after a bad answer, or pay for another straight away', async () => {
        const { api, askPlainly, messages, memory } = setup({ count: 30, answer: () => 'Sure! Alice got home.' });
        await memory.afterReply(CHAT);
        await memory.afterReply(CHAT);
        expect(api.state.readTo).toBeNull();
        expect(askPlainly).toHaveBeenCalledOnce();

        for (let i = 30; i < 40; i++) messages.push(message('more', HOME + i * 60_000));
        await memory.afterReply(CHAT);
        expect(askPlainly).toHaveBeenCalledTimes(2);
        await expect(memory.catchUp(CHAT)).rejects.toThrow(/form asked for/);
    });

    it('throws away its work if the notes were cleared or written elsewhere meanwhile', async () => {
        const { api, askPlainly, memory } = setup({ count: 200 });
        askPlainly.mockImplementationOnce(() => {
            api.state.readTo = HOME + 500;
            return Promise.resolve(said('#1 Alice got home.'));
        });
        expect(await memory.catchUp(CHAT)).toBe(0);
        expect(api.state.notes).toEqual([]);
    });

    it('writes for one chat at a time', async () => {
        const { memory } = setup({ count: 30 });
        const first = memory.catchUp(CHAT);
        await expect(memory.catchUp(CHAT)).rejects.toThrow(/already being written/);
        await first;
        await expect(memory.catchUp(CHAT)).resolves.toBe(0);
    });

    it('shortens the older notes when there are a lot, keeping their dates and any the AI didn\u2019t get to', async () => {
        const notes = Array.from({ length: 40 }, (_, i) => ({ id: `old${String(i)}`, at: HOME - (40 - i) * 86_400_000, text: 'x'.repeat(190) }));
        const { api, askPlainly, memory } = setup({
            count: 30,
            view: { notes },
            answer: (prompt) => (prompt.system.includes('grown too long') ? '#1-15 A quiet few weeks.' : '#1 Alice got home.'),
        });
        await memory.afterReply(CHAT);
        expect(askPlainly.mock.calls[1]?.[0].user).toContain('#21 [');
        expect(api.state.notes[0]).toMatchObject({ at: HOME - 40 * 86_400_000, until: HOME - 26 * 86_400_000, text: 'A quiet few weeks.' });
        expect(api.state.notes.slice(1, -1).map((/** @type {any} */ n) => n.id)).toEqual(notes.slice(15).map((n) => n.id));
        expect(api.state.notes.at(-1)).toMatchObject({ at: HOME, text: 'Alice got home.' });
    });

    describe('when the AI runs out of room', () => {
        /** How many numbered messages each request held. @param {ReturnType<typeof setup>} s */
        const sizes = (s) => s.askPlainly.mock.calls.map(([prompt]) => prompt.user.match(/^#\d+ \[/gm)?.length);
        /** Each message's position in the chat, counted from 1. @param {number} n */
        const sentAt = (n) => HOME + (n - 1) * 60_000;
        const warning = () => String(vi.mocked(console.warn).mock.lastCall?.[1]);

        it('says so, instead of blaming the model', async () => {
            const s = setup({ count: 66, answer: () => said('#', true) });
            await s.memory.afterReply(CHAT);
            expect(s.api.state).toMatchObject({ readTo: null, notes: [] });
            expect(warning()).toMatch(/The AI ran out of room while thinking.*8192 tokens.*reasoning effort.*response length/);
            expect(warning()).not.toContain('model');
            await expect(s.memory.catchUp(CHAT)).rejects.toThrow('ran out of room');
        });

        it('is less certain if the AI service didn\u2019t say', async () => {
            for (const answer of [said('#', null), said('', null), said('<think>Alice got home, so', null), said('', false)]) {
                await setup({ count: 66, answer: () => answer }).memory.afterReply(CHAT);
                expect(warning()).toContain('The AI probably ran out of room while thinking');
            }
            await setup({ count: 66, answer: () => said('Alice got home.', null) }).memory.afterReply(CHAT);
            expect(warning()).toContain("wasn't in the form asked for");
        });

        it('says if the messages don\u2019t even fit', async () => {
            await setup({ count: 66, answer: () => ({ text: '', cutOff: true, limit: 0 }) }).memory.afterReply(CHAT);
            expect(warning()).toContain('Raise the context size');
        });

        it('reads fewer messages on each retry, until it works', async () => {
            const s = setup({ count: 200 });
            for (const expected of [60, 30, 15, 7, 5, 5]) {
                s.askPlainly.mockResolvedValueOnce(said('#', true));
                await expect(s.memory.catchUp(CHAT)).rejects.toThrow();
                expect(sizes(s).at(-1)).toBe(expected);
            }
            expect(s.api.state.readTo).toBeNull();
            await s.memory.catchUp(CHAT);
            expect(s.api.state.readTo).toBe(sentAt(200)); // nothing was skipped
            expect(new Set(sizes(s).slice(6))).toEqual(new Set([5]));
        });

        it('halves what it really asked about, not the most it might have', async () => {
            const s = setup({ count: 26, answer: () => said('#', true) });
            await s.memory.afterReply(CHAT);
            for (let i = 26; i < 36; i++) s.messages.push(message('more', sentAt(i + 1)));
            await s.memory.afterReply(CHAT);
            expect(sizes(s)).toEqual([20, 10]);
        });

        it('remembers that after the page reloads, as the hidden copy does after every quiet spell', async () => {
            /** @type {Map<string, string>} */
            const saved = new Map();
            const storage = { getItem: (/** @type {string} */ key) => saved.get(key) ?? null, setItem: (/** @type {string} */ key, /** @type {string} */ value) => void saved.set(key, value) };
            await setup({ count: 66, storage, answer: () => said('#', true) }).memory.afterReply(CHAT);

            const reloaded = setup({ count: 75, storage });
            await reloaded.memory.afterReply(CHAT);
            expect(reloaded.askPlainly).not.toHaveBeenCalled();
            reloaded.messages.push(message('more', sentAt(76)));
            await reloaded.memory.afterReply(CHAT);
            expect(sizes(reloaded)).toEqual([30]);
        });

        it('doesn\u2019t read less because the connection failed', async () => {
            const s = setup({ count: 200 });
            s.askPlainly.mockRejectedValueOnce(new Error('Bad Gateway'));
            await expect(s.memory.catchUp(CHAT)).rejects.toThrow('Bad Gateway');
            await s.memory.catchUp(CHAT);
            expect(sizes(s)).toEqual([60, 60, 60, 60, 20]);
        });

        it.each([['the AI service says so', true], ['only the text shows it', null]])(
            'keeps what it finished and reads the rest again, when %s', async (_name, cutOff) => {
                const s = setup({ count: 66 });
                s.askPlainly.mockResolvedValueOnce(said('#3 Alice got home.\n#17 Alice agreed to meet Sa', cutOff));
                await s.memory.afterReply(CHAT);
                expect(s.api.state.readTo).toBe(sentAt(16));
                expect(s.api.state.notes).toEqual([{ id: 'n1', at: sentAt(3), text: 'Alice got home.' }]);

                s.askPlainly.mockResolvedValueOnce(said('#1 Alice agreed to meet Sam on Sunday.'));
                await s.memory.afterReply(CHAT);
                expect(sizes(s)).toEqual([60, 30]);
                expect(s.api.state.notes[1]).toMatchObject({ at: sentAt(17), text: 'Alice agreed to meet Sam on Sunday.' });
            });

        it('doesn\u2019t skip messages that share a time with the last one it finished', async () => {
            const s = setup({ count: 66 });
            for (const i of [14, 15, 16, 17]) s.messages[i] = message(`same time ${String(i)}`, sentAt(15));
            s.askPlainly.mockResolvedValueOnce(said('#3 Alice got home.\n#16 Alice laughed.\n#17 Alice agr', true));
            await s.memory.afterReply(CHAT);
            expect(s.api.state.readTo).toBe(sentAt(14));
            expect(s.api.state.notes.map((/** @type {any} */ n) => n.text)).toEqual(['Alice got home.']); // #16 comes again
        });

        it('doesn\u2019t lose old notes when shortening them is cut off', async () => {
            const notes = Array.from({ length: 40 }, (_, i) => ({ id: `old${String(i)}`, at: HOME - (40 - i) * 86_400_000, text: 'x'.repeat(190) }));
            const s = setup({
                count: 30, view: { notes },
                answer: (prompt) => (prompt.system.includes('grown too long') ? said('#1-9 A quiet week.\n#10-15 Alice start', true) : '#1 Alice got home.'),
            });
            await s.memory.afterReply(CHAT);
            expect(s.api.state.notes[0].text).toBe('A quiet week.');
            expect(s.api.state.notes.slice(1, -1).map((/** @type {any} */ n) => n.id)).toEqual(notes.slice(9).map((n) => n.id));
        });
    });
});
