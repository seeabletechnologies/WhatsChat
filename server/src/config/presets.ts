import type { Pacing, PresetName } from './schema.js';

/** Realistic-text presets confirmed in PLAN.md section 3. All durations are milliseconds. */
export const PRESETS: Readonly<Record<PresetName, Readonly<Pacing>>> = {
    off: {
        readDelayMs: { min: 0, max: 0 },
        thinkMs: { min: 0, max: 0 },
        typingCharsPerSec: 100,
        typingMinMs: 0,
        typingMaxMs: 0,
        typingJitter: 0,
        bubbleGapMs: { min: 0, max: 0 },
        split: false,
        showTyping: false,
    },
    /** While the chat is open. autoPacing() slows it down the longer the character has been away. */
    auto: {
        readDelayMs: { min: 500, max: 2_000 },
        thinkMs: { min: 0, max: 2_000 },
        typingCharsPerSec: 6,
        typingMinMs: 1_500,
        typingMaxMs: 25_000,
        typingJitter: 0.2,
        bubbleGapMs: { min: 800, max: 2_500 },
        split: true,
        showTyping: true,
    },
    quick: {
        readDelayMs: { min: 2_000, max: 8_000 },
        thinkMs: { min: 1_000, max: 3_000 },
        typingCharsPerSec: 7,
        typingMinMs: 1_500,
        typingMaxMs: 25_000,
        typingJitter: 0.2,
        bubbleGapMs: { min: 600, max: 1_500 },
        split: true,
        showTyping: true,
    },
    natural: {
        readDelayMs: { min: 5_000, max: 40_000 },
        thinkMs: { min: 2_000, max: 6_000 },
        typingCharsPerSec: 4.5,
        typingMinMs: 1_500,
        typingMaxMs: 25_000,
        typingJitter: 0.2,
        bubbleGapMs: { min: 1_200, max: 3_500 },
        split: true,
        showTyping: true,
    },
    busy: {
        readDelayMs: { min: 60_000, max: 480_000 },
        thinkMs: { min: 5_000, max: 20_000 },
        typingCharsPerSec: 3.5,
        typingMinMs: 1_500,
        typingMaxMs: 25_000,
        typingJitter: 0.2,
        bubbleGapMs: { min: 2_000, max: 6_000 },
        split: true,
        showTyping: true,
    },
};

/** "Auto" acts as if the chat is still open for this long after the character last looked at it. */
const OPEN_FOR_MS = 3 * 60_000;
/** After this long, the phone has been put away. In between it's a bit of both. */
const AWAY_AFTER_MS = 30 * 60_000;
/** With the phone away, a reply arrives roughly half a minute to two minutes after the message. */
const AWAY: Pick<Pacing, 'readDelayMs' | 'thinkMs'> = {
    readDelayMs: { min: 25_000, max: 95_000 },
    thinkMs: { min: 2_000, max: 6_000 },
};

export function isChatOpen(awayMs: number): boolean {
    return awayMs <= OPEN_FOR_MS;
}

/** The "auto" style's pacing when the character last looked at the chat `awayMs` ago. */
export function autoPacing(awayMs: number): Pacing {
    const open = PRESETS.auto;
    const share = Math.min(1, Math.max(0, (awayMs - OPEN_FOR_MS) / (AWAY_AFTER_MS - OPEN_FOR_MS)));
    const blend = (from: number, to: number): number => Math.round(from + (to - from) * share);
    const range = (key: keyof typeof AWAY): { min: number; max: number } => ({
        min: blend(open[key].min, AWAY[key].min),
        max: blend(open[key].max, AWAY[key].max),
    });
    return { ...open, readDelayMs: range('readDelayMs'), thinkMs: range('thinkMs') };
}
