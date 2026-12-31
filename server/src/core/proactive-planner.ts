import type { ReplyAddress } from '../transport/types.js';
import { type Rng, sampleRange } from './random.js';
import { fromLocal, toLocal } from './zoned-time.js';

/**
 * Decides when a character may text a contact first. Pure: state in, state out, with the clock
 * and randomness supplied by the caller.
 *
 * Three kinds of moment can trigger a check: a follow-up on something the contact mentioned,
 * a good morning or good night, and a check-in after a quiet spell. A check only asks the
 * character whether it would text; it may well say no.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A conversation counts as under way until this long after its last message. */
export const ACTIVE_FOR_MS = HOUR;
/** A conversation is looked over for follow-ups once it has been quiet this long. */
export const REFLECT_AFTER_MS = 30 * MINUTE;
/** A daily moment missed by more than this (e.g. the server was off) is skipped. */
const DAILY_LATE_MS = 90 * MINUTE;
/** A check-in overdue by more than this is planned afresh rather than sent the moment we notice. */
const CHECK_IN_LATE_MS = 2 * HOUR;
/** A follow-up that couldn't be asked within this long has gone stale. */
const FOLLOW_UP_EXPIRES_MS = 36 * HOUR;
const MAX_FOLLOW_UP_ATTEMPTS = 3;
const MAX_REFLECT_ATTEMPTS = 2;

export interface FollowUp {
    readonly id: string;
    readonly at: number;
    readonly topic: string;
    readonly attempts: number;
}

export interface ContactState {
    /** Where the contact last wrote from. Null until they've messaged, so nobody is texted cold. */
    readonly replyTo: ReplyAddress | null;
    readonly lastInboundAt: number | null;
    /** Last message in either direction. */
    readonly lastActivityAt: number | null;
    /** Messages the character started that the contact hasn't answered. */
    readonly unanswered: number;
    /** When the character texted first, for the daily cap. */
    readonly sent: readonly number[];
    readonly checkInAt: number | null;
    /** Today's good morning and good night, in the contact's own date. Null = done or skipped. */
    readonly daily: { readonly date: string; readonly morningAt: number | null; readonly eveningAt: number | null } | null;
    readonly followUps: readonly FollowUp[];
    /** When to look the conversation over for follow-ups. Null = nothing new to look at. */
    readonly reflectAt: number | null;
    readonly reflectAttempts: number;
}

export const EMPTY_STATE: ContactState = {
    replyTo: null,
    lastInboundAt: null,
    lastActivityAt: null,
    unanswered: 0,
    sent: [],
    checkInAt: null,
    daily: null,
    followUps: [],
    reflectAt: null,
    reflectAttempts: 0,
};

export interface Rules {
    readonly checkIns: boolean;
    readonly dailyMoments: boolean;
    readonly followUps: boolean;
    readonly maxPerDay: number;
    readonly minGapMs: number;
    readonly stopAfterUnanswered: number;
    /** Minutes after midnight, local. Equal values mean no quiet hours. */
    readonly quietStart: number;
    readonly quietEnd: number;
    readonly checkInAfterMs: { readonly min: number; readonly max: number };
    /** Chance that a given good morning or good night is considered at all, so it isn't clockwork. */
    readonly dailyChance: number;
    readonly timeZone: string;
}

export type InitiateReason = 'follow-up' | 'morning' | 'evening' | 'check-in';

export type Job =
    | { readonly kind: 'initiate'; readonly reason: InitiateReason; readonly followUp?: FollowUp }
    | { readonly kind: 'reflect' };

export type Block = 'never-messaged' | 'unanswered' | 'conversation-active' | 'quiet-hours' | 'daily-cap' | 'too-soon';

