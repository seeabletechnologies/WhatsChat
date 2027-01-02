import { isChatOpen } from '../config/presets.js';
import { effectivePreset, resolveNote, resolvePacing } from '../config/resolve.js';
import type { Config, ContactConfig, Pacing } from '../config/schema.js';
import type { SaveResult } from '../config/store.js';
import type { InboundMessage, MessagingTransport, ReplyAddress, TransportStatus } from '../transport/types.js';
import type { Logger } from '../util/logger.js';
import { BatchDispatcher, type BatchJob, type DropReason, type InboundBatch } from './batch-dispatcher.js';
import { splitBubbles } from './bubble-splitter.js';
import { ContactQueue, type TimedTask } from './contact-queue.js';
import { findContact, routeInbound } from './contact-router.js';
import { ContactTyping } from './contact-typing.js';
import { Debouncer } from './debouncer.js';
import { joinBatchText } from './inbound-text.js';
import { type Interruption, interruptionNote, interruptReply } from './interruption.js';
import { planDelivery, planRead } from './pacing.js';
import { type Rng, sampleRange } from './random.js';
import { cleanReply } from './reply-cleaner.js';
import { type Scheduler, sleep } from './scheduler.js';

export interface ConfigSource {
    get(): Config;
    update(updater: (draft: Config) => void): Promise<SaveResult>;
    onChange(listener: (next: Config, previous: Config) => void): () => void;
}

export interface BridgeServiceDeps {
    transport: MessagingTransport;
    config: ConfigSource;
    scheduler: Scheduler;
    rng: Rng;
    logger: Logger;
    newId: () => string;
    /** Delays between send retries. The number of entries is the number of retries. */
    sendRetryDelaysMs?: readonly number[];
    /** How long exit() waits for queued sends before giving up. */
    flushTimeoutMs?: number;
}

/** What the SillyTavern extension needs to handle one batch. */
export interface BatchView {
    readonly id: string;
    readonly contactId: string;
    readonly contactLabel: string;
    readonly pushName: string | null;
    readonly characterAvatar: string;
    readonly chatFile: string | null;
    /** The contact's messages joined into one user message, with macros neutralised if configured. */
    readonly text: string;
    /** Realistic-text system note to inject while generating, or null. */
    readonly note: string | null;
    readonly messageCount: number;
    readonly receivedAt: number;
    /**
     * "reply": answer the contact's messages. "initiate" and "reflect": no message arrived; ask
     * the character `prompt` without adding it to the chat, and post the answer back.
     */
    readonly kind: 'reply' | BatchJob['kind'];
    readonly prompt: string | null;
    /**
     * These messages cut off the character's last reply. Change it in the chat from `original`
     * to `received` (null = remove it) before answering. The note tells the character.
     */
    readonly interrupted: Pick<Interruption, 'original' | 'received'> | null;
}

export interface BridgeStatus {
    readonly enabled: boolean;
    readonly transportKind: string;
    readonly transport: TransportStatus;
    readonly pendingBatches: number;
    readonly queuedTasks: number;
}

export type BridgeEvent =
    | { readonly type: 'status'; readonly status: BridgeStatus }
    | { readonly type: 'batch'; readonly batch: BatchView }
    | { readonly type: 'batch-dropped'; readonly batchId: string; readonly contactId: string; readonly reason: DropReason }
    /** SillyTavern wrote to this chat on WhatsApp's behalf; other tabs showing it should reload it. */
    | { readonly type: 'chat-updated'; readonly characterAvatar: string; readonly chatFile: string }
    /** An allowlisted contact messaged, or the character answered them. */
    | { readonly type: 'activity'; readonly direction: 'in' | 'out'; readonly contactId: string; readonly replyTo: ReplyAddress };

export interface ReplyInput {
    readonly text: string;
    /** The chat the reply was generated in. Saved to the contact if it had none yet. */
    readonly chatFile?: string | undefined;
    readonly characterName?: string | undefined;
    readonly userName?: string | undefined;
}

