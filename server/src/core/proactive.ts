import { resolveNote, resolveRules } from '../config/resolve.js';
import type { Config, ContactConfig } from '../config/schema.js';
import type { ReplyAddress } from '../transport/types.js';
import type { Logger } from '../util/logger.js';
import type { BatchJob } from './batch-dispatcher.js';
import type { BridgeEvent, ConfigSource } from './bridge-service.js';
import { findContact } from './contact-router.js';
import {
    type ContactState,
    decide,
    EMPTY_STATE,
    type Job,
    onDeclined,
    onFailed,
    onInbound,
    onReflected,
    onReplied,
    onSent,
    type Rules,
    sentToday,
} from './proactive-planner.js';
import { initiatePrompt, parseFollowUps, parseInitiateAnswer, reflectPrompt } from './proactive-prompts.js';
import type { ProactiveStore } from './proactive-store.js';
import type { Rng } from './random.js';
import type { Scheduler, TimerHandle } from './scheduler.js';

/** What the coordinator needs from BridgeService. */
export interface ProactiveHost {
    startJob(contactId: string, replyTo: ReplyAddress, job: BatchJob): boolean;
    onEvent(listener: (event: BridgeEvent) => void): () => void;
}

export interface ProactiveDeps {
    host: ProactiveHost;
    config: ConfigSource;
    store: ProactiveStore;
    scheduler: Scheduler;
    rng: Rng;
    logger: Logger;
    newId: () => string;
    /** Whether a SillyTavern page is connected that could ask the character. */
    hasPage: () => boolean;
    /** Called when what the panel shows may have changed. */
    onChange?: () => void;
    tickMs?: number;
}

/** What the panel shows for a contact whose character may text first. */
export interface ProactiveStatus {
    readonly contactId: string;
    readonly state: 'ready' | 'never-messaged' | 'unanswered';
    readonly sentToday: number;
    readonly maxPerDay: number;
    readonly followUps: readonly { readonly at: number; readonly topic: string }[];
    /** The last time the character was asked whether it would text (since the server started). */
    readonly lastAsked?: LastAsked;
}

export interface LastAsked {
    readonly at: number;
    readonly result: 'texted' | 'declined' | 'failed';
}

export type TryResult =
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: 'unknown-contact' | 'never-messaged' | 'unanswered' | 'no-page' | 'busy' };

/**
 * Lets characters text first. Once a minute it looks for a contact with a check due, and asks
 * their character (through SillyTavern) whether it would text. The planner holds the rules;
 * this class keeps the state, runs one check at a time and acts on the answers.
 *
 * Only contacts who have already messaged can be texted: until then there is no address.
 */
export class ProactiveCoordinator {
    private readonly deps: ProactiveDeps;
    private readonly tickMs: number;
    private timer: TimerHandle | null = null;
    private running: string | null = null;
    private readonly lastAsked = new Map<string, LastAsked>();
    private stops: (() => void)[] = [];

    constructor(deps: ProactiveDeps) {
        this.deps = deps;
        this.tickMs = deps.tickMs ?? 60_000;
    }

    start(): void {
        if (this.timer) return;
        this.stops = [
            this.deps.host.onEvent((event) => {
                if (event.type === 'activity') this.onActivity(event.contactId, event.direction, event.replyTo);
            }),
            this.deps.config.onChange((next, previous) => {
                this.onConfigChange(next, previous);
            }),
        ];
        this.scheduleTick();
    }

    close(): void {
        for (const stop of this.stops.splice(0)) stop();
        if (this.timer) this.deps.scheduler.clearTimeout(this.timer);
        this.timer = null;
    }

    status(): ProactiveStatus[] {
        const now = this.deps.scheduler.now();
        const config = this.deps.config.get();
        return config.contacts
            .filter((contact) => contact.enabled && contact.proactive)
            .map((contact) => {
                const state = this.deps.store.get(contact.id);
                const rules = resolveRules(config, contact);
                const lastAsked = this.lastAsked.get(contact.id);
                return {
                    contactId: contact.id,
                    state: state.lastInboundAt === null
                        ? 'never-messaged'
                        : state.unanswered >= rules.stopAfterUnanswered
                          ? 'unanswered'
                          : 'ready',
                    sentToday: sentToday(state, rules, now),
                    maxPerDay: rules.maxPerDay,
                    followUps: state.followUps.map(({ at, topic }) => ({ at, topic })),
                    ...(lastAsked ? { lastAsked } : {}),
                };
            });
    }

    /**
     * Ask the character now, because someone pressed the button to try it. Skips the timing
     * limits, but still only for contacts who have messaged and aren't ignoring the character.
     */
    tryNow(contactId: string): TryResult {
        const config = this.deps.config.get();
        const contact = findContact(config, contactId);
        if (!contact?.enabled || !contact.proactive) return { ok: false, reason: 'unknown-contact' };
        const rules = resolveRules(config, contact);
        const state = this.deps.store.get(contact.id);
        if (state.lastInboundAt === null || !contact.chatFile) return { ok: false, reason: 'never-messaged' };
        if (state.unanswered >= rules.stopAfterUnanswered) return { ok: false, reason: 'unanswered' };
        if (!this.deps.hasPage()) return { ok: false, reason: 'no-page' };
        if (this.running !== null || !this.run(contact, state, { kind: 'initiate', reason: 'check-in' }, rules)) {
            return { ok: false, reason: 'busy' };
        }
        return { ok: true };
    }

