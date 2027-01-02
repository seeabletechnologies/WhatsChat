// @ts-check
import { describe, expect, it, vi } from 'vitest';
import { createBridge, sameChat } from '../st-bridge.js';

function fakeSillyTavern() {
    const state = {
        characterId: /** @type {string | undefined} */ ('0'),
        groupId: /** @type {string | null} */ (null),
        groupChat: /** @type {string | null} */ (null),
        /** @type {STChatMessage[]} */
        chat: [],
        characters: [
            { avatar: 'Seraphina.png', name: 'Seraphina', chat: 'Seraphina - old' },
            { avatar: 'Sensei.png', name: 'Coding Sensei', chat: 'Sensei - 1' },
        ],
        /** @type {Record<string, { value: string, position: number, depth: number, role?: number, filter?: (() => boolean | Promise<boolean>) | null }>} */
        prompts: {},
        ignoreSelect: false,
        replyOnGenerate: true,
    };
    const ctx = {
        get chat() {
            return state.chat;
        },
        characters: state.characters,
        get characterId() {
            return state.characterId;
        },
        get groupId() {
            return state.groupId;
        },
        get chatId() {
            if (state.groupId) return state.groupChat ?? undefined;
            return state.characterId === undefined ? undefined : state.characters[Number(state.characterId)]?.chat;
        },
        name1: 'Lewis',
        name2: 'Seraphina',
        onlineStatus: 'no_connection',
        mainApi: 'openai',
        eventSource: { on: vi.fn(), removeListener: vi.fn(), emit: vi.fn(() => Promise.resolve()) },
        deleteMessage: vi.fn((/** @type {number} */ id) => {
            state.chat.splice(id, 1);
            return Promise.resolve();
        }),
        updateMessageBlock: vi.fn(),
        eventTypes: {},
        extensionSettings: {},
        getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
        getCurrentChatId: () => undefined,
        saveChat: vi.fn(() => Promise.resolve()),
        selectCharacterById: vi.fn((/** @type {number} */ id) => {
            if (!state.ignoreSelect) {
                state.characterId = String(id);
                state.groupId = null;
            }
            return Promise.resolve();
        }),
        openCharacterChat: vi.fn((/** @type {string} */ file) => {
            const character = state.characters[Number(state.characterId)];
            if (character) character.chat = file;
            return Promise.resolve();
        }),
        openGroupChat: vi.fn((/** @type {string} */ groupId, /** @type {string | undefined} */ chatId) => {
            state.groupId = groupId;
            state.groupChat = chatId ?? null;
            state.characterId = undefined;
            return Promise.resolve();
        }),
        setExtensionPrompt: vi.fn((key, value, position, depth, _scan, role, filter) => {
            state.prompts[key] = { value, position, depth, role, filter };
        }),
        /** Simulates another tab having edited the card (and switched it to another chat) on disk. */
        getOneCharacter: vi.fn((/** @type {string} */ avatar) => {
            const index = state.characters.findIndex((c) => c.avatar === avatar);
            const current = state.characters[index];
            if (current) state.characters[index] = { ...current, name: `${current.name} (edited)`, chat: 'chat chosen in another tab' };
            return Promise.resolve();
        }),
        reloadCurrentChat: vi.fn(() => Promise.resolve()),
        chatMetadata: /** @type {Record<string, unknown>} */ ({}),
        timestampToMoment: (/** @type {string} */ date) => ({ valueOf: () => Date.parse(date) }),
        getTokenCountAsync: vi.fn(() => Promise.resolve(1_000)),
        /** @type {import('vitest').Mock<(options: { responseLength: number }) => Promise<any>>} */
        generateRawData: vi.fn(() => Promise.resolve({ choices: [{ message: { content: '#1 Alice got home.' }, finish_reason: 'stop' }] })),
        extractMessageFromData: (/** @type {any} */ data) => data?.choices?.[0]?.message?.content ?? data?.content ?? '',
        generateQuietPrompt: vi.fn(() => Promise.resolve(/** @type {string | undefined} */ ('morning!'))),
        saveReply: vi.fn((/** @type {{ getMessage: string }} */ { getMessage }) => {
            state.chat.push({ name: 'Seraphina', is_user: false, is_system: false, mes: getMessage });
            return Promise.resolve({});
        }),
        generate: vi.fn(() => {
            if (state.replyOnGenerate) state.chat.push({ name: 'Seraphina', is_user: false, is_system: false, mes: 'hello there' });
            return Promise.resolve();
        }),
    };
    const script = {
        sendMessageAsUser: vi.fn((/** @type {string} */ text) => {
            const message = { name: 'Lewis', is_user: true, is_system: false, mes: text, send_date: '2027-01-02T19:00:00.000Z' };
            state.chat.push(message);
            return Promise.resolve(message);
        }),
        doNewChat: vi.fn(() => {
            const character = state.characters[Number(state.characterId)];
            if (character) character.chat = `${character.name} - new`;
            return Promise.resolve();
        }),
        is_send_press: false,
        isChatSaving: false,
        getMaxResponseTokens: vi.fn(() => 300),
        getMaxContextTokens: vi.fn(() => 128_000),
        cleanUpMessage: vi.fn((/** @type {{ getMessage: string }} */ { getMessage }) => getMessage.replace('<|im_end|>', '')),
    };
    const fetchImpl = vi.fn(() =>
        Promise.resolve(
            new Response(
                JSON.stringify([
                    { file_name: 'Seraphina - WhatsApp.jsonl', file_id: 'Seraphina - WhatsApp' },
                    { file_name: 'Seraphina - old.jsonl', file_id: 'Seraphina - old' },
                ]),
            ),
        ),
    );
    const bridge = createBridge({
        getContext: () => /** @type {STContext} */ (/** @type {unknown} */ (ctx)),
        loadScript: () => Promise.resolve(script),
        fetchImpl: /** @type {typeof fetch} */ (/** @type {unknown} */ (fetchImpl)),
        sleep: () => Promise.resolve(),
    });
    return { state, ctx, script, fetchImpl, bridge };
}