export type ClaimResponse =
    | { readonly ok: true; readonly batch: BatchView }
    | { readonly ok: false; readonly reason: 'unknown-batch' | 'claimed-by-other' | 'contact-removed' };

export type ReplyResponse =
    | { readonly ok: true; readonly bubbles: number }
    | { readonly ok: false; readonly reason: 'not-claimed' | 'contact-removed' | 'empty-reply' };

/** What to do with the character's answer to a job: say `text`, or nothing. */
export type AnswerResponse =
    | { readonly ok: true; readonly send: true; readonly text: string }
    | { readonly ok: true; readonly send: false }
    | { readonly ok: false; readonly reason: 'not-claimed' };

export type FailResponse = { readonly ok: true } | { readonly ok: false; readonly reason: 'not-claimed' };

interface BatchRecord {
    readonly typingFrom: number;
    readonly pacing: Pacing;
}

/** When the character will next look at a contact's chat ("auto" style). */
interface PickUp {
    readonly at: number;
    readonly pacing: Pacing;
    /** It still has the chat open, so it sees each message as it arrives. */
    readonly chatOpen: boolean;
}

/** A job's text once its owner has accepted it, so nothing else can be sent in its name. */
interface AcceptedAnswer {
    readonly batchId: string;
    readonly text: string;
}

/** A reply that is still being sent, bubble by bubble. */
interface Delivery {
    readonly batchId: string;
    /** The reply as it is in the SillyTavern chat. */
    readonly original: string;
    readonly bubbles: readonly string[];
    readonly clean: (text: string) => string;
    /** Bubbles sent, counting one that's being sent right now. */
    sent: number;
}

const PAUSED_TAG = 'typing-paused';
const CHAT_OPEN_TAG = 'chat-open';

/** Once a contact stops typing, a reply that was waiting carries on after about this long. */
const RESUME_AFTER_MS = { min: 1_500, max: 4_000 };

/**
 * Wires a transport to SillyTavern: inbound messages → allowlist → debouncer → dispatcher →
 * (extension claims and generates) → reply → cleaner → splitter → pacing → per-contact queue
 * → transport.
 */
export class BridgeService {
    private readonly transport: MessagingTransport;
    private readonly config: ConfigSource;
    private readonly scheduler: Scheduler;
    private readonly rng: Rng;
    private readonly logger: Logger;
    private readonly retryDelays: readonly number[];
    private readonly flushTimeoutMs: number;

    private readonly debouncer: Debouncer<InboundMessage>;
    private readonly dispatcher: BatchDispatcher;
    private readonly queue: ContactQueue;
    private readonly contactTyping: ContactTyping;
    /** Contacts who should currently see "typing…" from us. */
    private readonly typingShown = new Map<string, ReplyAddress>();
    private readonly deliveries = new Map<string, Delivery>();
    /** Cut-off replies the character hasn't been told about yet, by contact. */
    private readonly interruptions = new Map<string, Interruption>();
    /** Contacts whose last reply was taken back before any of it was sent. */
    private readonly unheard = new Set<string>();
    private readonly records = new Map<string, BatchRecord>();
    /** When the character last read or sent something in each contact's chat. */
    private readonly lookedAt = new Map<string, number>();
    private readonly pickUps = new Map<string, PickUp>();
    /** Messages seen as they arrived, before their batch was complete. */
    private readonly seen = new WeakSet<InboundMessage>();
    private accepted: AcceptedAnswer | null = null;
    private readonly listeners = new Set<(event: BridgeEvent) => void>();
    private readonly ignoredLogged = new Set<string>();
    private readonly unsubscribers: (() => void)[] = [];
    private started = false;
    private closed = false;

