import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESETS } from '../src/config/presets.js';
import { DEFAULT_NOTE } from '../src/config/schema.js';
import { type BatchView, type BridgeEvent, BridgeService } from '../src/core/bridge-service.js';
import { planDelivery, planRead } from '../src/core/pacing.js';
import { createRng } from '../src/core/random.js';
import { systemScheduler } from '../src/core/scheduler.js';
import { FakeTransport } from '../src/transport/fake.js';
import { silentLogger } from '../src/util/logger.js';
import { idSequence, makeConfig, MemoryConfig } from './helpers.js';

const ALICE = '+447700900123';
const BOB = '+447700900456';
const SEED = 1234;

let transport: FakeTransport;
let config: MemoryConfig;
let service: BridgeService;
let events: BridgeEvent[];

function setup(overrides: Record<string, unknown> = {}): void {
    transport = new FakeTransport();
    config = new MemoryConfig(
        makeConfig({
            enabled: true,
            contacts: [
                { id: ALICE, label: 'Alice', characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' },
                { id: BOB, characterAvatar: 'Coding Sensei.png' },
            ],
            realistic: { preset: 'off' },
            inbound: { quietMs: 1_000, maxWaitMs: 10_000 },
            ...overrides,
        }),
    );
    service = new BridgeService({
        transport,
        config,
        scheduler: systemScheduler,
        rng: createRng(SEED),
        logger: silentLogger,
        newId: idSequence(),
        sendRetryDelaysMs: [1_000, 2_000],
    });
    events = [];
    service.onEvent((event) => events.push(event));
    service.start();
}

function offered(): BatchView[] {
    return events.flatMap((e) => (e.type === 'batch' ? [e.batch] : []));
}

function claimed(batchId: string, client = 'tab-1'): BatchView {
    const result = service.claim(batchId, client);
    if (!result.ok) throw new Error(`claim failed: ${result.reason}`);
    return result.batch;
}

beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
});

afterEach(async () => {
    await service.close();
    vi.useRealTimers();
});

describe('BridgeService inbound', () => {
    it('connects on start when enabled', () => {
        setup();
        expect(transport.getStatus().state).toBe('connected');
    });

    it('stays disconnected when disabled', () => {
        setup({ enabled: false });
        expect(transport.getStatus().state).toBe('disabled');
    });

    it('batches an allowlisted contact\u2019s quick messages and offers them', async () => {
        setup();
        transport.receive(ALICE, 'hey');
        await vi.advanceTimersByTimeAsync(500);
        transport.receive(ALICE, 'you there?', { pushName: 'Al' });
        expect(offered()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()).toEqual([
            {
                id: 'batch-1',
                contactId: ALICE,
                contactLabel: 'Alice',
                pushName: 'Al',
                characterAvatar: 'Seraphina.png',
                chatFile: 'Seraphina - WhatsApp',
                text: 'hey\nyou there?',
                note: null,
                messageCount: 2,
                receivedAt: 1_000_000,
                kind: 'reply',
                prompt: null,
                interrupted: null,
            },
        ]);
        expect(service.pendingOffer()?.id).toBe('batch-1');
    });

    it('ignores contacts that are not on the allowlist', async () => {
        setup();
        transport.receive('+15551234567', 'spam?');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(offered()).toEqual([]);
        expect(transport.calls).toEqual([]);
    });

    it('neutralises macros and includes the note for realistic presets', async () => {
        setup({ realistic: { preset: 'natural' } });
        transport.receive(ALICE, 'tell me {{persona}}');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()[0]).toMatchObject({ text: 'tell me {\u200B{persona}}', note: DEFAULT_NOTE });
    });
});

describe('BridgeService replies with the off preset', () => {
    it('marks read on claim and sends the cleaned reply as one message', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(transport.calls).toEqual([]);

        claimed('batch-1');
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.calls).toEqual([{ kind: 'markRead', ids: ['msg-1'], at: 1_001_000 }]);

        const result = service.reply('batch-1', 'tab-1', {
            text: 'Seraphina: *smiles* Hello there!\n\nHow are you?',
            characterName: 'Seraphina',
        });
        expect(result).toEqual({ ok: true, bubbles: 1 });
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.sent()).toEqual(['Hello there!\n\nHow are you?']);
        expect(transport.calls.some((c) => c.kind === 'setTyping')).toBe(false);
    });

    it('never marks anything read while no SillyTavern tab has claimed the batch', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(transport.calls).toEqual([]);
    });
});

