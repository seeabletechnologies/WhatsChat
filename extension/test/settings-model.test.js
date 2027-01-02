// @ts-check
import { describe, expect, it } from 'vitest';
import { PRESET_NAMES } from '../../server/src/config/schema.js';
import {
    checkContacts,
    contactToForm,
    describeProactive,
    describeStatus,
    describeTryProblem,
    describeVersionProblem,
    emptyContact,
    formToContact,
    formToOverrides,
    overridesToForm,
    PRESETS,
} from '../settings-model.js';
import { VERSION } from '../version.js';

/** @param {any} transport @param {boolean} [enabled] */
const status = (transport, enabled = true) => ({ enabled, transportKind: 'whatsapp', transport, pendingBatches: 0, queuedTasks: 0 });

describe('describeStatus', () => {
    it.each([
        [status({ state: 'connected', self: '+447700900999' }), 'Connected as +447700900999', 'ok'],
        [status({ state: 'pairing', pairingCode: 'x' }), 'Scan the QR code with the phone to link it', 'busy'],
        [status({ state: 'reconnecting', attempt: 3, error: 'timed out' }), 'Reconnecting (attempt 3)\u2026 Last error: timed out', 'busy'],
        [status({ state: 'disabled' }, false), 'Off', 'off'],
        [status({ state: 'error', error: 'Another session took over' }), 'Another session took over', 'error'],
    ])('describes %j', (input, text, tone) => {
        expect(describeStatus(/** @type {any} */ (input))).toEqual({ text, tone });
    });
});

describe('describeVersionProblem', () => {
    it('says which half to update', () => {
        expect(describeVersionProblem(VERSION)).toBe('');
        expect(describeVersionProblem(undefined)).toMatch(/server part is older.*npm run build/);
        expect(describeVersionProblem('0.0.9')).toMatch(/server part is 0\.0\.9.*npm run build/);
        expect(describeVersionProblem('99.0.0')).toMatch(/Refresh this page.*Manage extensions/);
        expect(describeVersionProblem(VERSION.replace(/\d+$/, '10'))).toMatch(/Manage extensions/); // 10 is after 9
    });
});

describe('PRESETS', () => {
    it('offers every style the server knows', () => {
        expect(PRESETS.map((p) => p.value)).toEqual(PRESET_NAMES);
    });
});

describe('timing overrides', () => {
    it('round-trips seconds and milliseconds', () => {
        const overrides = { readDelayMs: { min: 5000, max: 40000 }, typingCharsPerSec: 4.5, split: false };
        const form = overridesToForm(overrides);
        expect(form).toEqual({ readDelayMin: '5', readDelayMax: '40', typingCharsPerSec: '4.5', gapMin: '', gapMax: '' });
        expect(formToOverrides(form, overrides)).toEqual({ overrides, errors: [] });
    });

    it('removes overrides that were cleared, keeping ones the panel does not show', () => {
        const result = formToOverrides(
            { readDelayMin: '', readDelayMax: '', typingCharsPerSec: '', gapMin: '1', gapMax: '2.5' },
            { readDelayMs: { min: 1, max: 2 }, typingCharsPerSec: 3, showTyping: false },
        );
        expect(result).toEqual({ overrides: { showTyping: false, bubbleGapMs: { min: 1000, max: 2500 } }, errors: [] });
    });

    it('explains mistakes in plain words', () => {
        const result = formToOverrides({ readDelayMin: '10', readDelayMax: '', typingCharsPerSec: '0', gapMin: '5', gapMax: '1' });
        expect(result.errors).toEqual([
            'Seen after: fill in both the least and the most, or neither',
            "Pause between messages: the least can't be more than the most",
            'Typing speed must be more than zero',
        ]);
    });
});

describe('contacts', () => {
    it('converts between config and form, keeping fields the panel does not edit', () => {
        const original = { id: '+447700900123', label: 'Alice', enabled: true, characterAvatar: 'A.png', overrides: { split: false }, proactive: true };
        const form = contactToForm(original);
        expect(form).toEqual({ ...emptyContact(), id: '+447700900123', label: 'Alice', characterAvatar: 'A.png', proactive: true });
        expect(formToContact({ ...form, preset: 'busy' }, original, original)).toEqual({ ...original, preset: 'busy' });
    });

    it('keeps a chat the server assigned after the panel was opened', () => {
        const form = { ...emptyContact(), id: '+447700900123', characterAvatar: 'A.png' };
        const latest = { id: '+447700900123', characterAvatar: 'A.png', chatFile: 'A - 2026' };
        expect(formToContact(form, undefined, latest)['chatFile']).toBe('A - 2026');
        // ...unless the character was changed, which needs a fresh chat.
        expect(formToContact({ ...form, characterAvatar: 'B.png' }, undefined, latest)['chatFile']).toBeUndefined();
    });

    it('lets a contact with a chat be given a new one', () => {
        const original = { id: '+447700900123', characterAvatar: 'A.png', chatFile: 'old chat' };
        const form = { ...contactToForm(original), chatFile: '' };
        expect(formToContact(form, original, original)['chatFile']).toBeUndefined();
    });

    it('explains texting first in plain words', () => {
        /** @type {import('../api-client.js').ProactiveStatus} */
        const base = { contactId: 'x', state: 'ready', sentToday: 0, maxPerDay: 2, followUps: [] };
        const time = (/** @type {number} */ at) => `t${String(at)}`;
        expect(describeProactive(undefined, time)).toBe('');
        expect(describeProactive({ ...base, state: 'never-messaged' }, time)).toContain('Waiting for them');
        expect(describeProactive({ ...base, state: 'unanswered' }, time)).toContain('Paused');
        expect(describeProactive({ ...base, followUps: [{ at: 5, topic: 'the trip' }], lastAsked: { at: 3, result: 'declined' } }, time)).toBe(
            "Hasn't texted first today (limit 2). Last asked t3: it chose not to text. Plans to ask about: the trip (t5).",
        );
        expect(describeProactive({ ...base, sentToday: 3 }, time)).toBe('Texted first 3 times today (limit 2).');
        expect(describeTryProblem('no-page')).toContain('Background replies');
    });

    it('checks for missing numbers and characters', () => {
        expect(checkContacts([{ ...emptyContact(), label: 'Bob' }])).toEqual([
            'Bob: enter a phone number',
            'Bob: choose a character',
        ]);
    });
});