    constructor(deps: BridgeServiceDeps) {
        this.transport = deps.transport;
        this.config = deps.config;
        this.scheduler = deps.scheduler;
        this.rng = deps.rng;
        this.logger = deps.logger;
        this.retryDelays = deps.sendRetryDelaysMs ?? [2_000, 5_000, 15_000];
        this.flushTimeoutMs = deps.flushTimeoutMs ?? 5_000;

        this.queue = new ContactQueue(this.scheduler, this.logger);
        this.debouncer = new Debouncer<InboundMessage>(
            this.scheduler,
            () => this.config.get().inbound,
            (contactId, messages) => {
                this.dispatcher.enqueue(contactId, messages);
                this.emitStatus();
            },
            this.logger,
        );
        this.contactTyping = new ContactTyping(this.scheduler, (contactId, typing) => {
            this.onContactTyping(contactId, typing);
        });
        this.dispatcher = new BatchDispatcher(
            this.scheduler,
            () => this.config.get().dispatch,
            {
                offer: (batch) => {
                    this.offer(batch);
                },
                drop: (batch, reason) => {
                    this.onDrop(batch, reason);
                },
            },
            this.logger,
            deps.newId,
        );
    }

    /** Subscribe to the transport and config, and connect if the bridge is enabled. */
    start(): void {
        if (this.started || this.closed) return;
        this.started = true;
        this.unsubscribers.push(
            this.transport.onMessage((message) => {
                this.handleInbound(message);
            }),
            this.transport.onTyping(({ contactId, typing }) => {
                this.handleTyping(contactId, typing);
            }),
            this.transport.onStatus(() => {
                this.emitStatus();
            }),
            this.config.onChange((next, previous) => {
                this.onConfigChange(next, previous);
            }),
        );
        if (this.config.get().enabled) this.connectTransport();
    }

