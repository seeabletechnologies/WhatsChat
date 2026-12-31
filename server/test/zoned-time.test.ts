import { describe, expect, it } from 'vitest';
import { fromLocal, isValidTimeZone, parseClock, toLocal } from '../src/core/zoned-time.js';

const at = (iso: string): number => Date.parse(iso);

describe('toLocal', () => {
    it('reads the wall clock in the zone, not the server', () => {
        expect(toLocal(at('2026-07-01T07:30:00Z'), 'Europe/London')).toEqual({
            year: 2026, month: 7, day: 1, hour: 8, minute: 30, weekday: 'Wednesday', dateKey: '2026-07-01', minuteOfDay: 510,
        });
        expect(toLocal(at('2026-07-01T02:00:00Z'), 'America/New_York')).toMatchObject({ dateKey: '2026-06-30', hour: 22 });
        expect(toLocal(at('2026-07-01T00:00:00Z'), 'UTC')).toMatchObject({ hour: 0, minuteOfDay: 0 });
    });
});

describe('fromLocal', () => {
    it.each([
        ['Europe/London', { year: 2026, month: 1, day: 15, minuteOfDay: 9 * 60 }, '2026-01-15T09:00:00Z'],
        ['Europe/London', { year: 2026, month: 7, day: 15, minuteOfDay: 9 * 60 }, '2026-07-15T08:00:00Z'],
        ['Asia/Kolkata', { year: 2026, month: 7, day: 15, minuteOfDay: 0 }, '2026-07-14T18:30:00Z'],
        ['UTC', { year: 2026, month: 12, day: 32, minuteOfDay: 0 }, '2027-01-01T00:00:00Z'],
    ])('finds the moment in %s', (zone, local, iso) => {
        expect(new Date(fromLocal(local, zone)).toISOString()).toBe(new Date(iso).toISOString());
    });

    it('copes with the clocks changing', () => {
        // London goes forward at 01:00 UTC on 29 March 2026 and back at 01:00 UTC on 25 October.
        const spring = fromLocal({ year: 2026, month: 3, day: 29, minuteOfDay: 8 * 60 }, 'Europe/London');
        expect(new Date(spring).toISOString()).toBe('2026-03-29T07:00:00.000Z');
        const autumn = fromLocal({ year: 2026, month: 10, day: 25, minuteOfDay: 8 * 60 }, 'Europe/London');
        expect(new Date(autumn).toISOString()).toBe('2026-10-25T08:00:00.000Z');
    });
});

describe('validation', () => {
    it('checks time zones and clock times', () => {
        expect(isValidTimeZone('Europe/London')).toBe(true);
        expect(isValidTimeZone('Narnia/Lamppost')).toBe(false);
        expect(parseClock('22:30')).toBe(1350);
        expect(parseClock('8:05')).toBe(485);
        expect(parseClock('24:00')).toBeNull();
        expect(parseClock('late')).toBeNull();
    });
});
