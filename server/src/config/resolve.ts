import type { Rules } from '../core/proactive-planner.js';
import { parseClock, serverTimeZone } from '../core/zoned-time.js';
import { autoPacing, PRESETS } from './presets.js';
import type { Config, ContactConfig, Pacing, PresetName } from './schema.js';

export function effectivePreset(config: Config, contact: ContactConfig | undefined): PresetName {
    return contact?.preset ?? config.realistic.preset;
}

/**
 * Pacing for a contact: its preset (or the global one), then global overrides, then the
 * contact's own overrides. The "off" preset ignores overrides, because off means off.
 * `awayMs` is how long ago the character last looked at the chat; only "auto" uses it.
 */
export function resolvePacing(config: Config, contact: ContactConfig | undefined, awayMs = 0): Pacing {
    const preset = effectivePreset(config, contact);
    const base = preset === 'auto' ? autoPacing(awayMs) : PRESETS[preset];
    if (preset === 'off') return { ...base };

    const merged: Pacing = { ...base, ...definedOnly(config.realistic.overrides), ...definedOnly(contact?.overrides) };
    // Overrides are validated individually, so a layered min/max pair can still end up inverted.
    return {
        ...merged,
        readDelayMs: ordered(merged.readDelayMs),
        thinkMs: ordered(merged.thinkMs),
        bubbleGapMs: ordered(merged.bubbleGapMs),
        typingMinMs: Math.min(merged.typingMinMs, merged.typingMaxMs),
        typingMaxMs: Math.max(merged.typingMinMs, merged.typingMaxMs),
    };
}

/** The realistic-text system note to inject, or null if none should be injected. */
export function resolveNote(config: Config, contact: ContactConfig | undefined): string | null {
    if (!config.realistic.injectNote) return null;
    if (effectivePreset(config, contact) === 'off') return null;
    const note = config.realistic.note.trim();
    return note === '' ? null : note;
}

/** Limits on the character texting this contact first, in the contact's own time zone. */
export function resolveRules(config: Config, contact: ContactConfig): Rules {
    const { quietStart, quietEnd, ...limits } = config.proactive;
    return {
        ...limits,
        quietStart: parseClock(quietStart) ?? 0,
        quietEnd: parseClock(quietEnd) ?? 0,
        timeZone: resolveTimeZone(config, contact),
    };
}

/** The contact's own time zone. */
export function resolveTimeZone(config: Config, contact: ContactConfig): string {
    return contact.timeZone || config.proactive.timeZone || serverTimeZone();
}

/** Drop keys whose value is undefined, so spreading can't overwrite a preset value with undefined. */
function definedOnly<T extends object>(value: T | undefined): { [K in keyof T]?: Exclude<T[K], undefined> } {
    const result: { [K in keyof T]?: Exclude<T[K], undefined> } = {};
    if (!value) return result;
    for (const key of Object.keys(value) as (keyof T)[]) {
        const entry = value[key];
        if (entry !== undefined) result[key] = entry as Exclude<T[keyof T], undefined>;
    }
    return result;
}

function ordered(range: { min: number; max: number }): { min: number; max: number } {
    return range.min <= range.max ? range : { min: range.max, max: range.min };
}