    onEvent(listener: (event: BridgeEvent) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    status(): BridgeStatus {
        return {
            enabled: this.config.get().enabled,
            transportKind: this.transport.kind,
            transport: this.transport.getStatus(),
            pendingBatches: this.dispatcher.size,
            queuedTasks: this.queue.pending(),
        };
    }

    /** The batch waiting to be claimed, for a newly connected extension tab. */
    pendingOffer(): BatchView | undefined {
        const batch = this.dispatcher.pendingOffer();
        if (!batch) return undefined;
        const view = this.view(batch);
        if (view) return view;
        this.dispatcher.cancelContact(batch.contactId);
        return this.pendingOffer();
    }

    claim(batchId: string, clientId: string): ClaimResponse {
        const result = this.dispatcher.claim(batchId, clientId);
        if (!result.ok) return result;
        const config = this.config.get();
        const contact = findContact(config, result.batch.contactId);
        const view = contact ? this.view(result.batch) : null;
        if (!contact || !view) {
            this.dispatcher.release(batchId, clientId, 'failed');
            return { ok: false, reason: 'contact-removed' };
        }
        if (result.first && !result.batch.job) this.planReadAndTyping(result.batch, contact, config);
        return { ok: true, batch: view };
    }

    /**
     * Ask the character something no message prompted. Only runs when nothing else is going on;
     * returns whether it started.
     */
    startJob(contactId: string, replyTo: ReplyAddress, job: BatchJob): boolean {
        if (this.closed || this.transport.getStatus().state !== 'connected') return false;
        // They're about to text anyway, or the character is still texting them.
        if (this.contactTyping.isTyping(contactId) || this.queue.pending(contactId) > 0) return false;
        const started = this.dispatcher.enqueueJob(contactId, replyTo, job);
        if (started) this.emitStatus();
        return started;
    }

    /** The character's answer to a job. If there's something to send, the claim stays open for reply(). */
    answer(batchId: string, clientId: string, text: string): AnswerResponse {
        const job = this.dispatcher.claimed(batchId, clientId)?.job;
        if (!job) return { ok: false, reason: 'not-claimed' };
        const toSend = job.answered(text);
        if (toSend !== null && cleanReply(toSend, { ...this.config.get().cleaner, names: [] }) !== '') {
            this.accepted = { batchId, text: toSend };
            return { ok: true, send: true, text: toSend };
        }
        // Nothing but narration: don't put it in the chat as if it had been sent.
        if (toSend !== null) job.failed('failed');
        this.dispatcher.release(batchId, clientId, 'done');
        this.emitStatus();
        return { ok: true, send: false };
    }

    reply(batchId: string, clientId: string, input: ReplyInput): ReplyResponse {
        const claimed = this.dispatcher.claimed(batchId, clientId);
        if (!claimed) return { ok: false, reason: 'not-claimed' };
        const job = claimed.job;
        const accepted = this.accepted?.batchId === batchId ? this.accepted.text : null;
        // A job may only send the text its owner accepted in answer().
        if (job && accepted === null) return { ok: false, reason: 'not-claimed' };
        this.accepted = null;
        const config = this.config.get();
        const released = this.dispatcher.release(batchId, clientId, 'done');
        if (!released.ok) return { ok: false, reason: 'not-claimed' };
        const batch = released.batch;
        const record = this.records.get(batch.id);
        this.records.delete(batch.id);
        if (!job) this.interruptions.delete(batch.contactId); // this reply was written knowing about it

        const contact = findContact(config, batch.contactId);
        if (!contact?.enabled) {
            this.stopTyping(batch);
            job?.failed('cancelled');
            return { ok: false, reason: 'contact-removed' };
        }
        if (input.chatFile && !contact.chatFile) this.rememberChatFile(contact.id, input.chatFile);
        const chatFile = input.chatFile ?? contact.chatFile;
        if (chatFile) this.emit({ type: 'chat-updated', characterAvatar: contact.characterAvatar, chatFile });

        const names = [input.characterName, input.userName].filter((n): n is string => typeof n === 'string');
        const original = accepted ?? input.text;
        const clean = (text: string): string => cleanReply(text, { ...config.cleaner, names });
        const cleaned = clean(original);
        const pacing = record?.pacing ?? resolvePacing(config, contact);
        const bubbles = cleaned === '' ? [] : pacing.split ? splitBubbles(cleaned, config.splitter) : [cleaned];
        if (bubbles.length === 0) {
            this.logger.warn(`The reply for ${contact.id} was empty after cleaning; nothing was sent`);
            this.stopTyping(batch);
            job?.failed('failed');
            this.emitStatus();
            return { ok: false, reason: 'empty-reply' };
        }

        const now = this.scheduler.now();
        const steps = planDelivery({ typingFrom: record?.typingFrom ?? now, replyAt: now, bubbles, pacing, rng: this.rng });
        const replyTo = batch.replyTo;
        const delivery: Delivery = { batchId: batch.id, original, bubbles, clean, sent: 0 };
        this.deliveries.set(contact.id, delivery);
        const tasks = steps.map((step): TimedTask => {
            const text = bubbles[step.bubble] ?? '';
            return step.kind === 'send'
                ? {
                      at: step.at,
                      label: `send bubble ${String(step.bubble + 1)}/${String(bubbles.length)}`,
                      essential: true,
                      tag: batch.id,
                      yields: true,
                      part: step.bubble,
                      run: () => this.sendBubble(contact.id, delivery, replyTo, text),
                  }
                : this.typingTask(batch, step.at, step.bubble);
        });
        if (job && pacing.showTyping) {
            // Nothing was read first, so the typing indicator for the first bubble starts here.
            tasks.unshift({
                at: now,
                label: 'watch for typing',
                essential: false,
                tag: batch.id,
                run: () => this.watchTyping(contact.id, replyTo),
            }, this.typingTask(batch, now, 0));
        }
        this.queue.schedule(batch.contactId, tasks);
        if (job) job.sent();
        else this.emit({ type: 'activity', direction: 'out', contactId: contact.id, replyTo });
        // They texted while this was being written, so it doesn't take that into account.
        if (this.debouncer.has(contact.id) || this.dispatcher.hasMessagesFrom(contact.id)) this.interrupt(contact.id);
        this.emitStatus();
        return { ok: true, bubbles: bubbles.length };
    }

    /** The extension couldn't produce a reply. The batch is dropped. */
    fail(batchId: string, clientId: string, reason: string, chatFile?: string): FailResponse {
        const claimant = this.dispatcher.claimant(batchId);
        if (claimant !== clientId) return { ok: false, reason: 'not-claimed' };
        this.logger.warn(`SillyTavern could not reply to batch ${batchId}: ${reason}`);
        if (this.accepted?.batchId === batchId) this.accepted = null;
        const released = this.dispatcher.release(batchId, clientId, 'failed');
        // The contact's message may already be in the chat even though no reply was written.
        const contact = released.ok ? findContact(this.config.get(), released.batch.contactId) : undefined;
        if (contact && chatFile) this.emit({ type: 'chat-updated', characterAvatar: contact.characterAvatar, chatFile });
        this.emitStatus();
        return { ok: true };
    }

    /** An extension tab disconnected. */
    clientGone(clientId: string): void {
        this.dispatcher.clientGone(clientId);
    }

    /** Enable the bridge (persisted) and connect. */
    async connect(): Promise<void> {
        if (this.config.get().enabled) {
            this.connectTransport();
            return;
        }
        await this.config.update((draft) => {
            draft.enabled = true;
        });
    }

    /** Disable the bridge (persisted) and disconnect, keeping the session. */
    async disconnect(): Promise<void> {
        if (!this.config.get().enabled) return;
        await this.config.update((draft) => {
            draft.enabled = false;
        });
    }

    /** Unlink the device, delete the session and disable the bridge. */
    async logout(): Promise<void> {
        this.dropEverything();
        await this.transport.logout();
        await this.disconnect();
        this.emitStatus();
    }

    /** exit(): send what's queued (briefly), cancel the rest, close the connection, clear timers. */
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
        this.debouncer.cancelAll();
        this.dispatcher.dispose();
        this.contactTyping.dispose();
        this.records.clear();
        await this.queue.flush(this.flushTimeoutMs);
        try {
            await this.transport.disconnect();
        } catch (error) {
            this.logger.error('Error while disconnecting', error);
        }
        this.listeners.clear();
    }