    clearFollowUps(contactId: string): void {
        this.update(contactId, (state) => ({ ...state, followUps: [] }));
    }

    // ---- internals ----

    private scheduleTick(): void {
        this.timer = this.deps.scheduler.setTimeout(() => {
            try {
                this.tick();
            } catch (error) {
                this.deps.logger.error('Checking whether a character would text first failed', error);
            }
            this.scheduleTick();
        }, this.tickMs);
    }

    private tick(): void {
        // Without a page to ask, everything stays due and is re-planned once there is one.
        if (this.running !== null || !this.deps.hasPage()) return;
        const config = this.deps.config.get();
        if (!config.enabled) return;
        const now = this.deps.scheduler.now();
        for (const contact of config.contacts) {
            if (!contact.enabled || !contact.proactive || !contact.chatFile) continue;
            const before = this.deps.store.get(contact.id);
            const rules = resolveRules(config, contact);
            const { state, job } = decide(before, rules, now, this.deps.rng);
            if (JSON.stringify(state) !== JSON.stringify(before)) this.deps.store.set(contact.id, state);
            if (job && this.run(contact, state, job, rules)) return;
        }
    }

    /** Hand a job to SillyTavern. False if it's busy with something else. */
    private run(contact: ContactConfig, state: ContactState, job: Job, rules: Rules): boolean {
        const { host, scheduler, rng, logger } = this.deps;
        if (!state.replyTo) return false;
        const startedAt = scheduler.now();
        const finish = (change: (state: ContactState) => ContactState, result?: LastAsked['result']): void => {
            this.running = null;
            if (result && job.kind === 'initiate') this.lastAsked.set(contact.id, { at: scheduler.now(), result });
            this.update(contact.id, change);
        };

        this.running = contact.id;
        const started = host.startJob(contact.id, state.replyTo, {
            kind: job.kind,
            prompt: this.prompt(contact, state, job, rules),
            answered: (text) => {
                if (job.kind === 'reflect') {
                    const followUps = parseFollowUps(text, { now: startedAt, timeZone: rules.timeZone, newId: this.deps.newId });
                    if (!followUps) logger.debug(`Could not read the follow-ups for ${contact.id}`, text.slice(0, 200));
                    finish((s) => onReflected(s, followUps, rules, rng));
                    return null;
                }
                const current = this.deps.store.get(contact.id);
                if (current.lastInboundAt !== null && current.lastInboundAt > startedAt) {
                    // They texted while the character was thinking: answer that instead.
                    this.running = null;
                    return null;
                }
                const answer = parseInitiateAnswer(text);
                if (answer.send) return answer.text;
                logger.info(`The character chose not to text ${contact.id} first (${job.reason}).`);
                finish((s) => onDeclined(s, job, rules, scheduler.now(), rng), 'declined');
                return null;
            },
            sent: () => {
                logger.info(`The character texted ${contact.id} first (${job.kind === 'initiate' ? job.reason : job.kind}).`);
                finish((s) => onSent(s, job, rules, scheduler.now(), rng), 'texted');
            },
            failed: (reason) => {
                // Cancelled means something more important came along; try again when it's due.
                if (reason === 'cancelled') this.running = null;
                else finish((s) => onFailed(s, job, rules, scheduler.now(), rng), 'failed');
            },
        });
        if (!started) this.running = null;
        return started;
    }

    private prompt(contact: ContactConfig, state: ContactState, job: Job, rules: Rules): string {
        const now = this.deps.scheduler.now();
        if (job.kind === 'reflect') return reflectPrompt({ followUps: state.followUps, now, timeZone: rules.timeZone });
        return initiatePrompt({
            reason: job.reason,
            topic: job.followUp?.topic,
            state,
            now,
            timeZone: rules.timeZone,
            note: resolveNote(this.deps.config.get(), contact),
        });
    }

    private onActivity(contactId: string, direction: 'in' | 'out', replyTo: ReplyAddress): void {
        const config = this.deps.config.get();
        const contact = findContact(config, contactId);
        if (!contact) return;
        // Tracked for every contact, so switching this on later works straight away.
        const rules = resolveRules(config, contact);
        const now = this.deps.scheduler.now();
        const { rng } = this.deps;
        this.update(contact.id, (state) =>
            direction === 'in' ? onInbound(state, replyTo, rules, now, rng) : onReplied(state, rules, now, rng),
        );
    }

    private onConfigChange(next: Config, previous: Config): void {
        for (const old of previous.contacts) {
            const current = next.contacts.find((c) => c.id === old.id);
            if (!current) this.deps.store.delete(old.id);
            else if (current.characterAvatar !== old.characterAvatar) {
                // A new character hasn't talked to them yet: it waits for a message like any other.
                this.update(old.id, (state) => ({ ...EMPTY_STATE, replyTo: state.replyTo, sent: state.sent, unanswered: state.unanswered }));
            }
        }
        this.deps.onChange?.();
    }

    private update(contactId: string, change: (state: ContactState) => ContactState): void {
        this.deps.store.set(contactId, change(this.deps.store.get(contactId)));
        this.deps.onChange?.();
    }
}
