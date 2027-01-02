// @ts-check
/**
 * Dates and times in the contact's own time zone, and showing the character when each text was
 * sent. Pure. SillyTavern saves when messages are sent but doesn't tell the AI, so without this
 * it can only guess how long ago anything was.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A pause this long is pointed out on the next text. */
const GAP_MS = 30 * MINUTE;
/** Mention how old the contact's last text is once it's this old. */
const OLD_TEXT_MS = 10 * MINUTE;

/** Our own times at the start of a line, for when the character copies them into a reply. */
const STAMP = /^[ \t]*\[(?:[a-z]{3,9},? )?(?:\d{1,2} [a-z]{3,9}(?: \d{4})?,? )?\d{1,2}:\d{2}\b[^\]\n]*\][ \t]*/gim;

/**
 * @typedef {object} LocalTime
 * @property {string} weekday "Friday"
 * @property {number} day
 * @property {string} month "January"
 * @property {number} year
 * @property {string} clock "17:03"
 * @property {number} dayNumber Counts days, for comparing dates
 */

/** @type {Map<string, Intl.DateTimeFormat>} */
const formatters = new Map();

/**
 * @param {number} at
 * @param {string} timeZone
 * @returns {LocalTime}
 */
export function localTime(at, timeZone) {
    let formatter = formatters.get(timeZone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone, hourCycle: 'h23', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
        });
        formatters.set(timeZone, formatter);
    }
    const parts = Object.fromEntries(formatter.formatToParts(at).map((p) => [p.type, p.value]));
    const year = Number(parts['year']);
    const month = parts['month'] ?? '';
    const day = Number(parts['day']);
    return {
        weekday: parts['weekday'] ?? '',
        day,
        month,
        year,
        clock: `${parts['hour'] ?? ''}:${parts['minute'] ?? ''}`,
        dayNumber: Math.round(Date.parse(`${String(day)} ${month} ${String(year)} UTC`) / DAY),
    };
}

/** "Fri 2 Jan 2027". @param {LocalTime} t */
export function shortDate(t) {
    return `${t.weekday.slice(0, 3)} ${String(t.day)} ${t.month.slice(0, 3)} ${String(t.year)}`;
}

/** "Fri 2 Jan 2027, 17:03". @param {number} at @param {string} timeZone */
export function shortDateTime(at, timeZone) {
    const t = localTime(at, timeZone);
    return `${shortDate(t)}, ${t.clock}`;
}

/** "45 minutes", "2 hours 37 minutes", "3 days". @param {number} ms */
export function describeDuration(ms) {
    const unit = (/** @type {number} */ n, /** @type {string} */ name) => `${String(n)} ${name}${n === 1 ? '' : 's'}`;
    const minutes = Math.round(ms / MINUTE);
    if (minutes < 60) return unit(minutes, 'minute');
    if (ms < 10 * HOUR) {
        const rest = minutes % 60;
        return unit(Math.floor(minutes / 60), 'hour') + (rest === 0 ? '' : ` ${unit(rest, 'minute')}`);
    }
    if (ms < 2 * DAY) return unit(Math.round(ms / HOUR), 'hour');
    return unit(Math.round(ms / DAY), 'day');
}

/** Remove times the character copied onto its own messages. @param {string} text */
export function withoutTimes(text) {
    return text.replace(STAMP, '');
}

/**
 * Put the time on each of the contact's texts. The character's own messages are left without
 * one, so it isn't tempted to write them too; a long pause before or after them still shows.
 * Changes `messages`, which must be the prompt's copies and not the chat itself.
 * @param {{ mes: string, is_user: boolean, is_system: boolean }[]} messages
 * @param {(number | null)[]} times When each was sent, if known
 * @param {string} timeZone
 */
export function addTimes(messages, times, timeZone) {
    /** @type {number | null} */
    let previous = null;
    messages.forEach((message, i) => {
        if (message.is_system) return;
        const at = times[i] ?? null;
        if (!message.is_user) message.mes = withoutTimes(message.mes);
        else if (at !== null) {
            const gap = previous === null ? 0 : at - previous;
            const later = gap >= GAP_MS ? `, ${describeDuration(gap)} later` : '';
            message.mes = `[${shortDateTime(at, timeZone)}${later}] ${message.mes}`;
        }
        previous = at ?? previous;
    });
}

/**
 * What the character is told about the time, just before it writes.
 * @param {number} now
 * @param {string} timeZone
 * @param {number | null} lastTextAt When the contact last texted
 */
export function describeNow(now, timeZone, lastTextAt) {
    const t = localTime(now, timeZone);
    const age = lastTextAt === null ? 0 : now - lastTextAt;
    return [
        `[It's now ${t.weekday} ${String(t.day)} ${t.month} ${String(t.year)}, ${t.clock} for {{user}}.`,
        ...(age >= OLD_TEXT_MS ? [`{{user}}'s last text was sent ${describeDuration(age)} ago.`] : []),
        "The times in [brackets] show when {{user}}'s texts were sent. Use them to work out how long ago things happened.",
        'If another date or time appears anywhere else, this one is right.',
        "Don't write times in brackets yourself.]",
    ].join(' ');
}