    // ---- internals ----

    private handleInbound(message: InboundMessage): void {
        if (this.closed) return;
        const decision = routeInbound(this.config.get(), message.contactId);
        if (decision.kind === 'ignore') {
            this.logIgnored(message, decision.reason);
            return;
        }
        this.interrupt(decision.contact.id);
        this.notice(decision.contact, message);
        this.contactTyping.set(decision.contact.id, false); // they just pressed send
        this.debouncer.push(decision.contact.id, message);
        void this.watchTyping(decision.contact.id, message.replyTo);
        this.emit({ type: 'activity', direction: 'in', contactId: decision.contact.id, replyTo: message.replyTo });
    }

    /**
     * "Auto" style: settle when the character sees this message, from how long it's been away.
     * Texting again before then doesn't put it off.
     */
    private notice(contact: ContactConfig, message: InboundMessage): void {
        const config = this.config.get();
        if (effectivePreset(config, contact) !== 'auto') return;
        let pickUp = this.pickUps.get(contact.id);
        if (!pickUp) {
            const now = this.scheduler.now();
            const awayMs = now - (this.lookedAt.get(contact.id) ?? -Infinity);
            const pacing = resolvePacing(config, contact, awayMs);
            pickUp = { at: now + sampleRange(pacing.readDelayMs, this.rng), pacing, chatOpen: isChatOpen(awayMs) };
            this.pickUps.set(contact.id, pickUp);
        }
        if (!pickUp.chatOpen) return;
        this.seen.add(message);
        this.queue.schedule(contact.id, [
            {
                at: pickUp.at,
                label: 'mark read',
                essential: false,
                tag: CHAT_OPEN_TAG,
                run: () => this.look(contact.id, [message]),
            },
        ]);
    }

