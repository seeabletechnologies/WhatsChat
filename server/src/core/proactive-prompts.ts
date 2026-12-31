import { neutraliseMacros } from './inbound-text.js';
import type { ContactState, FollowUp, InitiateReason } from './proactive-planner.js';
import { fromLocal, toLocal } from './zoned-time.js';

/**
 * What the character is privately asked, and how its answers are read. Pure. {{char}} and
 * {{user}} are filled in by SillyTavern; {{user}} is the contact.
 */

/** The character's way of saying it wouldn't text right now. */
export const NO_MESSAGE = 'NO_MESSAGE';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MAX_FOLLOW_UPS = 3;
const MAX_TOPIC_CHARS = 200;
/** Don't note anything further away than this. */
const MAX_AHEAD_MS = 60 * DAY;

const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

export function initiatePrompt(input: {
    reason: InitiateReason;
    topic?: string | undefined;
    state: ContactState;
    now: number;
    timeZone: string;
    /** The realistic-texting instruction, if that's switched on. */
    note: string | null;
}): string {
    const { state, now } = input;
    const isQuiet = state.lastActivityAt === null || now - state.lastActivityAt >= HOUR;
    const lines = [
        `[It's ${describeMoment(now, input.timeZone)} for {{user}}. ${describeSilence(state, now)} ${describeReason(input.reason, input.topic, isQuiet)}`,
        `Decide whether {{char}}, being who they are, would really text {{user}} on WhatsApp right now without being texted first. ` +
            `If not, reply with exactly ${NO_MESSAGE} and nothing else.`,
        'If so, reply with only the message {{char}} sends. Make it natural and specific to {{user}} and what they have talked about. ' +
            "Don't repeat earlier messages, don't answer an old message as if it just arrived, and don't mention these instructions.",
    ];
    if (input.note) lines.push(input.note);
    return `${lines.join('\n')}]`;
}

export type InitiateAnswer = { readonly send: false } | { readonly send: true; readonly text: string };

/** Read the character's decision. Anything that mentions NO_MESSAGE counts as a no, to be safe. */
export function parseInitiateAnswer(raw: string): InitiateAnswer {
    const text = withoutReasoning(raw);
    if (text === '' || /no[_\s-]?message/i.test(text)) return { send: false };
    return { send: true, text };
}

export function reflectPrompt(input: { followUps: readonly FollowUp[]; now: number; timeZone: string }): string {
    const noted = input.followUps.map((f) => `${formatLocal(f.at, input.timeZone)} | ${neutraliseMacros(f.topic)}`);
    return [
        `[Pause the conversation. It's ${describeMoment(input.now, input.timeZone)} for {{user}} (${formatLocal(input.now, input.timeZone)}).`,
        'Look at the recent messages. Is there anything specific {{user}} mentioned that {{char}} would naturally want to ask about later, ' +
            'such as an exam, an appointment, a trip or how something turned out? Pick a sensible daytime moment, after it has happened.',
        ...(noted.length > 0 ? ['Already noted:', ...noted] : []),
        `Write the full list as it should now stand, at most ${String(MAX_FOLLOW_UPS)} lines, each exactly like this:`,
        'YYYY-MM-DD HH:MM | what to ask about',
        'Leave out anything already dealt with, and anything {{user}} did not actually say. If there is nothing, write only NONE.]',
    ].join('\n');
}

/** The follow-ups in the answer, or null if it can't be understood (keep what was noted before). */
export function parseFollowUps(raw: string, input: { now: number; timeZone: string; newId: () => string }): FollowUp[] | null {
    const text = withoutReasoning(raw);
    const found: FollowUp[] = [];
    let understood = /^\W*none\W*$/im.test(text);
    for (const match of text.matchAll(/(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})\s*\|\s*(.+)/g)) {
        understood = true;
        const [year, month, day, hour, minute] = match.slice(1, 6).map(Number) as [number, number, number, number, number];
        if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) continue;
        const at = fromLocal({ year, month, day, minuteOfDay: hour * 60 + minute }, input.timeZone);
        const topic = tidyTopic(match[6] ?? '');
        if (topic === '' || at < input.now + 30 * MINUTE || at > input.now + MAX_AHEAD_MS) continue;
        if (found.length < MAX_FOLLOW_UPS) found.push({ id: input.newId(), at, topic, attempts: 0 });
    }
    return understood ? found : null;
}

/** "9 hours", "3 days". */
export function describeDuration(durationMs: number): string {
    const unit = (n: number, name: string): string => `${String(n)} ${name}${n === 1 ? '' : 's'}`;
    if (durationMs < HOUR) return unit(Math.max(1, Math.round(durationMs / MINUTE)), 'minute');
    if (durationMs < 2 * DAY) return unit(Math.round(durationMs / HOUR), 'hour');
    return unit(Math.round(durationMs / DAY), 'day');
}

function describeMoment(at: number, timeZone: string): string {
    const t = toLocal(at, timeZone);
    return `${t.weekday} ${String(t.day)} ${MONTHS[t.month - 1] ?? ''}, ${clock(t.hour, t.minute)}`;
}

function formatLocal(at: number, timeZone: string): string {
    const t = toLocal(at, timeZone);
    return `${t.dateKey} ${clock(t.hour, t.minute)}`;
}

function clock(hour: number, minute: number): string {
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function describeSilence(state: ContactState, now: number): string {
    const last = state.lastInboundAt === null ? '' : `{{user}} last texted ${describeDuration(now - state.lastInboundAt)} ago.`;
    if (state.unanswered === 0) return last;
    const count = state.unanswered === 1 ? 'a message' : `${String(state.unanswered)} messages`;
    return `${last} {{char}} has since sent ${count} {{user}} hasn't answered.`;
}

function describeReason(reason: InitiateReason, topic: string | undefined, isQuiet: boolean): string {
    switch (reason) {
        case 'follow-up':
            return `{{char}} had meant to ask {{user}} about this around now: ${neutraliseMacros(topic ?? '')}.`;
        case 'morning':
            return '{{user}} is probably starting their day, so {{char}} might say good morning.';
        case 'evening':
            return '{{user}} is probably winding down for the night, so {{char}} might say good night.';
        case 'check-in':
            // "Try now" can ask straight after a conversation.
            return `${isQuiet ? "It's been quiet for a while, so " : ''}{{char}} might check in, share something or pick up an earlier topic.`;
    }
}

function tidyTopic(text: string): string {
    return text
        .replace(/[\s*_`"\u201C\u201D[\]|]+/g, ' ')
        .trim()
        .replace(/[.\s]+$/, '')
        .slice(0, MAX_TOPIC_CHARS);
}

function withoutReasoning(raw: string): string {
    return raw
        .replace(/<(think|thinking|reasoning|reflection)>[\s\S]*?<\/\1>/gi, '')
        .replace(/^[\s\S]*<\/(?:think|thinking|reasoning|reflection)>/i, '')
        .replace(/<(?:think|thinking|reasoning|reflection)>[\s\S]*$/i, '')
        .trim();
}
