// @ts-check
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import html from '../settings.html?raw';
import { SettingsPanel } from '../settings-ui.js';
import { fakeBridge, fakeMemory } from './fakes.js';

const CONFIG = {
    version: 1,
    enabled: true,
    contacts: [{ id: '+447700900123', label: 'Alice', enabled: true, characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp', proactive: false }],
    realistic: { preset: 'natural', injectNote: true, note: 'You are texting.', overrides: { readDelayMs: { min: 1000, max: 2000 } } },
    inbound: { quietMs: 6000, maxWaitMs: 45000, maxMessages: 10, mediaPlaceholders: true, neutraliseMacros: true, waitWhileTyping: true },
    cleaner: { actions: 'remove', stripMarkdown: true, dropUnfinishedSentence: false, maxChars: 2000 },
    splitter: { maxBubbleChars: 300, minBubbleChars: 20, maxBubbles: 6 },
    dispatch: { leaseMs: 120000, maxAgeMs: 43200000 },
    sillytavern: { restorePreviousChat: true },
    whatsapp: { markOnlineOnConnect: false },
    background: { enabled: false, executablePath: '', url: '', idleReloadMs: 300000 },
    proactive: {
        checkIns: true, dailyMoments: true, followUps: true, maxPerDay: 2, minGapMs: 10800000, stopAfterUnanswered: 2,
        quietStart: '22:00', quietEnd: '08:00', checkInAfterMs: { min: 28800000, max: 86400000 }, dailyChance: 0.6, timeZone: '',
    },
    memory: { times: true, notes: true, every: 20 },
};

const NOTES = {
    linked: true, timeZone: 'Europe/London', times: true, keep: true, every: 20, readTo: 2,
    notes: [
        { id: 'a', at: Date.parse('2027-01-01T21:15:00Z'), text: 'Alice started a new job.' },
        { id: 'b', at: Date.parse('2027-01-02T17:03:00Z'), text: 'Alice got home.' },
    ],
};

/** @type {SettingsPanel} */
let panel;
/** @type {any} */
let api;
/** @type {HTMLElement} */
let container;
/** @type {ReturnType<typeof fakeMemory>} */
let memory;

beforeEach(async () => {
    document.body.innerHTML = '<div id="extensions_settings2"></div>';
    container = /** @type {HTMLElement} */ (document.getElementById('extensions_settings2'));
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(html))));
    memory = fakeMemory();
    api = {
        getNotes: vi.fn(() => Promise.resolve(NOTES)),
        changeNotes: vi.fn(() => Promise.resolve({ ok: true, chat: { readTo: null, notes: [] } })),
        clearNotes: vi.fn(() => Promise.resolve({ ok: true })),
        qr: vi.fn(() => Promise.resolve({ qr: 'data:image/png;base64,AAAA' })),
        saveConfig: vi.fn((/** @type {any} */ config) => Promise.resolve(config)),
        saveLogin: vi.fn((/** @type {string} */ username) => Promise.resolve({ username, passwordSet: true })),
        restartBackground: vi.fn(() => Promise.resolve({})),
        tryTextingFirst: vi.fn(() => Promise.resolve({ ok: true })),
        clearFollowUps: vi.fn(() => Promise.resolve({})),
        connect: vi.fn(() => Promise.resolve({})),
        disconnect: vi.fn(() => Promise.resolve({})),
        logout: vi.fn(() => Promise.resolve({})),
    };
    panel = new SettingsPanel({ api, bridge: fakeBridge().bridge, memory });
    await panel.mount(container);
    panel.showConfig(structuredClone(CONFIG));
    await flush();
});

/** Let pending promises (chat lists) settle. */
function flush() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

/** @param {string} selector */
function $(selector) {
    const found = container.querySelector(selector);
    if (!found) throw new Error(`missing ${selector}`);
    return /** @type {HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement} */ (found);
}