    /** The character looks at the chat and reads these messages. */
    private async look(contactId: string, messages: readonly InboundMessage[]): Promise<void> {
        this.lookedAt.set(contactId, this.scheduler.now());
        this.pickUps.delete(contactId);
        if (messages.length === 0) return;
        await this.bestEffort('mark read', () => this.transport.markRead(messages.map((m) => m.ref)));
    }

    private handleTyping(contactId: string, typing: boolean): void {
        const config = this.config.get();
        const decision = routeInbound(config, contactId);
        if (this.closed || decision.kind === 'ignore' || !config.inbound.waitWhileTyping) return;
        this.contactTyping.set(decision.contact.id, typing);
    }

    private async sendBubble(contactId: string, delivery: Delivery, to: ReplyAddress, text: string): Promise<void> {
        this.typingShown.delete(contactId);
        this.unheard.delete(contactId);
        this.lookedAt.set(contactId, this.scheduler.now());
        delivery.sent++;
        const finished = (): void => {
            if (this.deliveries.get(contactId) === delivery) this.deliveries.delete(contactId);
        };
        if (delivery.sent === delivery.bubbles.length) finished();
        try {
            await this.sendWithRetry(to, text);
        } catch (error) {
            finished(); // the rest is dropped, and not because they cut in
            throw error;
        }
    }

    /**
     * They texted while a reply was on its way: don't send the rest, and have the character told
     * when it answers. Someone who keeps texting would never hear back if every reply were taken
     * back whole, so after that happens once, the next reply gets at least its first bubble out.
     */
    private interrupt(contactId: string): void {
        const delivery = this.deliveries.get(contactId);
        if (!delivery) return;
        this.deliveries.delete(contactId);
        const kept = this.unheard.has(contactId) ? Math.max(1, delivery.sent) : delivery.sent;
        if (kept === 0) this.unheard.add(contactId);
        if (kept >= delivery.bubbles.length) return;
        this.queue.cancel(contactId, (task) => task.tag === delivery.batchId && task.part !== undefined && task.part >= kept);
        this.interruptions.set(contactId, interruptReply(delivery.original, delivery.bubbles, kept, delivery.clean));

        const shownTo = this.typingShown.get(contactId);
        if (!shownTo || kept > delivery.sent) return;
        this.typingShown.delete(contactId);
        void this.bestEffort('stop typing', () => this.transport.setTyping(shownTo, 'paused'));
    }

    /** Stop keeping track of a reply that's under way or was cut off. */
    private forgetReply(contactId: string): void {
        this.deliveries.delete(contactId);
        this.interruptions.delete(contactId);
        this.unheard.delete(contactId);
    }

    /** While they type, neither their messages nor our replies go through. */
    private onContactTyping(contactId: string, typing: boolean): void {
        this.debouncer.setTyping(contactId, typing);
        if (typing) this.queue.hold(contactId);
        else this.queue.release(contactId, sampleRange(RESUME_AFTER_MS, this.rng));
        const shownTo = this.typingShown.get(contactId);
        if (shownTo) void this.bestEffort('typing', () => this.transport.setTyping(shownTo, typing ? 'paused' : 'typing'));
    }

    /** Ask to hear about their typing until the current batch would close, or the reply is under way. */
    private async watchTyping(contactId: string, replyTo: ReplyAddress): Promise<void> {
        const { waitWhileTyping, quietMs } = this.config.get().inbound;
        if (!waitWhileTyping) return;
        await this.bestEffort('watch for typing', () => this.transport.watchTyping(contactId, replyTo, quietMs));
    }