describe('BridgeService realistic pacing', () => {
    it('follows the pacing plan: read, typing, then paced bubbles', async () => {
        setup({ realistic: { preset: 'natural' } });
        transport.receive(ALICE, 'how was your day?');
        await vi.advanceTimersByTimeAsync(1_000);
        const readyAt = Date.now();
        claimed('batch-1');
        await vi.advanceTimersByTimeAsync(3_000); // generation takes 3 s
        const replyAt = Date.now();
        service.reply('batch-1', 'tab-1', { text: 'pretty good!\n\nwent for a long walk by the river' });

        // Recompute the plan with the same seed to know the exact expected times.
        const rng = createRng(SEED);
        const read = planRead({ batchReadyAt: readyAt, claimedAt: readyAt, pacing: PRESETS.natural, rng });
        const steps = planDelivery({
            typingFrom: read.typingFrom,
            replyAt,
            bubbles: ['pretty good!', 'went for a long walk by the river'],
            pacing: PRESETS.natural,
            rng,
        });
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(transport.calls).toEqual([
            { kind: 'markRead', ids: ['msg-1'], at: read.readAt },
            { kind: 'setTyping', to: `${ALICE}@fake`, state: 'typing', at: read.typingFrom },
            { kind: 'sendText', to: `${ALICE}@fake`, text: 'pretty good!', at: steps[0]?.at },
            { kind: 'setTyping', to: `${ALICE}@fake`, state: 'typing', at: steps[1]?.at },
            { kind: 'sendText', to: `${ALICE}@fake`, text: 'went for a long walk by the river', at: steps[2]?.at },
        ]);
    });

    it('uses a contact\u2019s own preset', async () => {
        setup({
            realistic: { preset: 'natural' },
            contacts: [{ id: ALICE, characterAvatar: 'A.png', preset: 'off' }],
        });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()[0]?.note).toBeNull();
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'a\n\nb' });
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.sent()).toEqual(['a\n\nb']);
    });
});

describe('BridgeService batch handling', () => {
    it('offers the next contact only after the current batch is answered', async () => {
        setup();
        transport.receive(ALICE, 'from alice');
        transport.receive(BOB, 'from bob');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered().map((b) => b.contactId)).toEqual([ALICE]);
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'hi alice' });
        expect(offered().map((b) => b.contactId)).toEqual([ALICE, BOB]);
    });

    it('lets only one tab claim a batch', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1', 'tab-1');
        expect(service.claim('batch-1', 'tab-2')).toEqual({ ok: false, reason: 'claimed-by-other' });
        expect(service.reply('batch-1', 'tab-2', { text: 'x' })).toEqual({ ok: false, reason: 'not-claimed' });
    });

    it('drops a failed batch, stops typing, and moves on', async () => {
        setup({ realistic: { preset: 'quick' } });
        transport.receive(ALICE, 'hi');
        transport.receive(BOB, 'yo');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        await vi.advanceTimersByTimeAsync(20_000); // read and typing have happened
        expect(service.fail('batch-1', 'tab-1', 'API offline')).toEqual({ ok: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.calls.at(-1)).toMatchObject({ kind: 'setTyping', state: 'paused' });
        expect(events).toContainEqual({ type: 'batch-dropped', batchId: 'batch-1', contactId: ALICE, reason: 'failed' });
        expect(offered().at(-1)?.contactId).toBe(BOB);
    });

    it('cancels pending read and typing when a batch fails early', async () => {
        setup({ realistic: { preset: 'busy' } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        service.fail('batch-1', 'tab-1', 'boom');
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(transport.calls.map((c) => c.kind)).toEqual(['setTyping']);
        expect(transport.calls[0]).toMatchObject({ state: 'paused' });
    });

    it('saves the chat the extension created for a contact without one', async () => {
        setup();
        transport.receive(BOB, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(claimed('batch-1').chatFile).toBeNull();
        service.reply('batch-1', 'tab-1', { text: 'hello', chatFile: 'Coding Sensei - 2026-10-23@15h00m00s' });
        await vi.advanceTimersByTimeAsync(0);
        expect(config.get().contacts[1]?.chatFile).toBe('Coding Sensei - 2026-10-23@15h00m00s');
    });

    it('announces the chat it wrote to, after replies and after failures', async () => {
        setup();
        transport.receive(BOB, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'hello', chatFile: 'Sensei - new' });
        expect(events).toContainEqual({ type: 'chat-updated', characterAvatar: 'Coding Sensei.png', chatFile: 'Sensei - new' });

        transport.receive(ALICE, 'again');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-2');
        service.fail('batch-2', 'tab-1', 'API offline', 'Seraphina - WhatsApp');
        expect(events).toContainEqual({ type: 'chat-updated', characterAvatar: 'Seraphina.png', chatFile: 'Seraphina - WhatsApp' });
    });

    it('does not overwrite a chat the contact already has', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'hello', chatFile: 'Something else' });
        await vi.advanceTimersByTimeAsync(0);
        expect(config.get().contacts[0]?.chatFile).toBe('Seraphina - WhatsApp');
    });

    it('reports a reply that was empty after cleaning', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        expect(service.reply('batch-1', 'tab-1', { text: '<think>hmm</think> *nods*' })).toEqual({
            ok: false,
            reason: 'empty-reply',
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.sent()).toEqual([]);
    });

    it('re-offers a batch when the claiming tab disconnects', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1', 'tab-1');
        service.clientGone('tab-1');
        expect(offered().length).toBe(2);
        expect(claimed('batch-1', 'tab-2').id).toBe('batch-1');
    });
});

