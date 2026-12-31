/**
 * Wall-clock time in a named time zone, using only Intl. Pure. Servers usually run on UTC, so
 * anything about "morning" or "quiet hours" has to be worked out in the contact's own zone.
 */

export interface LocalTime {
    readonly year: number;
    /** 1-12 */
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
    /** "Tuesday" */
    readonly weekday: string;
    /** "2026-10-27", for comparing local dates. */
    readonly dateKey: string;
    readonly minuteOfDay: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
    let cached = formatters.get(timeZone);
    if (!cached) {
        cached = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hourCycle: 'h23',
            weekday: 'long',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        formatters.set(timeZone, cached);
    }
    return cached;
}

export function isValidTimeZone(timeZone: string): boolean {
    try {
        formatter(timeZone);
        return true;
    } catch {
        return false;
    }
}

export function serverTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function parts(epochMs: number, timeZone: string): Record<string, string> {
    return Object.fromEntries(formatter(timeZone).formatToParts(epochMs).map((p) => [p.type, p.value]));
}

export function toLocal(epochMs: number, timeZone: string): LocalTime {
    const p = parts(epochMs, timeZone);
    const [year, month, day] = [p['year'] ?? '', p['month'] ?? '', p['day'] ?? ''];
    const hour = Number(p['hour']);
    const minute = Number(p['minute']);
    return {
        year: Number(year),
        month: Number(month),
        day: Number(day),
        hour,
        minute,
        weekday: p['weekday'] ?? '',
        dateKey: `${year}-${month}-${day}`,
        minuteOfDay: hour * 60 + minute,
    };
}

/** How far the zone is ahead of UTC at that moment, in ms. */
function offsetAt(epochMs: number, timeZone: string): number {
    const p = parts(epochMs, timeZone);
    const asUtc = Date.UTC(
        Number(p['year']),
        Number(p['month']) - 1,
        Number(p['day']),
        Number(p['hour']),
        Number(p['minute']),
        Number(p['second']),
    );
    return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * The moment a wall-clock time happens in a zone. `day` may run past the end of the month and
 * `minuteOfDay` past midnight. A time skipped by a clock change lands just after the change.
 */
export function fromLocal(
    local: { year: number; month: number; day: number; minuteOfDay: number },
    timeZone: string,
): number {
    const asUtc = Date.UTC(local.year, local.month - 1, local.day, 0, local.minuteOfDay);
    const first = asUtc - offsetAt(asUtc, timeZone);
    return asUtc - offsetAt(first, timeZone);
}

/** "22:30" → 1350. Returns null if it isn't a time. */
export function parseClock(text: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return hour < 24 && minute < 60 ? hour * 60 + minute : null;
}