    private logIgnored(message: InboundMessage, reason: string): void {
        if (reason !== 'not-allowlisted') {
            this.logger.debug(`Ignored a message from ${message.contactId}: ${reason}`);
            return;
        }
        if (this.ignoredLogged.has(message.contactId)) return;
        if (this.ignoredLogged.size < 1_000) this.ignoredLogged.add(message.contactId);
        this.logger.info(`Ignored a message from ${message.contactId}: not on the allowlist`);
    }

    private offer(batch: InboundBatch): void {
        const view = this.view(batch);
        if (!view) {
            this.dispatcher.cancelContact(batch.contactId);
            return;
        }
        this.emit({ type: 'batch', batch: view });
        this.emitStatus();
    }

    private view(batch: InboundBatch): BatchView | null {
        const config = this.config.get();
        const contact = findContact(config, batch.contactId);
        if (!contact) return null;
        const first = batch.messages[0];
        const last = batch.messages.at(-1);
        const interruption = batch.job ? undefined : this.interruptions.get(contact.id);
        const notes = batch.job ? [] : [resolveNote(config, contact), interruption && interruptionNote(interruption)];
        return {
            id: batch.id,
            contactId: contact.id,
            contactLabel: contact.label,
            pushName: last?.pushName ?? null,
            characterAvatar: contact.characterAvatar,
            chatFile: contact.chatFile ?? null,
            text: joinBatchText(
                batch.messages.map((m) => m.text),
                config.inbound,
            ),
            note: notes.filter(Boolean).join('\n') || null,
            messageCount: batch.messages.length,
            receivedAt: first?.timestamp ?? batch.readyAt,
            kind: batch.job?.kind ?? 'reply',
            prompt: batch.job?.prompt ?? null,
            interrupted: interruption ? { original: interruption.original, received: interruption.received } : null,
        };
    }

    private planReadAndTyping(batch: InboundBatch, contact: ContactConfig, config: Config): void {
        const now = this.scheduler.now();
        const auto = effectivePreset(config, contact) === 'auto';
        const pickUp = auto ? this.pickUps.get(contact.id) : undefined;
        const pacing = pickUp?.pacing ?? resolvePacing(config, contact);
        const plan = planRead({
            batchReadyAt: batch.readyAt,
            claimedAt: now,
            pacing,
            rng: this.rng,
            seenAt: auto ? (pickUp?.at ?? now) : undefined, // no pick-up left means it's looking already
        });
        this.records.set(batch.id, { typingFrom: plan.typingFrom, pacing });
        const unseen = batch.messages.filter((message) => !this.seen.has(message));
        const replyTo = batch.replyTo;
        const tasks: TimedTask[] = [
            {
                at: plan.readAt,
                label: 'mark read',
                essential: false,
                tag: batch.id,
                run: async () => {
                    await this.look(batch.contactId, unseen);
                    await this.watchTyping(batch.contactId, replyTo);
                },
            },
        ];
        if (pacing.showTyping) tasks.push(this.typingTask(batch, plan.typingFrom, 0));
        this.queue.schedule(batch.contactId, tasks);
    }

    private typingTask(batch: InboundBatch, at: number, bubble: number): TimedTask {
        return {
            at,
            label: `typing bubble ${String(bubble + 1)}`,
            essential: false,
            tag: batch.id,
            yields: true,
            part: bubble,
            run: () => {
                this.typingShown.set(batch.contactId, batch.replyTo);
                return this.bestEffort('typing', () => this.transport.setTyping(batch.replyTo, 'typing'));
            },
        };
    }

    private onDrop(batch: InboundBatch, reason: DropReason): void {
        this.records.delete(batch.id);
        if (batch.job) batch.job.failed(reason);
        else {
            this.pickUps.delete(batch.contactId);
            this.stopTyping(batch);
        }
        if (reason === 'stale' && !batch.job) this.logger.info(`Dropped a batch from ${batch.contactId}: it was too old`);
        this.emit({ type: 'batch-dropped', batchId: batch.id, contactId: batch.contactId, reason });
        this.emitStatus();
    }

