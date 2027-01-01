import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ContactTyping } from '../src/core/contact-typing.js';
import { systemScheduler } from '../src/core/scheduler.js';

let changes: string[];
let typing: ContactTyping;

beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    changes = [];
    typing = new ContactTyping(systemScheduler, (id, on) => changes.push(`${id} ${on ? 'on' : 'off'}@${String(Date.now())}`));
});

afterEach(() => {
    vi.useRealTimers();
});

it('reports changes only, and assumes they stopped if nothing more is heard', () => {
    typing.set('a', false);
    typing.set('a', true);
    vi.advanceTimersByTime(20_000);
    typing.set('a', true);
    vi.advanceTimersByTime(24_999);
    expect(typing.isTyping('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(typing.isTyping('a')).toBe(false);
    expect(changes).toEqual(['a on@0', 'a off@45000']);
});

it('clear reports everyone as stopped; dispose says nothing', () => {
    typing.set('a', true);
    typing.set('b', true);
    typing.clear();
    expect(changes.slice(2)).toEqual(['a off@0', 'b off@0']);
    typing.set('a', true);
    typing.dispose();
    vi.advanceTimersByTime(60_000);
    expect(changes).toHaveLength(5);
});
