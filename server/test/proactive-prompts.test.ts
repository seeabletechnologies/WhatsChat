import { describe, expect, it } from 'vitest';
import { EMPTY_STATE } from '../src/core/proactive-planner.js';
import {
    describeDuration,
    initiatePrompt,
    parseFollowUps,
    parseInitiateAnswer,
    reflectPrompt,
} from '../src/core/proactive-prompts.js';
import { idSequence } from './helpers.js';

const NOW = Date.parse('2026-07-14T07:40:00Z'); // Tuesday, 08:40 in London
const HOUR = 3_600_000;
const zone = 'Europe/London';

describe('initiatePrompt', () => {
    const state = { ...EMPTY_STATE, lastInboundAt: NOW - 9 * HOUR };

    it('gives the character the local time, the silence and the reason', () => {
        const prompt = initiatePrompt({ reason: 'morning', state, now: NOW, timeZone: zone, note: 'Keep it short.' });
        expect(prompt).toContain("It's Tuesday 14 July, 08:40 for {{user}}. {{user}} last texted 9 hours ago.");
        expect(prompt).toContain('good morning');
        expect(prompt).toContain('reply with exactly NO_MESSAGE');
        expect(prompt).toContain('Keep it short.');
    });

    it('only says it has been quiet when it has', () => {
        const ask = (lastActivityAt: number) =>
            initiatePrompt({ reason: 'check-in', state: { ...state, lastActivityAt }, now: NOW, timeZone: zone, note: null });
        expect(ask(NOW - 9 * HOUR)).toContain("It's been quiet for a while");
        expect(ask(NOW - 60_000)).not.toContain('quiet for a while');
    });

    it('mentions unanswered messages, and defuses macros in a noted topic', () => {
        const prompt = initiatePrompt({
            reason: 'follow-up', topic: 'the {{setvar::x::1}} exam', state: { ...state, unanswered: 1 }, now: NOW, timeZone: zone, note: null,
        });
        expect(prompt).toContain("{{char}} has since sent a message {{user}} hasn't answered.");
        expect(prompt).toContain('the {\u200B{setvar::x::1}} exam');
    });
});

describe('parseInitiateAnswer', () => {
    it.each(['NO_MESSAGE', ' no_message. ', '**NO MESSAGE**', '<think>hmm</think>NO_MESSAGE', 'NO_MESSAGE\n\n(it is too early)', '', '<think>only thoughts'])(
        'reads %j as a no',
        (raw) => {
            expect(parseInitiateAnswer(raw)).toEqual({ send: false });
        },
    );

    it('passes a message through, without reasoning', () => {
        expect(parseInitiateAnswer('<think>she has an exam</think>\nmorning! big day today?')).toEqual({
            send: true,
            text: 'morning! big day today?',
        });
    });
});

describe('follow-ups', () => {
    const parse = (raw: string) => parseFollowUps(raw, { now: NOW, timeZone: zone, newId: idSequence('f') });

    it('asks for the list in local time, including what is already noted', () => {
        const prompt = reflectPrompt({ followUps: [{ id: 'a', at: NOW + 24 * HOUR, topic: 'the exam', attempts: 0 }], now: NOW, timeZone: zone });
        expect(prompt).toContain('2026-07-15 08:40 | the exam');
        expect(prompt).toContain('YYYY-MM-DD HH:MM | what to ask about');
    });

    it('reads dated lines in the contact\u2019s time zone', () => {
        expect(parse('Sure:\n- 2026-07-16 18:00 | how the **exam** went.\n2026-07-20 09:30 | the trip to Leeds')).toEqual([
            { id: 'f-1', at: Date.parse('2026-07-16T17:00:00Z'), topic: 'how the exam went', attempts: 0 },
            { id: 'f-2', at: Date.parse('2026-07-20T08:30:00Z'), topic: 'the trip to Leeds', attempts: 0 },
        ]);
    });

    it('drops lines in the past, too far off or beyond three, and tells "none" from nonsense', () => {
        expect(parse('2026-07-14 08:45 | now\n2025-01-01 10:00 | old\n2027-07-14 10:00 | next year\n2026-13-40 10:00 | bad')).toEqual([]);
        expect(parse(['15', '16', '17', '18'].map((d) => `2026-07-${d} 12:00 | thing ${d}`).join('\n'))?.length).toBe(3);
        expect(parse('NONE')).toEqual([]);
        expect(parse('None.')).toEqual([]);
        expect(parse("I'd love to chat about that!")).toBeNull();
    });
});

describe('describeDuration', () => {
    it.each([[30_000, '1 minute'], [40 * 60_000, '40 minutes'], [HOUR, '1 hour'], [30 * HOUR, '30 hours'], [72 * HOUR, '3 days']])(
        '%d ms is %s',
        (ms, text) => {
            expect(describeDuration(ms)).toBe(text);
        },
    );
});
