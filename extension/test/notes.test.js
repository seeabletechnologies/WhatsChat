// @ts-check
import { describe, expect, it } from 'vitest';
import {
    hasWords, isShorter, looksCutOff, notesPrompt, parseNotes, planCondense, planRead, readableMessages, renderNotes, resumeAt,
} from '../notes.js';

const LONDON = 'Europe/London';
const at = (/** @type {string} */ iso) => Date.parse(iso);
const HOME = at('2027-01-02T17:03:00Z');

/** @param {number} count @param {number} [step] */
function chat(count, step = 1) {
    return Array.from({ length: count }, (_, i) => ({ name: 'Alice', text: `text ${String(i)}`, at: Math.floor(i / step) * 1000 }));
}

describe('readableMessages', () => {
    it('leaves out hidden and empty messages, and fills in missing times from neighbours', () => {
        const message = (/** @type {string} */ mes, is_system = false) => ({ name: 'Alice', mes, is_system });
        const messages = [message('hi'), message('a\nb'), message('secret', true), message('<think>x</think>'), message('[17:03] bye')];
        expect(readableMessages(messages, [null, 5, 6, 7, null])).toEqual([
            { name: 'Alice', text: 'hi', at: 5 },
            { name: 'Alice', text: 'a / b', at: 5 },
            { name: 'Alice', text: 'bye', at: 7 },
        ]);
    });

    it('gives nothing for a chat without any times', () => {
        expect(readableMessages([{ name: 'A', mes: 'hi', is_system: false }], [null])).toEqual([]);
    });
});

describe('planRead', () => {
    it('waits for enough new messages, leaving the newest alone', () => {
        expect(planRead(chat(25), null, { atLeast: 20, holdBack: 6 })).toBeNull();
        expect(planRead(chat(26), null, { atLeast: 20, holdBack: 6 })).toEqual({ from: 0, to: 20 });
        expect(planRead(chat(45), 19_000, { atLeast: 20, holdBack: 6 })).toBeNull();
        expect(planRead(chat(46), 19_000, { atLeast: 20, holdBack: 6 })).toEqual({ from: 20, to: 40 });
    });

    it('reads a long chat in parts', () => {
        expect(planRead(chat(500), null, { atLeast: 1, holdBack: 0 })).toEqual({ from: 0, to: 60 });
        const long = chat(20).map((m) => ({ ...m, text: 'x'.repeat(5_000) }));
        expect(planRead(long, null, { atLeast: 1, holdBack: 0 })).toEqual({ from: 0, to: 2 });
        expect(planRead(chat(5), 4_000, { atLeast: 1, holdBack: 0 })).toBeNull();
    });

    it('never stops between messages with the same time, which old chats have', () => {
        expect(planRead(chat(130, 7), null, { atLeast: 1, holdBack: 0 })).toEqual({ from: 0, to: 63 });
    });

    it('reads fewer at once when asked to', () => {
        expect(planRead(chat(500), null, { atLeast: 20, holdBack: 6, atMost: 15 })).toEqual({ from: 0, to: 15 });
        expect(planRead(chat(25), null, { atLeast: 20, holdBack: 6, atMost: 15 })).toBeNull(); // still waits for enough
    });

    it('carries on after the last message that was dealt with, but never between two with the same time', () => {
        expect(resumeAt(chat(60), 0, 17)).toBe(17);
        expect(resumeAt(chat(60), 0, 60)).toBe(60);
        expect(resumeAt(chat(60, 7), 0, 17)).toBe(14);
        expect(resumeAt(chat(60, 7), 14, 17)).toBe(14);
    });

    it('carries on from the right place after messages are deleted', () => {
        const messages = chat(50).filter((_, i) => i < 10 || i > 15);
        expect(planRead(messages, 15_000, { atLeast: 1, holdBack: 0 })).toEqual({ from: 10, to: 44 });
    });
});

