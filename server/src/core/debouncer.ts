import type { Logger } from '../util/logger.js';
import { MAX_TYPING_WAIT_MS } from './contact-typing.js';
import type { Scheduler, TimerHandle } from './scheduler.js';

export interface DebounceOptions {
    /** Close a batch after this long without a new message. */
    quietMs: number;
    /** Close a batch this long after its first message, even if messages keep coming. */
    maxWaitMs: number;
    /** Close a batch as soon as it has this many messages. */
    maxMessages: number;
}

interface Timing {
    firstAt: number;
    lastAt: number;
    /** They're typing another message. */
    typing: boolean;
    /** When they last stopped typing during this batch, if we've seen them type. */
    typingEndedAt: number | null;
}

interface Pending<T> extends Timing {
    items: T[];
    timer: TimerHandle | null;
}

/**
 * When a pending batch should close. Pure. While they're typing it stays open, and the quiet
 * period starts again when they stop. Seeing them type also allows a longer wait overall:
 * maxWaitMs is for when we can't tell.
 */
export function closeAt(pending: Timing, options: DebounceOptions): number {
    const sawTyping = pending.typing || pending.typingEndedAt !== null;
    const limit = pending.firstAt + (sawTyping ? Math.max(options.maxWaitMs, MAX_TYPING_WAIT_MS) : options.maxWaitMs);
    if (pending.typing) return limit;
    return Math.min(Math.max(pending.lastAt, pending.typingEndedAt ?? 0) + options.quietMs, limit);
}

/**
 * Groups messages that arrive close together per key (contact), the way people send a thought
 * as several quick messages, and hands each closed group to `onBatch`.
 */
export class Debouncer<T> {
    private readonly pending = new Map<string, Pending<T>>();

    constructor(
        private readonly scheduler: Scheduler,
        private readonly options: () => DebounceOptions,
        private readonly onBatch: (key: string, items: T[]) => void,
        private readonly logger: Logger,
    ) {}

    push(key: string, item: T): void {
        const now = this.scheduler.now();
        const existing = this.pending.get(key);
        const pending = existing ?? { items: [], firstAt: now, lastAt: now, typing: false, typingEndedAt: null, timer: null };
        pending.items.push(item);
        pending.lastAt = now;
        this.pending.set(key, pending);

        if (pending.items.length >= this.options().maxMessages) this.flush(key);
        else this.reschedule(key, pending);
    }

    /** They started or stopped typing. Only matters while a batch is open. */
    setTyping(key: string, typing: boolean): void {
        const pending = this.pending.get(key);
        if (!pending) return;
        pending.typing = typing;
        if (!typing) pending.typingEndedAt = this.scheduler.now();
        this.reschedule(key, pending);
    }

    /** Close the batch for `key` now. */
    flush(key: string): void {
        const pending = this.take(key);
        if (!pending) return;
        try {
            this.onBatch(key, pending.items);
        } catch (error) {
            this.logger.error(`Failed to hand over a message batch for ${key}`, error);
        }
    }

    /** Drop the pending batch for `key` without handing it over. */
    cancel(key: string): void {
        this.take(key);
    }

    cancelAll(): void {
        for (const key of [...this.pending.keys()]) this.take(key);
    }

    has(key: string): boolean {
        return this.pending.has(key);
    }

    get size(): number {
        return this.pending.size;
    }

    private reschedule(key: string, pending: Pending<T>): void {
        if (pending.timer) this.scheduler.clearTimeout(pending.timer);
        pending.timer = this.scheduler.setTimeout(() => {
            this.flush(key);
        }, closeAt(pending, this.options()) - this.scheduler.now());
    }

    private take(key: string): Pending<T> | undefined {
        const pending = this.pending.get(key);
        if (!pending) return undefined;
        if (pending.timer) this.scheduler.clearTimeout(pending.timer);
        this.pending.delete(key);
        return pending;
    }
}