describe('BridgeService sending', () => {
    it('retries a failed send', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        transport.failNextSends(new Error('blip'));
        service.reply('batch-1', 'tab-1', { text: 'hello' });
        await vi.advanceTimersByTimeAsync(999);
        expect(transport.sent()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(transport.sent()).toEqual(['hello']);
    });

    it('still sends the reply when read receipts and typing fail', async () => {
        setup({ realistic: { preset: 'quick' } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        transport.presenceError = new Error('presence failed');
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'one\n\ntwo' });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(transport.sent()).toEqual(['one', 'two']);
    });

    it('drops the rest of a reply when a bubble keeps failing', async () => {
        setup({ realistic: { preset: 'quick' } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        transport.failNextSends(new Error('1'), new Error('2'), new Error('3'));
        service.reply('batch-1', 'tab-1', { text: 'one\n\ntwo' });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(transport.sent()).toEqual([]);
    });
});

describe('BridgeService config changes', () => {
    it('disabling the bridge drops everything and disconnects', async () => {
        setup({ realistic: { preset: 'natural' } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'hello' });
        await service.disconnect();
        expect(transport.getStatus().state).toBe('disabled');
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(transport.sent()).toEqual([]);
        expect(service.status()).toMatchObject({ enabled: false, pendingBatches: 0, queuedTasks: 0 });
    });

    it('removing a contact cancels its batches', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        transport.receive(BOB, 'yo');
        await vi.advanceTimersByTimeAsync(1_000);
        await config.update((draft) => {
            draft.contacts = draft.contacts.filter((c) => c.id !== ALICE);
        });
        expect(events).toContainEqual({ type: 'batch-dropped', batchId: 'batch-1', contactId: ALICE, reason: 'cancelled' });
        expect(offered().at(-1)?.contactId).toBe(BOB);
    });

    it('connect re-enables and reconnects', async () => {
        setup({ enabled: false });
        await service.connect();
        expect(config.get().enabled).toBe(true);
        expect(transport.getStatus().state).toBe('connected');
    });

    it('logout unlinks and disables', async () => {
        setup();
        await service.logout();
        expect(transport.getStatus().state).toBe('logged_out');
        expect(config.get().enabled).toBe(false);
    });
});

describe('BridgeService close', () => {
    it('sends queued bubbles immediately, disconnects and leaves no timers', async () => {
        setup({ realistic: { preset: 'busy' } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed('batch-1');
        service.reply('batch-1', 'tab-1', { text: 'one\n\ntwo' });
        transport.receive(BOB, 'pending');
        await service.close();
        expect(transport.sent()).toEqual(['one', 'two']);
        expect(transport.getStatus().state).toBe('disabled');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('is idempotent and ignores later messages', async () => {
        setup();
        await service.close();
        await service.close();
        transport.receive(ALICE, 'late');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(offered()).toEqual([]);
    });
});

describe('BridgeService while the contact is typing', () => {
    const sends = () => transport.calls.flatMap((c) => (c.kind === 'sendText' ? [`${c.text}@${String(c.at - 1_000_000)}`] : []));

    it('does not hand their messages over until they have finished', async () => {
        setup();
        transport.receive(ALICE, 'so I was thinking');
        expect(transport.watched).toEqual([ALICE]);
        await vi.advanceTimersByTimeAsync(500);
        transport.contactTyping(ALICE, true);
        for (let i = 0; i < 6; i++) {
            await vi.advanceTimersByTimeAsync(10_000);
            transport.contactTyping(ALICE, true); // WhatsApp repeats it
        }
        expect(offered()).toEqual([]);
        transport.receive(ALICE, 'we should go on Friday');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered().map((b) => b.text)).toEqual(['so I was thinking\nwe should go on Friday']);
    });

    it('carries on if the notice that they stopped gets lost', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        transport.contactTyping(ALICE, true);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(offered()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()).toHaveLength(1);
    });

    it('holds a written reply, hides "typing\u2026", then finishes it at a natural pace', async () => {
        setup({ realistic: { preset: 'quick' }, splitter: { minBubbleChars: 0 } });
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        const batch = claimed(offered()[0]!.id);
        await vi.advanceTimersByTimeAsync(12_000); // read, and "typing" shown
        expect(transport.calls.map((c) => c.kind)).toEqual(['markRead', 'setTyping']);
        transport.contactTyping(ALICE, true);
        service.reply(batch.id, 'tab-1', { text: 'first\n\nsecond' });
        transport.receive(BOB, 'unrelated'); // other people aren't held up
        await vi.advanceTimersByTimeAsync(20_000);
        expect(transport.sent()).toEqual([]);
        expect(transport.calls.at(-1)).toMatchObject({ kind: 'setTyping', state: 'paused' });
        expect(offered().map((b) => b.contactId)).toEqual([ALICE, BOB]);

        const released = Date.now() - 1_000_000;
        transport.contactTyping(ALICE, false);
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.calls.at(-1)).toMatchObject({ kind: 'setTyping', state: 'typing' });
        await vi.advanceTimersByTimeAsync(60_000);
        const [first, second] = sends().map((s) => s.split('@')) as [[string, string], [string, string]];
        expect([first[0], second[0]]).toEqual(['first', 'second']);
        expect(Number(first[1]) - released).toBeGreaterThanOrEqual(1_500);
        expect(Number(first[1]) - released).toBeLessThanOrEqual(4_000);
        expect(Number(second[1]) - Number(first[1])).toBeGreaterThan(1_000); // not a burst
    });

    it('does not ask a character to text first someone who is typing', () => {
        setup();
        const job = { kind: 'initiate' as const, prompt: '?', answered: () => null, sent: vi.fn(), failed: vi.fn() };
        transport.contactTyping(ALICE, true);
        expect(service.startJob(ALICE, { transport: 'fake', id: 'a' }, job)).toBe(false);
        transport.contactTyping(ALICE, false);
        expect(service.startJob(ALICE, { transport: 'fake', id: 'a' }, job)).toBe(true);
    });

    it('can be switched off, which also lets go of anything waiting', async () => {
        setup();
        transport.receive(ALICE, 'hi');
        transport.contactTyping(ALICE, true);
        await vi.advanceTimersByTimeAsync(5_000);
        await config.update((draft) => {
            draft.inbound.waitWhileTyping = false;
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()).toHaveLength(1);

        transport.receive(BOB, 'hi');
        transport.contactTyping(BOB, true);
        expect(transport.watched).toEqual([ALICE]);
        service.fail(offered()[0]!.id, 'nobody', 'x');
        claimed(offered()[0]!.id);
        service.fail(offered()[0]!.id, 'tab-1', 'x');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered()).toHaveLength(2);
    });

    it('sends a held reply at shutdown, and nothing to a contact switched off meanwhile', async () => {
        setup();
        for (const id of [ALICE, BOB]) transport.receive(id, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        for (const [i, id] of [ALICE, BOB].entries()) {
            claimed(offered()[i]!.id);
            transport.contactTyping(id, true);
            service.reply(offered()[i]!.id, 'tab-1', { text: `reply ${String(i)}` });
        }
        await vi.advanceTimersByTimeAsync(5_000);
        expect(transport.sent()).toEqual([]);
        await config.update((draft) => {
            draft.contacts[1]!.enabled = false;
        });
        await vi.advanceTimersByTimeAsync(10_000);
        await service.close();
        expect(transport.sent()).toEqual(['reply 0']);
    });
});

describe('BridgeService when the contact interrupts', () => {
    const REPLY = 'first\n\nsecond\n\nthird';

    /** The contact writes and the character answers, with the reply still to be sent. */
    async function answer(text: string, reply: string): Promise<BatchView> {
        transport.receive(ALICE, text);
        await vi.advanceTimersByTimeAsync(1_000);
        const batch = claimed(offered().at(-1)!.id);
        service.reply(batch.id, 'tab-1', { text: reply });
        return batch;
    }

    async function untilSent(count: number): Promise<void> {
        for (let i = 0; i < 600 && transport.sent().length < count; i++) await vi.advanceTimersByTimeAsync(100);
        expect(transport.sent()).toHaveLength(count);
    }

    beforeEach(() => {
        setup({ realistic: { preset: 'quick', note: 'Keep it short.' }, splitter: { minBubbleChars: 0 } });
    });

    it('stops the rest, and tells the character with its next reply only', async () => {
        const normal = await answer('hi', REPLY);
        expect(normal).toMatchObject({ note: 'Keep it short.', interrupted: null });
        await untilSent(1);

        const next = await answer('wait what', 'ok so');
        expect(next.interrupted).toEqual({ original: REPLY, received: 'first' });
        expect(next.note).toMatch(/^Keep it short\.\n\[\{\{user\}\} cut in[^]*second\n\nthird/);
        await untilSent(2);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(transport.sent()).toEqual(['first', 'ok so']);

        expect(await answer('cool', 'yep')).toMatchObject({ note: 'Keep it short.', interrupted: null });
    });

    it('takes the reply back if they text before any of it was sent, and hides "typing\u2026"', async () => {
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed(offered()[0]!.id);
        await vi.advanceTimersByTimeAsync(12_000);
        expect(transport.calls.at(-1)).toMatchObject({ state: 'typing' });
        service.reply(offered()[0]!.id, 'tab-1', { text: 'a reply long enough that it takes a while to type out' });
        transport.receive(ALICE, 'actually never mind');
        expect(transport.calls.at(-1)).toMatchObject({ state: 'paused' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered().at(-1)).toMatchObject({ text: 'actually never mind', interrupted: { received: null } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(transport.sent()).toEqual([]);
    });

    it('counts a message that arrived while the reply was being written', async () => {
        transport.receive(ALICE, 'hi');
        await vi.advanceTimersByTimeAsync(1_000);
        claimed(offered()[0]!.id);
        transport.receive(ALICE, 'also');
        await vi.advanceTimersByTimeAsync(1_000);
        service.reply(offered()[0]!.id, 'tab-1', { text: REPLY });
        expect(claimed(offered().at(-1)!.id)).toMatchObject({ text: 'also', interrupted: { original: REPLY, received: null } });
    });

    it('still gets something out to someone who never stops texting', async () => {
        const long = 'this one takes a good few seconds to type';
        for (let i = 0; i < 12; i++) await answer(`message ${String(i)}`, `${long} ${String(i)}\n\nand more`);
        await vi.advanceTimersByTimeAsync(120_000);
        const sent = transport.sent();
        expect(sent.length).toBeGreaterThanOrEqual(6); // at least every other reply
        expect(sent.at(-1)).toBe('and more'); // the last one was left alone
        expect(sent.filter((t) => t === 'and more')).toHaveLength(1);
    });

    it('does not call a failed send an interruption', async () => {
        transport.failNextSends(...[1, 2, 3].map((n) => new Error(`down ${String(n)}`)));
        await answer('hi', REPLY);
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await answer('hello?', 'sorry')).interrupted).toBeNull();
    });

    it('forgets about it when the contact gets another character', async () => {
        await answer('hi', REPLY);
        await untilSent(1);
        transport.receive(ALICE, 'wait');
        await config.update((draft) => {
            draft.contacts[0]!.characterAvatar = 'Other.png';
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(offered().at(-1)).toMatchObject({ text: 'wait', note: 'Keep it short.', interrupted: null });
    });

    it('does not ask the character to text first while its texts are still going out', async () => {
        await answer('hi', REPLY);
        const job = { kind: 'initiate' as const, prompt: '?', answered: () => null, sent: vi.fn(), failed: vi.fn() };
        expect(service.startJob(ALICE, { transport: 'fake', id: 'a' }, job)).toBe(false);
        await untilSent(3);
        expect(service.startJob(ALICE, { transport: 'fake', id: 'a' }, job)).toBe(true);
    });
});

describe('BridgeService with the auto style', () => {
    beforeEach(() => {
        setup({ realistic: { preset: 'auto' } });
    });

    const reads = () => transport.calls.filter((c) => c.kind === 'markRead');

    /** The contact writes, and the character answers as soon as it's asked. Returns what happened, in ms after the message. */
    async function exchange(text: string): Promise<{ readAfter: number; typingAfter: number; replyAfter: number }> {
        const start = Date.now();
        const before = transport.calls.length;
        transport.receive(ALICE, text);
        await vi.advanceTimersByTimeAsync(1_000);
        const { id } = claimed(offered().at(-1)!.id);
        service.reply(id, 'tab-1', { text: 'ok!' });
        const replied = () => transport.calls.slice(before).some((c) => c.kind === 'sendText');
        for (let i = 0; i < 1_500 && !replied(); i++) await vi.advanceTimersByTimeAsync(100);
        const calls = transport.calls.slice(before);
        const after = (kind: string) => (calls.find((c) => c.kind === kind)?.at ?? NaN) - start;
        expect(calls.filter((c) => c.kind === 'markRead')).toHaveLength(1);
        return { readAfter: after('markRead'), typingAfter: after('setTyping'), replyAfter: after('sendText') };
    }

    it('takes half a minute to two minutes after a long gap, and seconds while chatting', async () => {
        for (let day = 0; day < 15; day++) {
            const first = await exchange('hey');
            expect(first.replyAfter).toBeGreaterThanOrEqual(28_000);
            expect(first.replyAfter).toBeLessThanOrEqual(120_000);

            await vi.advanceTimersByTimeAsync(40_000);
            const second = await exchange('how are you');
            expect(second.readAfter).toBeLessThanOrEqual(2_000);
            expect(second.typingAfter).toBeLessThanOrEqual(4_100);
            expect(second.replyAfter).toBeLessThanOrEqual(7_000);
            await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
        }
    });

    it('is in between after a medium gap', async () => {
        await exchange('hey');
        await vi.advanceTimersByTimeAsync(12 * 60_000);
        const { readAfter } = await exchange('back');
        expect(readAfter).toBeGreaterThan(5_000);
        expect(readAfter).toBeLessThan(40_000);
    });

    it('does not start the wait again when they text twice', async () => {
        transport.receive(ALICE, 'hey');
        await vi.advanceTimersByTimeAsync(1_000);
        service.reply(claimed(offered()[0]!.id).id, 'tab-1', { text: 'hi!' });
        await vi.advanceTimersByTimeAsync(19_000);
        expect(reads()).toEqual([]);
        transport.receive(ALICE, 'you there?');
        await vi.advanceTimersByTimeAsync(1_000);
        service.reply(claimed(offered().at(-1)!.id).id, 'tab-1', { text: 'yes sorry!' });
        await vi.advanceTimersByTimeAsync(76_000); // 97 s after the first message
        expect(reads().flatMap((c) => c.ids)).toEqual(['msg-1', 'msg-2']);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(transport.sent()).toEqual(['yes sorry!']);
    });

    it('sees messages as they arrive while the chat is open, each once', async () => {
        await exchange('hey');
        const before = reads().length;
        transport.receive(ALICE, 'so');
        await vi.advanceTimersByTimeAsync(900);
        transport.receive(ALICE, 'guess what');
        await vi.advanceTimersByTimeAsync(30_000);
        // Read although nothing has picked the messages up yet.
        expect(reads().slice(before).flatMap((c) => c.ids)).toEqual(['msg-2', 'msg-3']);
        service.reply(claimed(offered().at(-1)!.id).id, 'tab-1', { text: 'what' });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(reads()).toHaveLength(before + 2);
        expect(transport.sent().at(-1)).toBe('what');
    });

    it('is quick when they answer a text the character started', async () => {
        const job = { kind: 'initiate' as const, prompt: '?', answered: (t: string) => t, sent: vi.fn(), failed: vi.fn() };
        service.startJob(ALICE, { transport: 'fake', id: `${ALICE}@fake` }, job);
        const { id } = claimed(offered().at(-1)!.id);
        service.answer(id, 'tab-1', 'morning!');
        service.reply(id, 'tab-1', { text: 'morning!' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(transport.sent()).toEqual(['morning!']);
        expect((await exchange('morning x')).replyAfter).toBeLessThanOrEqual(7_000);
    });

    it('treats a new character as not having the chat open', async () => {
        await exchange('hey');
        await config.update((draft) => {
            draft.contacts[0]!.characterAvatar = 'Other.png';
        });
        expect((await exchange('hello?')).readAfter).toBeGreaterThanOrEqual(25_000);
    });
});
