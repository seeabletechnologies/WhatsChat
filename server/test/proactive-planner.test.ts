import { describe, expect, it } from 'vitest';
import {
    ACTIVE_FOR_MS,
    avoidQuietHours,
    blockedBy,
    type ContactState,
    decide,
    EMPTY_STATE,
    type FollowUp,
    inQuietHours,
    type Job,
    onDeclined,
    onFailed,
    onInbound,
    onReflected,
    onReplied,
    onSent,
    type Rules,
    sentToday,
} from '../src/core/proactive-planner.js';
import { createRng } from '../src/core/random.js';
import { toLocal } from '../src/core/zoned-time.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (iso: string): number => Date.parse(iso);
const NOON = at('2026-11-10T12:00:00Z');
const FROM = { transport: 'fake', id: 'alice' };

const RULES: Rules = {
    checkIns: true,
    dailyMoments: true,
    followUps: true,
    maxPerDay: 2,
    minGapMs: 3 * HOUR,
    stopAfterUnanswered: 2,
    quietStart: 22 * 60,
    quietEnd: 8 * 60,
    checkInAfterMs: { min: 8 * HOUR, max: 24 * HOUR },
    dailyChance: 0,
    timeZone: 'Europe/London',
};

/** A contact who last wrote five hours before noon, with nothing planned. */
function state(overrides: Partial<ContactState> = {}): ContactState {
    return { ...EMPTY_STATE, replyTo: FROM, lastInboundAt: NOON - 5 * HOUR, lastActivityAt: NOON - 5 * HOUR, ...overrides };
}

const followUp = (id: string, when: number): FollowUp => ({ id, at: when, topic: 'the exam', attempts: 0 });
const rng = () => createRng(5);

describe('quiet hours', () => {
    it.each([
        ['2026-11-10T21:59:00Z', false],
        ['2026-11-10T22:00:00Z', true],
        ['2026-11-11T03:00:00Z', true],
        ['2026-11-11T08:00:00Z', false],
        ['2026-07-10T21:30:00Z', true], // 22:30 in London in summer
    ])('at %s: %s', (iso, quiet) => {
        expect(inQuietHours(at(iso), RULES)).toBe(quiet);
    });

    it('supports quiet hours within one day, and none at all', () => {
        const siesta = { ...RULES, quietStart: 13 * 60, quietEnd: 15 * 60 };
        expect(inQuietHours(at('2026-11-10T14:00:00Z'), siesta)).toBe(true);
        expect(inQuietHours(at('2026-11-10T23:00:00Z'), siesta)).toBe(false);
        expect(inQuietHours(at('2026-11-10T03:00:00Z'), { ...RULES, quietStart: 0, quietEnd: 0 })).toBe(false);
    });

    it('moves a time to a varied moment the next waking morning', () => {
        for (const iso of ['2026-11-10T23:30:00Z', '2026-11-11T04:00:00Z']) {
            const moved = toLocal(avoidQuietHours(at(iso), RULES, rng()), RULES.timeZone);
            expect(moved.dateKey).toBe('2026-11-11');
            expect(moved.minuteOfDay).toBeGreaterThanOrEqual(8 * 60 + 10);
            expect(moved.minuteOfDay).toBeLessThanOrEqual(8 * 60 + 100);
        }
        expect(avoidQuietHours(NOON, RULES, rng())).toBe(NOON);
    });
});

describe('blockedBy', () => {
    it.each([
        [EMPTY_STATE, NOON, 'never-messaged'],
        [state({ unanswered: 2 }), NOON, 'unanswered'],
        [state({ lastActivityAt: NOON - 10 * MINUTE }), NOON, 'conversation-active'],
        [state(), at('2026-11-10T23:00:00Z'), 'quiet-hours'],
        [state({ sent: [NOON - 8 * HOUR, NOON - 4 * HOUR] }), NOON, 'daily-cap'],
        [state({ sent: [NOON - 2 * HOUR] }), NOON, 'too-soon'],
        [state({ sent: [NOON - 20 * HOUR, NOON - 16 * HOUR] }), NOON, null], // yesterday's don't count
        [state(), NOON, null],
    ])('case %#', (s, now, expected) => {
        expect(blockedBy(s, RULES, now)).toBe(expected);
    });
});