/** @param {HTMLElement} element @param {string} value */
function type(element, value) {
    /** @type {HTMLInputElement} */ (element).value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('SettingsPanel', () => {
    it('fills the form from the config', () => {
        expect($('[data-setting="preset"]').value).toBe('natural');
        expect($('[data-setting="note"]').value).toBe('You are texting.');
        expect($('[data-timing="readDelayMin"]').value).toBe('1');
        expect($('[data-setting="quietSeconds"]').value).toBe('6');
        const row = $('.whatschat-contact');
        expect(/** @type {HTMLInputElement} */ (row.querySelector('[data-field="id"]')).value).toBe('+447700900123');
        expect(/** @type {HTMLSelectElement} */ (row.querySelector('[data-field="characterAvatar"]')).value).toBe('Seraphina.png');
        const chats = /** @type {HTMLSelectElement} */ (row.querySelector('[data-field="chatFile"]'));
        expect(chats.value).toBe('Seraphina - WhatsApp');
        expect([...chats.options].map((o) => o.textContent)).toContain('New chat on the first message');
    });

    it('saves edits, keeping settings the panel does not show', async () => {
        $('[data-action="add-contact"]').click();
        await flush();
        const rows = container.querySelectorAll('.whatschat-contact');
        const row = /** @type {HTMLElement} */ (rows[1]);
        type(/** @type {HTMLElement} */ (row.querySelector('[data-field="id"]')), '+44 7700 900456');
        type(/** @type {HTMLElement} */ (row.querySelector('[data-field="characterAvatar"]')), 'Sensei.png');
        type($('[data-setting="preset"]'), 'busy');
        type($('[data-timing="typingCharsPerSec"]'), '6');
        $('[data-action="save"]').click();
        await flush();

        expect(api.saveConfig).toHaveBeenCalledOnce();
        const saved = api.saveConfig.mock.calls[0][0];
        expect(saved.contacts).toEqual([
            CONFIG.contacts[0],
            { id: '+44 7700 900456', label: '', enabled: true, characterAvatar: 'Sensei.png', proactive: false },
        ]);
        expect(saved.realistic).toMatchObject({ preset: 'busy', overrides: { readDelayMs: { min: 1000, max: 2000 }, typingCharsPerSec: 6 } });
        expect(saved.cleaner).toEqual(CONFIG.cleaner);
    });

    it('shows plain-language errors instead of saving bad input', async () => {
        $('[data-action="add-contact"]').click();
        await flush();
        $('[data-action="save"]').click();
        await flush();
        expect(api.saveConfig).not.toHaveBeenCalled();
        expect($('[data-role="errors"]').textContent).toContain('enter a phone number');
    });

    it('does not overwrite edits in progress when the server config changes', () => {
        type($('[data-setting="note"]'), 'my edit');
        panel.showConfig({ ...structuredClone(CONFIG), realistic: { ...CONFIG.realistic, note: 'server change' } });
        expect($('[data-setting="note"]').value).toBe('my edit');
    });

    it('shows the QR code only while pairing', async () => {
        const status = (/** @type {any} */ transport) => ({ enabled: true, transportKind: 'whatsapp', transport, pendingBatches: 0, queuedTasks: 0 });
        await panel.showStatus(status({ state: 'pairing', pairingCode: 'code-1' }));
        expect($('[data-role="qr"]').hidden).toBe(false);
        expect(/** @type {HTMLImageElement} */ (/** @type {unknown} */ ($('[data-role="qr-image"]'))).src).toBe('data:image/png;base64,AAAA');

        await panel.showStatus(status({ state: 'pairing', pairingCode: 'code-1' }));
        expect(api.qr).toHaveBeenCalledOnce();

        await panel.showStatus(status({ state: 'connected', self: '+447700900999' }));
        expect($('[data-role="qr"]').hidden).toBe(true);
        expect($('[data-role="status-text"]').textContent).toBe('Connected as +447700900999');
        expect($('[data-role="status-dot"]').dataset['tone']).toBe('ok');
    });

    it('connects and disconnects from the toggle without needing Save', () => {
        const toggle = $('[data-role="enabled"]');
        toggle.checked = false;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
        expect(api.disconnect).toHaveBeenCalledOnce();
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
        expect(api.connect).toHaveBeenCalledOnce();
    });

    it('saves background settings with the rest of the form', async () => {
        $('[data-setting="backgroundEnabled"]').checked = true;
        type($('[data-setting="backgroundUrl"]'), ' http://127.0.0.1:8000/ ');
        $('[data-action="save"]').click();
        await flush();
        expect(api.saveConfig.mock.calls[0][0].background).toEqual({
            enabled: true,
            executablePath: '',
            url: 'http://127.0.0.1:8000/',
            idleReloadMs: 300000,
        });
    });

    it('shows background state in plain words', async () => {
        /** @returns {import('../api-client.js').BridgeStatus} */
        const status = (/** @type {any} */ background) => ({
            enabled: true,
            transportKind: 'whatsapp',
            transport: { state: 'connected' },
            pendingBatches: 0,
            queuedTasks: 0,
            background,
        });
        await panel.showStatus(status({ enabled: true, state: 'running' }));
        expect($('[data-role="background-text"]').textContent).toBe('Running: replies no longer need a tab open');
        expect($('[data-role="background-dot"]').dataset['tone']).toBe('ok');
        await panel.showStatus(status({ enabled: true, state: 'running', ai: { connected: true, api: 'openai' } }));
        expect($('[data-role="background-text"]').textContent).toBe(
            'Running and connected to the AI (Chat Completion): replies no longer need a tab open',
        );
        await panel.showStatus(status({ enabled: true, state: 'running', ai: { connected: false, api: 'textgenerationwebui' } }));
        expect($('[data-role="background-text"]').textContent).toContain('not connected to the AI (Text Completion)');
        expect($('[data-role="background-dot"]').dataset['tone']).toBe('error');
        expect($('[data-action="restart-background"]').hidden).toBe(true);
        await panel.showStatus(status({ enabled: true, state: 'error', error: 'Chromium is not installed.' }));
        expect($('[data-role="background-text"]').textContent).toContain('Chromium is not installed.');
        expect($('[data-role="background-dot"]').dataset['tone']).toBe('error');
        expect($('[data-action="restart-background"]').hidden).toBe(false);
        $('[data-action="restart-background"]').click();
        await flush();
        expect(api.restartBackground).toHaveBeenCalledOnce();
    });

    it('saves the login separately and never shows the saved password', async () => {
        panel.showLogin({ username: 'lewis', passwordSet: true });
        expect($('[data-role="login-username"]').value).toBe('lewis');
        expect($('[data-role="login-password"]').value).toBe('');
        expect($('[data-role="login-password"]').placeholder).toBe('Saved (type to change)');

        type($('[data-role="login-password"]'), 'new-secret');
        $('[data-action="save-login"]').click();
        await flush();
        expect(api.saveLogin).toHaveBeenCalledWith('lewis', 'new-secret');
        expect($('[data-role="login-password"]').value).toBe('');
        // Typing a login doesn't mark the settings form unsaved.
        expect($('[data-action="save"]').classList.contains('whatschat-unsaved')).toBe(false);
    });

    it('saves who may text first, the limits, and this browser\u2019s time zone', async () => {
        const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
        expect($('[data-setting="timeZone"]').value).toBe(here);
        $('[data-field="proactive"]').checked = true;
        type($('[data-field="timeZone"]'), 'America/New_York');
        $('[data-setting="dailyMoments"]').checked = false;
        expect($('[data-setting="waitWhileTyping"]').checked).toBe(true);
        $('[data-setting="waitWhileTyping"]').checked = false;
        type($('[data-setting="maxPerDay"]'), '1');
        type($('[data-setting="quietStart"]'), '23:30');
        $('[data-action="save"]').click();
        await flush();
        const saved = api.saveConfig.mock.calls[0][0];
        expect(saved.contacts[0]).toMatchObject({ proactive: true, timeZone: 'America/New_York' });
        expect(saved.inbound.waitWhileTyping).toBe(false);
        expect(saved.proactive).toEqual({
            ...CONFIG.proactive, dailyMoments: false, maxPerDay: 1, quietStart: '23:30', timeZone: here,
        });
    });

    it('shows what is planned under each contact, and can forget it or try now', async () => {
        /** @type {import('../api-client.js').BridgeStatus} */
        const status = {
            enabled: true, transportKind: 'whatsapp', transport: { state: 'connected' }, pendingBatches: 0, queuedTasks: 0,
            proactive: [{ contactId: '+447700900123', state: 'ready', sentToday: 1, maxPerDay: 2, followUps: [{ at: 0, topic: 'how the exam went' }] }],
        };
        expect($('[data-role="proactive-text"]').textContent).toBe('');
        await panel.showStatus(status);
        expect($('[data-role="proactive-text"]').textContent).toMatch(/Texted first once today \(limit 2\)\. Plans to ask about: how the exam went \(/);
        // Still there after the form is filled in again.
        panel.showConfig(structuredClone(CONFIG));
        expect($('[data-role="proactive-text"]').textContent).toContain('how the exam went');

        $('[data-action="clear-follow-ups"]').click();
        $('[data-action="try"]').click();
        await flush();
        expect(api.clearFollowUps).toHaveBeenCalledWith('+447700900123');
        expect(api.tryTextingFirst).toHaveBeenCalledWith('+447700900123');
    });

    it('hides the settings and will not save while the server part is another version', async () => {
        panel.setVersionProblem('Update the server part');
        expect($('[data-role="notice"]').textContent).toBe('Update the server part');
        expect($('[data-role="form"]').hidden).toBe(true);
        $('[data-action="save"]').click();
        await flush();
        expect(api.saveConfig).not.toHaveBeenCalled();

        panel.setVersionProblem('');
        expect($('[data-role="notice"]').hidden).toBe(true);
        expect($('[data-role="form"]').hidden).toBe(false);
    });

    it('never saves a form it could not fill in', async () => {
        const older = /** @type {Record<string, any>} */ (structuredClone(CONFIG));
        delete older['proactive'];
        panel = new SettingsPanel({ api, bridge: fakeBridge().bridge, memory });
        container.replaceChildren();
        await panel.mount(container);
        expect(() => { panel.showConfig(older); }).toThrow();
        $('[data-action="save"]').click();
        await flush();
        expect(api.saveConfig).not.toHaveBeenCalled();
        expect($('[data-role="form"]').hidden).toBe(true);
    });

    it('is never empty without saying why', async () => {
        const visible = () => ['loading', 'notice', 'form'].filter((role) => !$(`[data-role="${role}"]`).hidden);
        panel = new SettingsPanel({ api, bridge: fakeBridge().bridge, memory });
        container.replaceChildren();
        await panel.mount(container);
        expect(visible()).toEqual(['loading']);
        panel.setVersionProblem('Update the server part');
        expect(visible()).toEqual(['notice']);
        panel.setVersionProblem('');
        panel.showConfig(structuredClone(CONFIG));
        expect(visible()).toEqual(['form']);
    });

    it('asks before logging out', async () => {
        vi.stubGlobal('confirm', vi.fn(() => false));
        $('[data-action="logout"]').click();
        await flush();
        expect(api.logout).not.toHaveBeenCalled();
        vi.stubGlobal('confirm', vi.fn(() => true));
        $('[data-action="logout"]').click();
        await flush();
        expect(api.logout).toHaveBeenCalledOnce();
    });

    describe('notes', () => {
        const CHAT = { characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' };

        async function openNotes() {
            /** @type {HTMLDetailsElement} */ (/** @type {unknown} */ ($('[data-role="notes"]'))).open = true;
            await flush();
            await flush();
        }

        it('lists a contact\u2019s notes with their times, newest first', async () => {
            await openNotes();
            expect(api.getNotes).toHaveBeenCalledWith(CHAT);
            const rows = [...container.querySelectorAll('.whatschat-note')].map((row) => [
                row.querySelector('small')?.textContent,
                row.querySelector('textarea')?.value,
            ]);
            expect(rows).toEqual([
                ['Sat 2 Jan 2027, 17:03', 'Alice got home.'],
                ['Fri 1 Jan 2027, 21:15', 'Alice started a new job.'],
            ]);
        });

        it('saves a changed note straight away, without marking the settings as unsaved', async () => {
            await openNotes();
            type($('[data-role="note-text"]'), 'Alice got home late.');
            await flush();
            expect(api.changeNotes).toHaveBeenCalledWith(CHAT, { edit: { id: 'b', text: 'Alice got home late.' } });
            expect($('[data-action="save"]').classList.contains('whatschat-unsaved')).toBe(false);
        });

        it('deletes a note with the button, or by emptying it', async () => {
            await openNotes();
            $('[data-action="delete-note"]').click();
            await flush();
            type($('[data-role="note-text"]'), ' ');
            await flush();
            expect(api.changeNotes.mock.calls).toEqual([[CHAT, { remove: ['b'] }], [CHAT, { remove: ['b'] }]]);
        });

        it('writes notes on request, and starts again only after asking', async () => {
            await openNotes();
            $('[data-action="write-notes"]').click();
            await flush();
            expect(memory.catchUp).toHaveBeenCalledWith(CHAT, expect.any(Function));
            expect(api.clearNotes).not.toHaveBeenCalled();

            const confirm = vi.fn(() => false);
            vi.stubGlobal('confirm', confirm);
            window.confirm = confirm;
            $('[data-action="restart-notes"]').click();
            await flush();
            expect(api.clearNotes).not.toHaveBeenCalled();
            confirm.mockReturnValue(true);
            $('[data-action="restart-notes"]').click();
            await flush();
            expect(api.clearNotes).toHaveBeenCalledWith(CHAT);
            expect(memory.catchUp).toHaveBeenCalledTimes(2);
        });

        it('explains itself for a contact without a chat yet', async () => {
            panel.showConfig({ ...structuredClone(CONFIG), contacts: [{ id: '+447700900123', characterAvatar: 'Seraphina.png' }] });
            await openNotes();
            expect(api.getNotes).not.toHaveBeenCalled();
            expect($('[data-role="notes-text"]').textContent).toContain('once they have messaged');
        });
    });
});