export function inQuietHours(at: number, rules: Pick<Rules, 'quietStart' | 'quietEnd' | 'timeZone'>): boolean {
    const { quietStart: start, quietEnd: end } = rules;
    if (start === end) return false;
    const minute = toLocal(at, rules.timeZone).minuteOfDay;
    return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Move a time out of quiet hours, to a loosely varied moment after they end. */
export function avoidQuietHours(at: number, rules: Rules, rng: Rng): number {
    if (!inQuietHours(at, rules)) return at;
    const local = toLocal(at, rules.timeZone);
    const endsTomorrow = local.minuteOfDay >= rules.quietEnd;
    const end = fromLocal({ ...local, day: local.day + (endsTomorrow ? 1 : 0), minuteOfDay: rules.quietEnd }, rules.timeZone);
    return end + sampleRange({ min: 10 * MINUTE, max: 100 * MINUTE }, rng);
}

export function sentToday(state: ContactState, rules: Pick<Rules, 'timeZone'>, now: number): number {
    const today = toLocal(now, rules.timeZone).dateKey;
    return state.sent.filter((at) => toLocal(at, rules.timeZone).dateKey === today).length;
}

/** Why the character may not text first right now, or null if it may. */
export function blockedBy(state: ContactState, rules: Rules, now: number): Block | null {
    if (!state.replyTo || state.lastInboundAt === null) return 'never-messaged';
    if (state.unanswered >= rules.stopAfterUnanswered) return 'unanswered';
    if (state.lastActivityAt !== null && now - state.lastActivityAt < ACTIVE_FOR_MS) return 'conversation-active';
    if (inQuietHours(now, rules)) return 'quiet-hours';
    if (sentToday(state, rules, now) >= rules.maxPerDay) return 'daily-cap';
    const lastSent = state.sent.at(-1);
    if (lastSent !== undefined && now - lastSent < rules.minGapMs) return 'too-soon';
    return null;
}

// ---- what happened ----

export function onInbound(state: ContactState, replyTo: ReplyAddress, rules: Rules, now: number, rng: Rng): ContactState {
    return {
        ...state,
        replyTo,
        lastInboundAt: now,
        lastActivityAt: now,
        unanswered: 0,
        checkInAt: planCheckIn(rules, now, rng),
        reflectAt: now + REFLECT_AFTER_MS,
        reflectAttempts: 0,
    };
}

/** The character answered the contact. */
export function onReplied(state: ContactState, rules: Rules, now: number, rng: Rng): ContactState {
    return {
        ...state,
        lastActivityAt: now,
        checkInAt: planCheckIn(rules, now, rng),
        reflectAt: state.reflectAt === null ? null : now + REFLECT_AFTER_MS,
    };
}

/** The character texted first. */
export function onSent(state: ContactState, job: Job, rules: Rules, now: number, rng: Rng): ContactState {
    return {
        ...finishMoment(state, job),
        lastActivityAt: now,
        unanswered: state.unanswered + 1,
        sent: [...state.sent, now],
        checkInAt: planCheckIn(rules, now, rng),
    };
}

/** The character was asked and chose not to text. */
export function onDeclined(state: ContactState, job: Job, rules: Rules, now: number, rng: Rng): ContactState {
    const next = finishMoment(state, job);
    if (job.kind !== 'initiate' || job.reason !== 'check-in') return next;
    return { ...next, checkInAt: later(now, { min: 6 * HOUR, max: 14 * HOUR }, rules, rng) };
}

/** The check couldn't be completed, e.g. the AI wasn't reachable. */
export function onFailed(state: ContactState, job: Job, rules: Rules, now: number, rng: Rng): ContactState {
    if (job.kind === 'reflect') {
        const attempts = state.reflectAttempts + 1;
        return attempts >= MAX_REFLECT_ATTEMPTS
            ? { ...state, reflectAt: null, reflectAttempts: 0 }
            : { ...state, reflectAt: now + REFLECT_AFTER_MS, reflectAttempts: attempts };
    }
    if (job.reason === 'check-in') return { ...state, checkInAt: later(now, { min: 2 * HOUR, max: 4 * HOUR }, rules, rng) };
    const failed = job.followUp;
    if (!failed) return finishMoment(state, job);
    return {
        ...state,
        followUps: state.followUps.flatMap((f) => {
            if (f.id !== failed.id) return [f];
            if (f.attempts + 1 >= MAX_FOLLOW_UP_ATTEMPTS) return [];
            return [{ ...f, attempts: f.attempts + 1, at: later(now, { min: 15 * MINUTE, max: 30 * MINUTE }, rules, rng) }];
        }),
    };
}

/** The conversation was looked over. `followUps` replaces the list; null keeps the old one. */
export function onReflected(state: ContactState, followUps: readonly FollowUp[] | null, rules: Rules, rng: Rng): ContactState {
    return {
        ...state,
        reflectAt: null,
        reflectAttempts: 0,
        followUps: followUps ? followUps.map((f) => ({ ...f, at: avoidQuietHours(f.at, rules, rng) })) : state.followUps,
    };
}

// ---- what to do now ----

/** The next check due for this contact, if any, with times re-planned where a limit got in the way. */
export function decide(before: ContactState, rules: Rules, now: number, rng: Rng): { state: ContactState; job: Job | null } {
    let state = planDay(prune(before, now), rules, now, rng);
    if (!state.replyTo || state.lastInboundAt === null) return { state, job: null };

    if (rules.followUps && state.reflectAt !== null && state.reflectAt <= now) return { state, job: { kind: 'reflect' } };

    const block = blockedBy(state, rules, now);

    if (rules.followUps) {
        const due = state.followUps.filter((f) => f.at <= now).sort((a, b) => a.at - b.at)[0];
        if (due) {
            if (!block) return { state, job: { kind: 'initiate', reason: 'follow-up', followUp: due } };
            state = postponeFollowUp(state, due, block, rules, now, rng);
        }
    }

    // Leave room under the daily cap for follow-ups still to come today: they matter most.
    const spare = rules.maxPerDay - sentToday(state, rules, now) - followUpsToday(state, rules, now) > 0;

    if (rules.dailyMoments && state.daily) {
        const mayText = (at: number): boolean => !block && spare && now - at <= DAILY_LATE_MS;
        const { morningAt, eveningAt } = state.daily;
        if (morningAt !== null && morningAt <= now) {
            if (mayText(morningAt)) return { state, job: { kind: 'initiate', reason: 'morning' } };
            state = { ...state, daily: { ...state.daily, morningAt: null } };
        }
        if (eveningAt !== null && eveningAt <= now) {
            if (mayText(eveningAt)) return { state, job: { kind: 'initiate', reason: 'evening' } };
            state = { ...state, daily: { date: state.daily?.date ?? '', morningAt: null, eveningAt: null } };
        }
    }

    if (rules.checkIns && state.checkInAt !== null && state.checkInAt <= now && block !== 'unanswered') {
        if (now - state.checkInAt > CHECK_IN_LATE_MS) {
            state = { ...state, checkInAt: later(now, { min: 30 * MINUTE, max: 3 * HOUR }, rules, rng) };
        } else if (!block && spare) {
            return { state, job: { kind: 'initiate', reason: 'check-in' } };
        } else {
            state = { ...state, checkInAt: later(now, { min: 2 * HOUR, max: 5 * HOUR }, rules, rng) };
        }
    }
    return { state, job: null };
}

// ---- helpers ----

function later(now: number, range: { min: number; max: number }, rules: Rules, rng: Rng): number {
    return avoidQuietHours(now + sampleRange(range, rng), rules, rng);
}

function planCheckIn(rules: Rules, now: number, rng: Rng): number {
    return later(now, rules.checkInAfterMs, rules, rng);
}

/** The follow-up or daily moment behind this job is over, whatever came of it. */
function finishMoment(state: ContactState, job: Job): ContactState {
    if (job.kind !== 'initiate') return state;
    const { reason, followUp } = job;
    if (followUp) return { ...state, followUps: state.followUps.filter((f) => f.id !== followUp.id) };
    if (reason === 'morning' && state.daily) return { ...state, daily: { ...state.daily, morningAt: null } };
    if (reason === 'evening' && state.daily) return { ...state, daily: { ...state.daily, eveningAt: null } };
    return state;
}

function postponeFollowUp(state: ContactState, due: FollowUp, block: Block, rules: Rules, now: number, rng: Rng): ContactState {
    const wait = sampleRange({ min: 5 * MINUTE, max: 30 * MINUTE }, rng);
    let at: number;
    switch (block) {
        case 'conversation-active':
            at = (state.lastActivityAt ?? now) + ACTIVE_FOR_MS + wait;
            break;
        case 'too-soon':
            at = (state.sent.at(-1) ?? now) + rules.minGapMs + wait;
            break;
        case 'daily-cap': {
            const local = toLocal(now, rules.timeZone);
            at = fromLocal({ ...local, day: local.day + 1, minuteOfDay: 0 }, rules.timeZone) + wait;
            break;
        }
        case 'quiet-hours':
            at = now;
            break;
        default:
            // Waiting for the contact to write. It expires if they never do.
            return state;
    }
    const planned = avoidQuietHours(at, rules, rng);
    return { ...state, followUps: state.followUps.map((f) => (f.id === due.id ? { ...f, at: planned } : f)) };
}

function followUpsToday(state: ContactState, rules: Rules, now: number): number {
    if (!rules.followUps) return 0;
    const today = toLocal(now, rules.timeZone).dateKey;
    return state.followUps.filter((f) => toLocal(f.at, rules.timeZone).dateKey === today).length;
}

function prune(state: ContactState, now: number): ContactState {
    return {
        ...state,
        sent: state.sent.filter((at) => now - at < 2 * DAY),
        followUps: state.followUps.filter((f) => now - f.at < FOLLOW_UP_EXPIRES_MS),
    };
}

/** Pick today's good morning and good night, just inside the waking hours. */
function planDay(state: ContactState, rules: Rules, now: number, rng: Rng): ContactState {
    const local = toLocal(now, rules.timeZone);
    if (state.daily?.date === local.dateKey) return state;
    const quiet = rules.quietStart !== rules.quietEnd;
    const wake = quiet ? rules.quietEnd : 8 * 60;
    const sleep = quiet ? rules.quietStart : 22 * 60;
    const pick = (from: number, to: number): number | null => {
        const chosen = rng() < rules.dailyChance;
        const minuteOfDay = sampleRange({ min: from, max: to }, rng);
        const at = fromLocal({ ...local, minuteOfDay }, rules.timeZone);
        return chosen && at > now && !inQuietHours(at, rules) ? at : null;
    };
    return { ...state, daily: { date: local.dateKey, morningAt: pick(wake + 5, wake + 100), eveningAt: pick(sleep - 75, sleep - 10) } };
}
