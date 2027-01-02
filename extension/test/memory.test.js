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
    /** @param {{ count: number, view?: any, answer?: (prompt: any) => string }} options */
    function setup({ count, view, answer = () => '#1 Alice got home.' }) {
        const api = fakeNotes(view);
        const messages = Array.from({ length: count }, (_, i) => message(`text ${String(i)}`, HOME + i * 60_000, i % 2 === 0));
        const askPlainly = vi.fn((/** @type {any} */ prompt) => Promise.resolve(answer(prompt)));
        const { bridge } = fakeBridge({ askPlainly, readChat: vi.fn(() => Promise.resolve({ messages, characterName: 'Seraphina' })) });
        return { api, bridge, askPlainly, messages, memory: new ChatMemory({ api, bridge, now: () => NOW }) };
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
            return Promise.resolve('#1 Alice got home.');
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
});