describe('notesPrompt', () => {
    it('numbers the new messages and shows when each was sent', () => {
        const messages = [
            { name: 'Seraphina', text: 'hey', at: HOME - 60_000 },
            { name: 'Alice', text: 'im back home', at: HOME },
        ];
        const { system, user } = notesPrompt({
            messages, from: 1, to: 2, notes: [{ id: 'a', at: HOME - 86_400_000, text: 'Alice started a new job.' }],
            timeZone: LONDON, userName: 'Alice', charName: 'Seraphina',
        });
        expect(user).toContain('- [Fri 1 Jan 2027, 17:03] Alice started a new job.');
        expect(user).toContain('dealt with):\n[Sat 2 Jan 2027, 17:02] Seraphina: hey');
        expect(user).toContain('New messages:\n#1 [Sat 2 Jan 2027, 17:03] Alice: im back home');
        expect(system).toContain('NOTHING');
    });
});

describe('parseNotes', () => {
    const sources = [{ at: HOME }, { at: HOME + 60_000 }, { at: HOME + 3_600_000 }];

    it('takes each time from the message, not from the AI', () => {
        expect(parseNotes('#1 Alice got home from work.\n#1-3 They planned a trip.', sources)?.notes).toEqual([
            { at: HOME, text: 'Alice got home from work.' },
            { at: HOME, until: HOME + 3_600_000, text: 'They planned a trip.' },
        ]);
    });

    it.each([
        ['- #1: Alice got home.'],
        ['**#1** Alice got home.'],
        ['[#1] Alice got home.'],
        ['#1 [Sat 2 Jan 2027, 18:59] Alice got home.'],
        ['#1-2 Alice got home.'],
        ['#1\u2013#2: Alice got home.'],
        ['<think>#2 hmm</think>\nHere are the notes:\n#1 Alice got home.\nHope that helps!'],
    ])('copes with %j', (raw) => {
        expect(parseNotes(raw, sources)?.notes).toEqual([{ at: HOME, text: 'Alice got home.' }]);
    });

    it('leaves out lines about messages that don\u2019t exist', () => {
        expect(parseNotes('#9 Made up.\n#0 Also made up.\n#2 Real.', sources)).toEqual({ notes: [{ at: HOME + 60_000, text: 'Real.' }], upTo: 2 });
    });

    it('tells "nothing to note" from an answer it can\u2019t read', () => {
        expect(parseNotes('NOTHING.', sources)).toEqual({ notes: [], upTo: 0 });
        expect(parseNotes('Alice got home.', sources)).toBeNull();
        expect(parseNotes('#9 Made up.', sources)).toBeNull();
    });
});

describe('answers that were cut off', () => {
    const sources = Array.from({ length: 60 }, (_, i) => ({ at: HOME + i * 60_000 }));
    const texts = (/** @type {string} */ raw) => {
        const read = parseNotes(raw, sources, true);
        return read && { notes: read.notes.map((note) => note.text), upTo: read.upTo };
    };

    it.each([
        ['leaves out the unfinished line, and carries on from its message', '#3 Alice got home.\n#17 Alice agreed to meet Sa', ['Alice got home.'], 16],
        ['knows what came before the unfinished line held nothing to note', '#12 Alice agr', [], 11],
        ['only trusts finished lines if the next number is missing', '#3 Alice got home.\n#', ['Alice got home.'], 3],
        ['or might be unfinished itself', '#3 Alice got home.\n#1', ['Alice got home.'], 3],
        ['leaves notes out of order to the next read', '#3 One.\n#30 Two.\n#12 Thr', ['One.'], 11],
    ])('%s', (_name, raw, notes, upTo) => {
        expect(texts(raw)).toEqual({ notes, upTo });
    });

    it.each([['#'], [''], ['#1 Alice got ho'], ['<think>\n#5 says Alice got home.\n#6 is'], ['<think>hmm</think>\n#']])('gets nothing from %j', (raw) => {
        expect(texts(raw)).toBeNull();
    });

    it('never takes unfinished thinking for notes, even if nobody said it was cut off', () => {
        expect(parseNotes('<think>\n#5 says Alice got home.\n', sources)).toBeNull();
        expect(hasWords('<think>\n#5 says Alice got home.\n')).toBe(false);
        expect(hasWords('#')).toBe(false);
        expect(hasWords('#1 Alice')).toBe(true);
    });

    it('can tell from the text, unless the AI never ends its lines', () => {
        expect(looksCutOff('#3 Alice got home.\n#17 Alice agreed to meet Sa')).toBe(true);
        expect(looksCutOff('#3 Alice got home.\n#17 Alice agreed to meet Sam.')).toBe(false);
        expect(looksCutOff('#3 Alice got home\n#17 Alice agreed to meet Sam')).toBe(false);
        expect(looksCutOff('#3 \u5979\u5230\u5bb6\u4e86\u3002\n#17 \u5979\u7b54\u5e94\u4e86\u3002')).toBe(false);
        expect(looksCutOff('#3 Alice got home')).toBe(false);
        expect(looksCutOff('')).toBe(false);
    });
});