describe('decide', () => {
    it('never does anything for someone who has not messaged', () => {
        const fresh = { ...EMPTY_STATE, checkInAt: NOON - 1, followUps: [followUp('a', NOON - 1)], reflectAt: NOON - 1 };
        expect(decide(fresh, RULES, NOON, rng()).job).toBeNull();
    });

    it('puts follow-ups first, earliest first', () => {
        const s = state({ checkInAt: NOON - 1, followUps: [followUp('b', NOON - 1), followUp('a', NOON - 2)] });
        expect(decide(s, RULES, NOON, rng()).job).toMatchObject({ reason: 'follow-up', followUp: { id: 'a' } });
    });

    it('looks a finished conversation over for follow-ups, even at night', () => {
        const night = at('2026-11-10T23:30:00Z');
        const s = state({ lastActivityAt: night - 31 * MINUTE, reflectAt: night - MINUTE });
        expect(decide(s, RULES, night, rng()).job).toEqual({ kind: 'reflect' });
        expect(decide(s, { ...RULES, followUps: false }, night, rng()).job).toBeNull();
    });

    it('postpones a follow-up that a limit blocks, to when the limit has passed', () => {
        const run = (s: ContactState, now: number): { job: Job | null; at: number } => {
            const result = decide(s, RULES, now, rng());
            return { job: result.job, at: result.state.followUps[0]?.at ?? 0 };
        };
        const active = run(state({ lastActivityAt: NOON - 10 * MINUTE, followUps: [followUp('a', NOON - 1)] }), NOON);
        expect(active.job).toBeNull();
        expect(active.at).toBeGreaterThan(NOON - 10 * MINUTE + ACTIVE_FOR_MS);

        const capped = run(state({ sent: [NOON - 4 * HOUR, NOON - 3.5 * HOUR], followUps: [followUp('a', NOON - 1)] }), NOON);
        expect(toLocal(capped.at, RULES.timeZone)).toMatchObject({ dateKey: '2026-11-11' });
        expect(inQuietHours(capped.at, RULES)).toBe(false);

        const ignored = run(state({ unanswered: 2, followUps: [followUp('a', NOON - 1)] }), NOON);
        expect(ignored).toEqual({ job: null, at: NOON - 1 });
    });

    it('forgets a follow-up nobody could be asked about for a day and a half', () => {
        const s = state({ unanswered: 2, followUps: [followUp('a', NOON - 37 * HOUR)] });
        expect(decide(s, RULES, NOON, rng()).state.followUps).toEqual([]);
    });

    it('keeps room under the daily cap for follow-ups later today', () => {
        const s = state({ sent: [NOON - 4 * HOUR], checkInAt: NOON - 1, followUps: [followUp('a', NOON + 4 * HOUR)] });
        expect(decide(s, RULES, NOON, rng()).job).toBeNull();
        expect(decide({ ...s, followUps: [] }, RULES, NOON, rng()).job).toMatchObject({ reason: 'check-in' });
    });

    it('checks in when due, but re-plans one that is long overdue (e.g. the server was off)', () => {
        expect(decide(state({ checkInAt: NOON - MINUTE }), RULES, NOON, rng()).job).toMatchObject({ reason: 'check-in' });
        const late = decide(state({ checkInAt: NOON - 10 * HOUR }), RULES, NOON, rng());
        expect(late.job).toBeNull();
        expect(late.state.checkInAt).toBeGreaterThan(NOON);
    });

    it('plans good morning and good night just inside waking hours, once a day', () => {
        const early = at('2026-11-10T06:00:00Z');
        const always = { ...RULES, dailyChance: 1 };
        const planned = decide(state(), always, early, rng()).state;
        const morning = toLocal(planned.daily?.morningAt ?? 0, RULES.timeZone);
        const evening = toLocal(planned.daily?.eveningAt ?? 0, RULES.timeZone);
        expect(morning.minuteOfDay).toBeGreaterThan(8 * 60);
        expect(morning.minuteOfDay).toBeLessThan(10 * 60);
        expect(evening.minuteOfDay).toBeGreaterThan(20 * 60);
        expect(evening.minuteOfDay).toBeLessThan(22 * 60);

        const due = (planned.daily?.morningAt ?? 0) + MINUTE;
        const result = decide(planned, always, due, rng());
        expect(result.job).toEqual({ kind: 'initiate', reason: 'morning' });
        const after = onSent(result.state, { kind: 'initiate', reason: 'morning' }, always, due, rng());
        expect(decide(after, always, due + MINUTE, rng()).job).toBeNull();
        expect(decide(state(), RULES, early, rng()).state.daily).toMatchObject({ morningAt: null, eveningAt: null });
    });
});