describe('st-bridge', () => {
    it('describes the active chat', () => {
        const st = fakeSillyTavern();
        expect(st.bridge.getActiveChat()).toEqual({ kind: 'character', characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - old' });
        st.state.groupId = 'g1';
        st.state.groupChat = 'group chat';
        expect(st.bridge.getActiveChat()).toEqual({ kind: 'group', groupId: 'g1', chatFile: 'group chat' });
        st.state.groupId = null;
        st.state.characterId = undefined;
        expect(st.bridge.getActiveChat()).toBeNull();
    });

    it('lists chats newest first using the CSRF headers', async () => {
        const st = fakeSillyTavern();
        expect(await st.bridge.listChats('Seraphina.png')).toEqual(['Seraphina - old', 'Seraphina - WhatsApp']);
        expect(st.fetchImpl).toHaveBeenCalledWith('/api/characters/chats', {
            method: 'POST',
            headers: { 'X-CSRF-Token': 't' },
            body: JSON.stringify({ avatar_url: 'Seraphina.png', simple: true }),
        });
    });

    it('opens the mapped chat, switching character if needed', async () => {
        const st = fakeSillyTavern();
        st.state.characterId = '1';
        const opened = await st.bridge.openChat({ characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' });
        // The fake re-reads an edited card from disk, so the current name comes back.
        expect(opened).toEqual({ chatFile: 'Seraphina - WhatsApp', characterName: 'Seraphina (edited)' });
        expect(st.ctx.selectCharacterById).toHaveBeenCalledWith(0, { switchMenu: false });
        expect(st.ctx.openCharacterChat).toHaveBeenCalledWith('Seraphina - WhatsApp');
    });

    it('re-reads the character card before a switch makes SillyTavern re-save it, keeping the loaded chat', async () => {
        const st = fakeSillyTavern();
        const chatDuringOpen = /** @type {string[]} */ ([]);
        st.ctx.openCharacterChat.mockImplementation((/** @type {string} */ file) => {
            chatDuringOpen.push(String(st.state.characters[0]?.chat));
            const character = st.state.characters[0];
            if (character) character.chat = file;
            return Promise.resolve();
        });
        await st.bridge.openChat({ characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' });
        expect(st.ctx.getOneCharacter).toHaveBeenCalledWith('Seraphina.png');
        // The fresh card from disk is used...
        expect(st.state.characters[0]?.name).toBe('Seraphina (edited)');
        // ...but the chat in memory never pointed at a file other than the one loaded.
        expect(chatDuringOpen).toEqual(['Seraphina - old']);
    });

    it('does nothing when the mapped chat is already open', async () => {
        const st = fakeSillyTavern();
        await st.bridge.openChat({ characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - old' });
        expect(st.ctx.selectCharacterById).not.toHaveBeenCalled();
        expect(st.ctx.openCharacterChat).not.toHaveBeenCalled();
    });

    it('creates a new chat for a contact without one', async () => {
        const st = fakeSillyTavern();
        const opened = await st.bridge.openChat({ characterAvatar: 'Seraphina.png', chatFile: null });
        expect(st.script.doNewChat).toHaveBeenCalledWith({ deleteCurrentChat: false });
        expect(opened).toEqual({ chatFile: 'Seraphina (edited) - new', characterName: 'Seraphina (edited)' });
    });

    it('refuses missing characters, missing chats and switches that did not happen', async () => {
        const st = fakeSillyTavern();
        await expect(st.bridge.openChat({ characterAvatar: 'Nobody.png', chatFile: null })).rejects.toThrow('was not found');
        await expect(st.bridge.openChat({ characterAvatar: 'Seraphina.png', chatFile: 'Deleted' })).rejects.toThrow(
            'no longer exists',
        );
        st.state.ignoreSelect = true;
        await expect(st.bridge.openChat({ characterAvatar: 'Sensei.png', chatFile: null })).rejects.toThrow(
            'did not switch',
        );
    });

    it('posts the user message through SillyTavern\u2019s own send', async () => {
        const st = fakeSillyTavern();
        await st.bridge.addUserMessage('hi');
        expect(st.script.sendMessageAsUser).toHaveBeenCalledWith('hi', '');
    });

    it('keeps the real time of a text that was held up, without putting the chat out of order', async () => {
        const st = fakeSillyTavern();
        await st.bridge.addUserMessage('on time', Date.parse('2027-01-02T18:59:30Z'));
        expect(st.state.chat.at(-1)?.send_date).toBe('2027-01-02T19:00:00.000Z');
        expect(st.ctx.saveChat).not.toHaveBeenCalled();

        st.state.chat.length = 0;
        await st.bridge.addUserMessage('im back home', Date.parse('2027-01-02T17:03:00Z'));
        expect(st.state.chat.at(-1)?.send_date).toBe('2027-01-02T17:03:00.000Z');
        expect(st.ctx.saveChat).toHaveBeenCalledOnce();

        await st.bridge.addUserMessage('sent before the last one', Date.parse('2027-01-02T16:00:00Z'));
        expect(st.state.chat.at(-1)?.send_date).toBe('2027-01-02T17:03:00.001Z');
    });

    it('reads message times, whatever state they are in', () => {
        const { bridge } = fakeSillyTavern();
        expect(bridge.messageTime({ send_date: '2027-01-02T17:03:00Z' })).toBe(Date.parse('2027-01-02T17:03:00Z'));
        expect(bridge.messageTime({ send_date: 'nonsense' })).toBeNull();
        expect(bridge.messageTime({})).toBeNull();
    });

    it('puts the notes before the chat and the time after it', () => {
        const st = fakeSillyTavern();
        st.bridge.setMemories('notes');
        st.bridge.setTimeNote('now');
        expect(st.state.prompts['whatschat_memories']).toMatchObject({ value: 'notes', position: 0, role: 0 });
        expect(st.state.prompts['whatschat_time']).toMatchObject({ value: 'now', position: 1, depth: 0, role: 0 });
    });

    it('reads a saved chat without opening it', async () => {
        const st = fakeSillyTavern();
        const message = { name: 'Lewis', is_user: true, is_system: false, mes: 'hi' };
        st.fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify([{ chat_metadata: {} }, message])));
        const target = { characterAvatar: 'Sensei.png', chatFile: 'Sensei - 1' };
        expect(await st.bridge.readChat(target)).toEqual({ messages: [message], characterName: 'Coding Sensei' });
        expect(st.fetchImpl).toHaveBeenCalledWith('/api/chats/get', expect.objectContaining({
            body: JSON.stringify({ ch_name: 'Coding Sensei', file_name: 'Sensei - 1', avatar_url: 'Sensei.png' }),
        }));
        expect(st.ctx.selectCharacterById).not.toHaveBeenCalled();

        st.fetchImpl.mockResolvedValueOnce(new Response('', { status: 500 }));
        await expect(st.bridge.readChat(target)).rejects.toThrow('Sensei - 1');
    });

    describe('asking the AI a plain question', () => {
        const ASK = { system: 'rules', user: 'messages' };
        /** The limit of each request that was made. @param {ReturnType<typeof fakeSillyTavern>} st */
        const limits = (st) => st.ctx.generateRawData.mock.calls.map(([options]) => options.responseLength);

        it('sends just the question, and tidies the answer as SillyTavern would', async () => {
            const st = fakeSillyTavern();
            st.ctx.generateRawData.mockResolvedValueOnce({ choices: [{ message: { content: '#1 Alice got home.<|im_end|>' }, finish_reason: 'stop' }] });
            expect(await st.bridge.askPlainly(ASK)).toEqual({ text: '#1 Alice got home.', cutOff: false, limit: 8192 });
            expect(st.ctx.generateRawData).toHaveBeenCalledWith({ systemPrompt: 'rules', prompt: 'messages', responseLength: 8192 });
            expect(st.script.cleanUpMessage).toHaveBeenCalledWith(expect.objectContaining({ trimNames: false, displayIncompleteSentences: true }));
        });

        it.each([
            ['a short limit of the user\u2019s is raised, so there\u2019s room to think', 300, 128_000, 8_192],
            ['a longer one is used as it is', 20_000, 128_000, 20_000],
            ['neither may push the question out of a small context', 300, 8_192, 7_092],
            ['even if that\u2019s less than the user allows for replies', 20_000, 16_384, 15_284],
        ])('%s', async (_name, own, context, expected) => {
            const st = fakeSillyTavern();
            st.script.getMaxResponseTokens.mockReturnValue(own);
            st.script.getMaxContextTokens.mockReturnValue(context);
            expect((await st.bridge.askPlainly(ASK)).limit).toBe(expected);
            expect(limits(st)).toEqual([expected]);
        });

        it('doesn\u2019t pay for a question that leaves no room for the answer', async () => {
            const st = fakeSillyTavern();
            st.script.getMaxContextTokens.mockReturnValue(1_200);
            expect(await st.bridge.askPlainly(ASK)).toEqual({ text: '', cutOff: true, limit: 0 });
            expect(st.ctx.generateRawData).not.toHaveBeenCalled();
        });

        it.each([
            ['OpenAI-style', { choices: [{ message: { content: '#' }, finish_reason: 'length' }] }, true],
            ['Ollama', { response: '#', done_reason: 'length' }, true],
            ['llama.cpp', { content: '#', stop_type: 'limit' }, true],
            ['KoboldCpp', { results: [{ text: '#', finish_reason: 'length' }] }, true],
            ['Cohere', { message: {}, finish_reason: 'MAX_TOKENS' }, true],
            ['a finished answer', { choices: [{ finish_reason: 'stop' }] }, false],
            ['Claude and Gemini, where SillyTavern leaves it out', { choices: [{ message: { content: '#' } }] }, null],
            ['no answer at all', undefined, null],
        ])('knows if the AI ran out of room: %s', async (_name, data, cutOff) => {
            const st = fakeSillyTavern();
            st.ctx.generateRawData.mockResolvedValueOnce(data);
            expect((await st.bridge.askPlainly(ASK)).cutOff).toBe(cutOff);
        });

        it('asks for less if the AI service doesn\u2019t allow that much', async () => {
            for (const refusal of [new Error('Bad Request'), { error: true, response: 'max_tokens is too large' }]) {
                const st = fakeSillyTavern();
                st.ctx.generateRawData.mockRejectedValueOnce(refusal);
                expect((await st.bridge.askPlainly(ASK)).limit).toBe(2_048);
                expect(limits(st)).toEqual([8_192, 2_048]);
            }
        });

        it('doesn\u2019t ask again after other errors, or with the same limit', async () => {
            const st = fakeSillyTavern();
            st.ctx.generateRawData.mockRejectedValueOnce(new Error('Bad Gateway'));
            await expect(st.bridge.askPlainly(ASK)).rejects.toThrow('Bad Gateway');
            st.script.getMaxResponseTokens.mockReturnValue(20_000);
            st.ctx.generateRawData.mockRejectedValueOnce(new Error('Bad Request'));
            await expect(st.bridge.askPlainly(ASK)).rejects.toThrow('Bad Request');
            expect(limits(st)).toEqual([8_192, 20_000]);
        });
    });

    it('injects the note in-chat as a system message, only while active', async () => {
        const st = fakeSillyTavern();
        st.bridge.setNote('You are texting.');
        const prompt = st.state.prompts['whatschat_realistic_note'];
        expect(prompt).toMatchObject({ value: 'You are texting.', position: 1, depth: 0, role: 0 });
        expect(await prompt?.filter?.()).toBe(true);
        st.bridge.clearNote();
        expect(st.state.prompts['whatschat_realistic_note']).toMatchObject({ value: '' });
        expect(await prompt?.filter?.()).toBe(false);
    });

    it('returns the generated reply, or fails clearly when there is none', async () => {
        const st = fakeSillyTavern();
        expect(await st.bridge.generateReply()).toBe('hello there');
        st.state.replyOnGenerate = false;
        await expect(st.bridge.generateReply()).rejects.toThrow('did not produce a reply');
    });

    it('asks quietly without touching the chat, and fails clearly without an answer', async () => {
        const st = fakeSillyTavern();
        expect(await st.bridge.askQuietly('Would you text?')).toBe('morning!');
        expect(st.ctx.generateQuietPrompt).toHaveBeenCalledWith({ quietPrompt: 'Would you text?' });
        expect(st.state.chat).toEqual([]);
        st.ctx.generateQuietPrompt.mockResolvedValue(undefined);
        await expect(st.bridge.askQuietly('?')).rejects.toThrow('did not produce an answer');
    });

    it('adds a message from the character and saves the chat', async () => {
        const st = fakeSillyTavern();
        await st.bridge.addCharacterMessage('hey you');
        expect(st.ctx.saveReply).toHaveBeenCalledWith({ type: 'normal', getMessage: 'hey you' });
        expect(st.ctx.saveChat).toHaveBeenCalledOnce();
        expect(st.ctx.chatMetadata['tainted']).toBe(true);
    });

    describe('trimLastReply', () => {
        /** @param {string} mes */
        const reply = (mes) => ({
            name: 'Seraphina', is_user: false, is_system: false, mes, swipe_id: 1, swipes: ['other', mes], extra: { display_text: 'translated' },
        });
        const user = { name: 'Lewis', is_user: true, is_system: false, mes: 'hi' };

        it('shortens the last reply, its swipe and what is shown, then saves', async () => {
            const st = fakeSillyTavern();
            st.state.chat.push(reply('hello'), user, reply('one\n\ntwo '));
            await st.bridge.trimLastReply({ original: ' one\n\ntwo', received: 'one' });
            expect(st.state.chat[2]).toMatchObject({ mes: 'one', swipes: ['other', 'one'], extra: {} });
            expect(st.state.chat[0]).toMatchObject({ mes: 'hello' });
            expect(st.ctx.updateMessageBlock).toHaveBeenCalledWith(2, st.state.chat[2]);
            expect(st.ctx.saveChat).toHaveBeenCalledOnce();
        });

        it('removes a reply of which nothing was sent', async () => {
            const st = fakeSillyTavern();
            st.state.chat.push(reply('hello'), user, reply('one'));
            await st.bridge.trimLastReply({ original: 'one', received: null });
            expect(st.state.chat.map((m) => m.mes)).toEqual(['hello', 'hi']);
            expect(st.ctx.saveChat).toHaveBeenCalledOnce();
        });

        it('leaves a reply alone that someone has changed, and copes with an empty chat', async () => {
            const st = fakeSillyTavern();
            await st.bridge.trimLastReply({ original: 'one', received: null });
            st.state.chat.push(reply('edited by hand'));
            await st.bridge.trimLastReply({ original: 'one', received: null });
            expect(st.state.chat).toHaveLength(1);
            expect(st.ctx.saveChat).not.toHaveBeenCalled();
        });
    });

    it('waits while SillyTavern is generating or saving', async () => {
        const st = fakeSillyTavern();
        st.script.is_send_press = true;
        let checks = 0;
        const bridge = createBridge({
            getContext: () => /** @type {STContext} */ (/** @type {unknown} */ (st.ctx)),
            loadScript: () => Promise.resolve(st.script),
            sleep: () => {
                checks++;
                if (checks === 3) st.script.is_send_press = false;
                return Promise.resolve();
            },
        });
        await bridge.waitUntilIdle();
        expect(checks).toBe(3);
    });

    it('gives up waiting after the timeout', async () => {
        const st = fakeSillyTavern();
        st.script.isChatSaving = true;
        let time = 0;
        const bridge = createBridge({
            getContext: () => /** @type {STContext} */ (/** @type {unknown} */ (st.ctx)),
            loadScript: () => Promise.resolve(st.script),
            sleep: () => {
                time += 1_000;
                return Promise.resolve();
            },
            now: () => time,
        });
        await expect(bridge.waitUntilIdle(5_000)).rejects.toThrow('busy');
    });

    it('explains which SillyTavern internals are missing', async () => {
        const bridge = createBridge({
            getContext: () => /** @type {STContext} */ (/** @type {unknown} */ (fakeSillyTavern().ctx)),
            loadScript: () => Promise.resolve({ sendMessageAsUser: () => undefined }),
        });
        await expect(bridge.addUserMessage('x')).rejects.toThrow('doNewChat, is_send_press, isChatSaving');
    });

    it('runs the ready callback on SillyTavern\u2019s APP_READY event', () => {
        const st = fakeSillyTavern();
        st.ctx.eventTypes = { APP_READY: 'app_ready' };
        const ready = vi.fn();
        st.bridge.onReady(ready);
        expect(st.ctx.eventSource.on).toHaveBeenCalledWith('app_ready', expect.any(Function));
        const listener = /** @type {() => void} */ (st.ctx.eventSource.on.mock.calls[0]?.[1]);
        listener();
        expect(ready).toHaveBeenCalledOnce();
    });

    it('reloads the chat on screen only if it is the one that was written to', async () => {
        const st = fakeSillyTavern();
        expect(await st.bridge.reloadChatIfOpen({ characterAvatar: 'Seraphina.png', chatFile: 'Other' })).toBe(false);
        expect(await st.bridge.reloadChatIfOpen({ characterAvatar: 'Sensei.png', chatFile: 'Seraphina - old' })).toBe(false);
        expect(st.ctx.reloadCurrentChat).not.toHaveBeenCalled();
        expect(await st.bridge.reloadChatIfOpen({ characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - old' })).toBe(true);
        expect(st.ctx.reloadCurrentChat).toHaveBeenCalledOnce();
    });

    it('re-reads the open chat from disk on request', async () => {
        const st = fakeSillyTavern();
        await st.bridge.reloadOpenChat();
        expect(st.ctx.reloadCurrentChat).toHaveBeenCalledOnce();
    });

    it('reports the AI connection and can wait for it', async () => {
        const st = fakeSillyTavern();
        expect(st.bridge.apiStatus()).toEqual({ connected: false, api: 'openai' });
        expect(await st.bridge.waitForApi(0)).toBe(false);
        st.ctx.onlineStatus = 'gpt-4o';
        expect(st.bridge.apiStatus()).toEqual({ connected: true, api: 'openai' });
        expect(await st.bridge.waitForApi(1_000)).toBe(true);
    });

    it('reports saved settings, characters and lorebooks', () => {
        const st = fakeSillyTavern();
        st.ctx.eventTypes = { SETTINGS_UPDATED: 'settings_updated', CHARACTER_EDITED: 'character_edited' };
        const changed = vi.fn();
        st.bridge.onSillyTavernChange(changed);
        const events = st.ctx.eventSource.on.mock.calls.map((call) => call[0]);
        expect(events).toEqual(['settings_updated', 'character_edited', 'characterDeleted', 'worldinfo_updated', 'preset_changed']);
        const listener = /** @type {() => void} */ (st.ctx.eventSource.on.mock.calls[0]?.[1]);
        listener();
        expect(changed).toHaveBeenCalledOnce();
    });

    it('restores the previous character chat or group chat', async () => {
        const st = fakeSillyTavern();
        const previous = st.bridge.getActiveChat();
        await st.bridge.openChat({ characterAvatar: 'Sensei.png', chatFile: null });
        await st.bridge.restoreChat(previous);
        expect(st.bridge.getActiveChat()).toEqual(previous);

        await st.bridge.restoreChat({ kind: 'group', groupId: 'g1', chatFile: 'group chat' });
        expect(st.ctx.openGroupChat).toHaveBeenCalledWith('g1', 'group chat');
        await st.bridge.restoreChat(null);
    });
});

describe('sameChat', () => {
    it('compares kind, owner and chat', () => {
        const a = /** @type {const} */ ({ kind: 'character', characterAvatar: 'A.png', chatFile: 'x' });
        expect(sameChat(a, { ...a })).toBe(true);
        expect(sameChat(a, { ...a, chatFile: 'y' })).toBe(false);
        expect(sameChat(a, { kind: 'group', groupId: 'A.png', chatFile: 'x' })).toBe(false);
        expect(sameChat(a, null)).toBe(false);
    });
});