    /** Cancel a batch's pending read/typing and make sure no typing indicator is left showing. */
    private stopTyping(batch: InboundBatch): void {
        this.queue.cancel(batch.contactId, (task) => task.tag === batch.id && !task.essential);
        this.typingShown.delete(batch.contactId);
        if (this.transport.getStatus().state !== 'connected') return;
        const replyTo = batch.replyTo;
        this.queue.schedule(batch.contactId, [
            {
                at: 0,
                label: 'typing paused',
                essential: false,
                tag: PAUSED_TAG,
                run: () => this.bestEffort('stop typing', () => this.transport.setTyping(replyTo, 'paused')),
            },
        ]);
    }

    /** Read receipts and typing are cosmetic: a failure is logged but never cancels the reply. */
    private async bestEffort(action: string, fn: () => Promise<void>): Promise<void> {
        try {
            await fn();
        } catch (error) {
            this.logger.debug(`Could not ${action}`, error);
        }
    }

    private async sendWithRetry(to: ReplyAddress, text: string): Promise<void> {
        for (let attempt = 0; ; attempt++) {
            try {
                await this.transport.sendText(to, text);
                return;
            } catch (error) {
                const delay = this.retryDelays[attempt];
                if (delay === undefined || this.closed) throw error;
                this.logger.warn(`Sending failed, retrying in ${String(Math.round(delay / 1000))}s`, error);
                await sleep(this.scheduler, delay);
            }
        }
    }

    private rememberChatFile(contactId: string, chatFile: string): void {
        this.config
            .update((draft) => {
                const contact = draft.contacts.find((c) => c.id === contactId);
                if (contact && !contact.chatFile) contact.chatFile = chatFile;
            })
            .then((result) => {
                if (!result.ok) this.logger.error(`Could not save the chat for ${contactId}`, result.issues);
            })
            .catch((error: unknown) => {
                this.logger.error(`Could not save the chat for ${contactId}`, error);
            });
    }

    private onConfigChange(next: Config, previous: Config): void {
        if (next.enabled && !previous.enabled) this.connectTransport();
        if (!next.enabled && previous.enabled) {
            this.dropEverything();
            if (this.transport.getStatus().state !== 'logged_out') {
                this.transport.disconnect().catch((error: unknown) => {
                    this.logger.error('Error while disconnecting', error);
                });
            }
        }
        for (const old of previous.contacts) {
            const current = next.contacts.find((c) => c.id === old.id);
            const movedChat =
                current?.characterAvatar !== old.characterAvatar || (old.chatFile && current.chatFile !== old.chatFile);
            if (!current?.enabled || movedChat) {
                this.forgetReply(old.id);
                this.lookedAt.delete(old.id);
                this.pickUps.delete(old.id);
            }
            if (!current?.enabled) {
                this.debouncer.cancel(old.id);
                this.dispatcher.cancelContact(old.id);
                this.queue.cancel(old.id);
                this.typingShown.delete(old.id);
                this.contactTyping.set(old.id, false);
            }
        }
        if (!next.inbound.waitWhileTyping) this.contactTyping.clear();
        this.emitStatus();
    }

    private dropEverything(): void {
        this.debouncer.cancelAll();
        this.dispatcher.cancelAll();
        this.queue.cancelAll();
        this.typingShown.clear();
        this.contactTyping.clear();
        this.deliveries.clear();
        this.interruptions.clear();
        this.unheard.clear();
        this.pickUps.clear();
        this.records.clear();
    }

    private connectTransport(): void {
        this.transport.connect().catch((error: unknown) => {
            this.logger.error('Could not connect', error);
        });
    }

    private emitStatus(): void {
        this.emit({ type: 'status', status: this.status() });
    }

    private emit(event: BridgeEvent): void {
        for (const listener of this.listeners) {
            try {
                listener(event);
            } catch (error) {
                this.logger.error('Event listener failed', error);
            }
        }
    }
}