describe('what happened', () => {
    it('a message from the contact clears the ignored count and plans a check-in and a look over', () => {
        const s = onInbound(state({ unanswered: 2 }), FROM, RULES, NOON, rng());
        expect(s).toMatchObject({ unanswered: 0, lastInboundAt: NOON, reflectAt: NOON + 30 * MINUTE });
        expect(s.checkInAt).toBeGreaterThanOrEqual(NOON + 8 * HOUR);
        expect(onReplied(s, RULES, NOON + MINUTE, rng()).reflectAt).toBe(NOON + 31 * MINUTE);
    });

    it('declining a check-in waits hours before asking again; other moments are simply over', () => {
        const declined = onDeclined(state(), { kind: 'initiate', reason: 'check-in' }, RULES, NOON, rng());
        expect(declined.checkInAt).toBeGreaterThanOrEqual(NOON + 6 * HOUR);
        const f = followUp('a', NOON);
        expect(onDeclined(state({ followUps: [f] }), { kind: 'initiate', reason: 'follow-up', followUp: f }, RULES, NOON, rng()).followUps).toEqual([]);
    });

    it('retries a failed follow-up twice, and a failed look over once', () => {
        const f = followUp('a', NOON);
        const job: Job = { kind: 'initiate', reason: 'follow-up', followUp: f };
        let s = state({ followUps: [f], reflectAt: NOON });
        s = onFailed(s, job, RULES, NOON, rng());
        expect(s.followUps[0]).toMatchObject({ attempts: 1 });
        s = onFailed(onFailed(s, job, RULES, NOON, rng()), job, RULES, NOON, rng());
        expect(s.followUps).toEqual([]);

        s = onFailed(s, { kind: 'reflect' }, RULES, NOON, rng());
        expect(s.reflectAt).toBe(NOON + 30 * MINUTE);
        expect(onFailed(s, { kind: 'reflect' }, RULES, NOON, rng()).reflectAt).toBeNull();
    });

    it('replaces the follow-ups after a look over, or keeps them if the answer made no sense', () => {
        const old = state({ followUps: [followUp('old', NOON + HOUR)], reflectAt: NOON });
        const night = followUp('new', at('2026-11-12T03:00:00Z'));
        const replaced = onReflected(old, [night], RULES, rng());
        expect(replaced.followUps.map((f) => f.id)).toEqual(['new']);
        expect(inQuietHours(replaced.followUps[0]?.at ?? 0, RULES)).toBe(false);
        expect(onReflected(old, null, RULES, rng())).toMatchObject({ reflectAt: null, followUps: old.followUps });
    });
});

describe('simulated weeks', () => {
    it.each([
        ['Europe/London', 2, 0.02],
        ['America/Los_Angeles', 3, 0.005],
        ['Asia/Kolkata', 1, 0.05],
        ['Europe/London', 2, 0], // never answers after the first message
    ])('no limit is ever broken (%s, up to %d a day)', (timeZone, maxPerDay, chanceOfMessage) => {
        const rules: Rules = { ...RULES, timeZone, maxPerDay, dailyChance: 1 };
        let texted = 0;
        for (let seed = 1; seed <= 6; seed++) {
            const random = createRng(seed);
            // Starts before the October clock change, so that's covered too.
            let now = at('2026-10-15T12:00:00Z');
            let s = onInbound(EMPTY_STATE, FROM, rules, now, random);
            for (let step = 0; step < 21 * 24 * 12; step++) {
                now += 5 * MINUTE;
                if (random() < chanceOfMessage) s = onReplied(onInbound(s, FROM, rules, now, random), rules, now, random);
                if (random() < 0.002) s = { ...s, followUps: [...s.followUps, followUp(String(step), now + random() * 48 * HOUR)] };
                const { state: next, job } = decide(s, rules, now, random);
                s = next;
                if (job?.kind === 'reflect') s = onReflected(s, null, rules, random);
                if (job?.kind !== 'initiate') continue;
                const outcome = random();
                if (outcome < 0.2) s = onDeclined(s, job, rules, now, random);
                else if (outcome < 0.3) s = onFailed(s, job, rules, now, random);
                else {
                    expect(inQuietHours(now, rules)).toBe(false);
                    expect(s.unanswered).toBeLessThan(rules.stopAfterUnanswered);
                    expect(now - (s.lastActivityAt ?? 0)).toBeGreaterThanOrEqual(ACTIVE_FOR_MS);
                    expect(now - (s.sent.at(-1) ?? 0)).toBeGreaterThanOrEqual(rules.minGapMs);
                    s = onSent(s, job, rules, now, random);
                    expect(sentToday(s, rules, now)).toBeLessThanOrEqual(maxPerDay);
                    texted++;
                }
            }
        }
        if (chanceOfMessage === 0) expect(texted).toBe(6 * RULES.stopAfterUnanswered);
        else expect(texted).toBeGreaterThan(20);
    }, 20_000); // a lot of simulated time, so allow for a busy computer
});
