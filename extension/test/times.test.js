// @ts-check
import { describe, expect, it } from 'vitest';
import { addTimes, describeDuration, describeNow, localTime, shortDateTime, withoutTimes } from '../times.js';

const LONDON = 'Europe/London';
const at = (/** @type {string} */ iso) => Date.parse(iso);
const MINUTE = 60_000;

describe('localTime', () => {
    it('uses the contact\u2019s zone, including summer time', () => {
        expect(shortDateTime(at('2027-01-02T17:03:00Z'), LONDON)).toBe('Sat 2 Jan 2027, 17:03');
        expect(shortDateTime(at('2027-07-02T23:30:00Z'), LONDON)).toBe('Sat 3 Jul 2027, 00:30');
        expect(shortDateTime(at('2027-01-02T02:00:00Z'), 'America/New_York')).toBe('Fri 1 Jan 2027, 21:00');
    });

    it('numbers days so they can be compared across months', () => {
        const a = localTime(at('2026-12-31T12:00:00Z'), LONDON).dayNumber;
        expect(localTime(at('2027-01-01T00:30:00Z'), LONDON).dayNumber - a).toBe(1);
    });
});

describe('describeDuration', () => {
    it.each([
        [45 * MINUTE, '45 minutes'],
        [60 * MINUTE, '1 hour'],
        [157 * MINUTE, '2 hours 37 minutes'],
        [14 * 60 * MINUTE, '14 hours'],
        [3 * 24 * 60 * MINUTE, '3 days'],
    ])('%i ms is %s', (ms, text) => {
        expect(describeDuration(ms)).toBe(text);
    });
});

describe('addTimes', () => {
    const user = (/** @type {string} */ mes) => ({ mes, is_user: true, is_system: false });
    const character = (/** @type {string} */ mes) => ({ mes, is_user: false, is_system: false });

    it('puts the time on the contact\u2019s texts only, and points out long pauses', () => {
        const messages = [user('im back home'), character('yay'), user('hey'), character('hi'), user('you ok?')];
        const times = ['17:03', '17:04', '19:40', '19:41', '19:45'].map((t) => at(`2027-01-02T${t}:00Z`));
        addTimes(messages, times, LONDON);
        expect(messages.map((m) => m.mes)).toEqual([
            '[Sat 2 Jan 2027, 17:03] im back home',
            'yay',
            '[Sat 2 Jan 2027, 19:40, 2 hours 36 minutes later] hey',
            'hi',
            '[Sat 2 Jan 2027, 19:45] you ok?',
        ]);
    });

    it('removes times the character copied, and leaves messages without a known time alone', () => {
        const messages = [user('hey'), character('[Sat 2 Jan 2027, 17:04] hi'), { mes: 'hidden', is_user: true, is_system: true }];
        addTimes(messages, [null, null, 5], LONDON);
        expect(messages.map((m) => m.mes)).toEqual(['hey', 'hi', 'hidden']);
    });
});

describe('withoutTimes', () => {
    it.each([
        ['[Fri 2 Jan 2027, 17:03] hey', 'hey'],
        ['[Fri 2 Jan, 17:03, 2 hours later] hey', 'hey'],
        ['[17:03] hey\n\n[17:04] there', 'hey\n\nthere'],
        ['[Saturday, 17:03] hey', 'hey'],
        ['see you at [17:03]', 'see you at [17:03]'],
        ['[sent a photo] look', '[sent a photo] look'],
    ])('%j becomes %j', (input, expected) => {
        expect(withoutTimes(input)).toBe(expected);
    });
});

describe('describeNow', () => {
    it('gives the full date and time, and how old the last text is if it isn\u2019t new', () => {
        const now = at('2027-01-02T19:40:00Z');
        expect(describeNow(now, LONDON, now - 10_000)).toMatch(/^\[It's now Saturday 2 January 2027, 19:40 for \{\{user\}\}\. The times/);
        expect(describeNow(now, LONDON, now - 157 * MINUTE)).toContain("{{user}}'s last text was sent 2 hours 37 minutes ago.");
        expect(describeNow(now, LONDON, null)).not.toContain('last text');
    });
});