describe('renderNotes', () => {
    const now = at('2027-01-02T19:40:00Z');

    it('groups notes by day, in the contact\u2019s time zone', () => {
        const text = renderNotes(
            [
                { id: 'a', at: at('2026-12-28T10:00:00Z'), until: at('2026-12-30T10:00:00Z'), text: 'They planned a trip.' },
                { id: 'b', at: at('2027-01-01T21:15:00Z'), text: 'Alice started a new job.' },
                { id: 'c', at: at('2027-01-02T09:00:00Z'), until: at('2027-01-02T09:30:00Z'), text: 'They argued {{random}}.' },
                { id: 'd', at: HOME, text: 'Alice got home.' },
            ],
            { now, timeZone: LONDON },
        );
        expect(text.split('\n').slice(1, -1)).toEqual([
            'Mon 28 Dec 2026 (5 days ago)',
            '- 10:00 to Wed 30 Dec 2026: They planned a trip.',
            'Yesterday, Fri 1 Jan 2027',
            '- 21:15: Alice started a new job.',
            'Today, Sat 2 Jan 2027',
            '- 09:00 to 09:30: They argued { {random}}.',
            '- 17:03: Alice got home.',
        ]);
    });

    it('is empty without notes, and keeps the newest if there are far too many', () => {
        expect(renderNotes([], { now, timeZone: LONDON })).toBe('');
        const many = Array.from({ length: 100 }, (_, i) => ({ id: String(i), at: HOME + i, text: `${String(i)} ${'x'.repeat(200)}` }));
        const text = renderNotes(many, { now, timeZone: LONDON });
        expect(text).toContain(': 99 x');
        expect(text).not.toContain(': 1 x');
        expect(text.length).toBeLessThan(10_000);
    });
});

describe('condensing', () => {
    const notes = Array.from({ length: 40 }, (_, i) => ({ id: String(i), at: HOME + i * 3_600_000, text: 'x'.repeat(190) }));

    it('only starts once the notes are long, and shortens the older half', () => {
        expect(planCondense(notes.slice(0, 20), LONDON)).toBeNull();
        const plan = planCondense(notes, LONDON);
        expect(plan?.notes).toEqual(notes.slice(0, 20));
        expect(plan?.prompt.user).toContain('#20 [Sun 3 Jan 2027, 12:03] xxx');
    });

    it('keeps the dates of the notes that were combined', () => {
        const shorter = parseNotes('#1-20 A busy day.', notes)?.notes;
        expect(shorter).toEqual([{ at: HOME, until: HOME + 19 * 3_600_000, text: 'A busy day.' }]);
        expect(isShorter(shorter ?? [], notes)).toBe(true);
        expect(isShorter([], notes)).toBe(false);
        expect(isShorter(notes, notes)).toBe(false);
    });
});
