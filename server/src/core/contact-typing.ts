import type { Scheduler, TimerHandle } from './scheduler.js';

/** Longest we'll wait for someone who keeps typing, in either direction. */
export const MAX_TYPING_WAIT_MS = 5 * 60_000;

/**
 * Networks repeat "typing" every so often while it goes on. If neither a repeat nor a "stopped"
 * arrives for this long, assume they stopped (the notice can get lost).
 */
const EXPIRES_MS = 25_000;

/** Who is typing to us right now. Calls `onChange` only when that changes. */
export class ContactTyping {
    private readonly timers = new Map<string, TimerHandle>();

    constructor(
        private readonly scheduler: Scheduler,
        private readonly onChange: (contactId: string, typing: boolean) => void,
    ) {}

    isTyping(contactId: string): boolean {
        return this.timers.has(contactId);
    }

    set(contactId: string, typing: boolean): void {
        const timer = this.timers.get(contactId);
        if (timer) this.scheduler.clearTimeout(timer);
        if (typing) {
            this.timers.set(
                contactId,
                this.scheduler.setTimeout(() => {
                    this.set(contactId, false);
                }, EXPIRES_MS),
            );
        } else {
            this.timers.delete(contactId);
        }
        if (typing !== Boolean(timer)) this.onChange(contactId, typing);
    }

    /** Nobody is typing any more, as far as we know. */
    clear(): void {
        for (const contactId of [...this.timers.keys()]) this.set(contactId, false);
    }

    /** Stop without telling anyone. */
    dispose(): void {
        for (const timer of this.timers.values()) this.scheduler.clearTimeout(timer);
        this.timers.clear();
    }
}
