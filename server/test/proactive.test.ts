import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BatchView, type BridgeEvent, BridgeService } from '../src/core/bridge-service.js';
import { ProactiveCoordinator } from '../src/core/proactive.js';
import { type ContactState, EMPTY_STATE } from '../src/core/proactive-planner.js';
import { FileProactiveStore, type ProactiveStore } from '../src/core/proactive-store.js';
import { createRng } from '../src/core/random.js';
import { systemScheduler } from '../src/core/scheduler.js';
import { FakeTransport } from '../src/transport/fake.js';
import { silentLogger } from '../src/util/logger.js';
import { idSequence, makeConfig, MemoryConfig } from './helpers.js';

const ALICE = '+447700900123';
const BOB = '+447700900456';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MORNING = Date.parse('2026-11-10T09:00:00Z');

class MemoryStore implements ProactiveStore {
    readonly states = new Map<string, ContactState>();
    get = (id: string): ContactState => this.states.get(id) ?? EMPTY_STATE;
    set = (id: string, state: ContactState): void => void this.states.set(id, state);
    delete = (id: string): void => void this.states.delete(id);
}

let transport: FakeTransport;
let config: MemoryConfig;
let service: BridgeService;
let coordinator: ProactiveCoordinator;
let store: MemoryStore;
let events: BridgeEvent[];
let page: boolean;

function setup(proactive: Record<string, unknown> = {}, preset = 'off'): void {
    transport = new FakeTransport();
    config = new MemoryConfig(
        makeConfig({
            enabled: true,
            contacts: [
                { id: ALICE, characterAvatar: 'Seraphina.png', chatFile: 'chat-a', proactive: true },
                { id: BOB, characterAvatar: 'Sensei.png', chatFile: 'chat-b' },
            ],
            realistic: { preset },
            inbound: { quietMs: 1_000 },
            proactive: { timeZone: 'Europe/London', dailyMoments: false, followUps: false, ...proactive },
        }),
    );
    service = new BridgeService({
        transport, config, scheduler: systemScheduler, rng: createRng(1), logger: silentLogger, newId: idSequence(), sendRetryDelaysMs: [],
    });
    store = new MemoryStore();
    page = true;
    coordinator = new ProactiveCoordinator({
        host: service, config, store, scheduler: systemScheduler, rng: createRng(1), logger: silentLogger, newId: idSequence('f'), hasPage: () => page,
    });
    events = [];
    service.onEvent((event) => events.push(event));
    service.start();
    coordinator.start();
}

const offers = (): BatchView[] => events.flatMap((e) => (e.type === 'batch' ? [e.batch] : []));
const latest = (): BatchView => offers().at(-1)!;

/** The contact writes and the character answers. */
async function chat(contact = ALICE): Promise<void> {
    transport.receive(contact, 'hi');
    await vi.advanceTimersByTimeAsync(1_000);
    service.claim(latest().id, 'page');
    service.reply(latest().id, 'page', { text: 'hello' });
    await vi.advanceTimersByTimeAsync(0);
}

/** Make a check-in due and wait for the character to be asked. */
async function dueCheckIn(): Promise<BatchView> {
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    store.set(ALICE, { ...store.get(ALICE), checkInAt: Date.now() });
    await vi.advanceTimersByTimeAsync(MINUTE);
    return latest();
}

beforeEach(() => {
    vi.useFakeTimers({ now: MORNING });
});

afterEach(async () => {
    coordinator.close();
    await service.close();
    vi.useRealTimers();
});

describe('texting first', () => {
    it('asks the character, then sends what it writes with normal pacing', async () => {
        setup({}, 'quick');
        await chat();
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        const before = transport.sent().length;
        const calls = transport.calls.length;
        const job = await dueCheckIn();
        expect(job).toMatchObject({ kind: 'initiate', contactId: ALICE, chatFile: 'chat-a', text: '', messageCount: 0 });
        expect(job.prompt).toContain('{{user}} last texted 2 hours ago.');

        service.claim(job.id, 'page');
        expect(service.answer(job.id, 'page', 'hey, still on for later?')).toEqual({ ok: true, send: true, text: 'hey, still on for later?' });
        service.reply(job.id, 'page', { text: 'ignored: only the accepted text is sent' });
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        expect(transport.sent().slice(before)).toEqual(['hey, still on for later?']);
        expect(transport.calls.slice(calls).map((c) => c.kind)).toEqual(['setTyping', 'sendText']); // no read receipt
        expect(store.get(ALICE)).toMatchObject({ unanswered: 1, sent: [expect.any(Number)] });
        expect(coordinator.status()).toEqual([
            {
                contactId: ALICE, state: 'ready', sentToday: 1, maxPerDay: 2, followUps: [],
                lastAsked: { at: expect.any(Number) as number, result: 'texted' },
            },
        ]);
    });

    it('sends nothing when the character would not text, or only narrates', async () => {
        setup();
        await chat();
        for (const answer of ['NO_MESSAGE', '*thinks about texting*']) {
            const job = await dueCheckIn();
            service.claim(job.id, 'page');
            expect(service.answer(job.id, 'page', answer)).toEqual({ ok: true, send: false });
            expect(service.reply(job.id, 'page', { text: 'sneaky' })).toEqual({ ok: false, reason: 'not-claimed' });
            expect(coordinator.status()[0]?.lastAsked?.result).toBe(answer === 'NO_MESSAGE' ? 'declined' : 'failed');
        }
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(transport.sent()).toEqual(['hello']);
        expect(store.get(ALICE)).toMatchObject({ unanswered: 0, sent: [] });
    });

    it('never texts contacts it is off for, or who have not messaged', async () => {
        setup();
        await chat(BOB);
        store.set(BOB, { ...store.get(BOB), checkInAt: Date.now() + 2 * HOUR });
        store.set(ALICE, { ...EMPTY_STATE, checkInAt: Date.now() + 2 * HOUR });
        const seen = offers().length;
        await vi.advanceTimersByTimeAsync(3 * HOUR);
        expect(offers().length).toBe(seen);
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: false, reason: 'never-messaged' });
        expect(coordinator.tryNow(BOB)).toEqual({ ok: false, reason: 'unknown-contact' });
        expect(coordinator.status()[0]).toMatchObject({ state: 'never-messaged' });
    });

    it('gives way to a real message that arrives before the character was asked', async () => {
        setup();
        await chat();
        const job = await dueCheckIn();
        transport.receive(ALICE, 'hey you');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(latest()).toMatchObject({ kind: 'reply', text: 'hey you' });
        expect(service.claim(job.id, 'page')).toEqual({ ok: false, reason: 'unknown-batch' });
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: false, reason: 'busy' });
    });

    it('drops what the character wrote if the contact texted while it was thinking', async () => {
        setup();
        await chat();
        const job = await dueCheckIn();
        service.claim(job.id, 'page');
        await vi.advanceTimersByTimeAsync(500);
        transport.receive(ALICE, 'hey you');
        expect(service.answer(job.id, 'page', 'morning!')).toEqual({ ok: true, send: false });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(latest()).toMatchObject({ kind: 'reply', text: 'hey you' });
        expect(transport.sent()).toEqual(['hello']);
    });

    it('waits for a page to ask, and recovers when one never answers', async () => {
        setup();
        await chat();
        page = false;
        const seen = offers().length;
        await dueCheckIn();
        expect(offers().length).toBe(seen);
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: false, reason: 'no-page' });

        page = true;
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(latest().kind).toBe('initiate');
        await vi.advanceTimersByTimeAsync(4 * MINUTE); // nobody claims it
        expect(service.status().pendingBatches).toBe(0);
        expect(store.get(ALICE).checkInAt).toBeGreaterThan(Date.now() + HOUR);
        await chat(); // replies still work
        expect(transport.sent().at(-1)).toBe('hello');
    });

    it('stops after two ignored messages until the contact writes again', async () => {
        setup({ minGapMs: HOUR });
        await chat();
        for (let i = 0; i < 2; i++) {
            const job = await dueCheckIn();
            service.claim(job.id, 'page');
            service.answer(job.id, 'page', `ping ${String(i)}`);
            service.reply(job.id, 'page', { text: '' });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.sent()).toEqual(['hello', 'ping 0', 'ping 1']);
        expect(coordinator.status()[0]).toMatchObject({ state: 'unanswered' });
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: false, reason: 'unanswered' });
        await chat();
        expect(coordinator.status()[0]).toMatchObject({ state: 'ready' });
    });

    it('tries on request, skipping only the timing limits', async () => {
        setup();
        await chat();
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: true });
        expect(latest().kind).toBe('initiate');
        expect(coordinator.tryNow(ALICE)).toEqual({ ok: false, reason: 'busy' });
    });
});

describe('follow-ups', () => {
    it('notes something to ask about after a conversation, then asks', async () => {
        setup({ followUps: true });
        await chat();
        await vi.advanceTimersByTimeAsync(31 * MINUTE);
        const look = latest();
        expect(look.kind).toBe('reflect');
        service.claim(look.id, 'page');
        expect(service.answer(look.id, 'page', '2026-11-10 15:00 | how the exam went')).toEqual({ ok: true, send: false });
        expect(coordinator.status()[0]?.followUps).toEqual([{ at: Date.parse('2026-11-10T15:00:00Z'), topic: 'how the exam went' }]);
        expect(transport.sent()).toEqual(['hello']);

        vi.setSystemTime(Date.parse('2026-11-10T15:00:00Z'));
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(latest().prompt).toContain('how the exam went');

        coordinator.clearFollowUps(ALICE);
        expect(coordinator.status()[0]?.followUps).toEqual([]);
    });
});

describe('changing contacts', () => {
    it('forgets a removed contact, and starts over with a new character', async () => {
        setup();
        await chat();
        await config.update((draft) => {
            draft.contacts[0]!.characterAvatar = 'Other.png';
        });
        expect(coordinator.status()[0]).toMatchObject({ state: 'never-messaged' });
        await config.update((draft) => {
            draft.contacts.shift();
        });
        expect(store.states.has(ALICE)).toBe(false);
    });
});

describe('FileProactiveStore', () => {
    let dir: string;
    beforeEach(async () => {
        vi.useRealTimers();
        setup();
        dir = await mkdtemp(path.join(os.tmpdir(), 'whatschat-proactive-'));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it('survives a restart, privately, and leaves no temp files', async () => {
        const file = path.join(dir, 'proactive.json');
        const first = new FileProactiveStore(file, silentLogger);
        await first.load();
        const state: ContactState = {
            ...EMPTY_STATE, replyTo: { transport: 'fake', id: 'x' }, lastInboundAt: 1, sent: [2],
            daily: { date: '2026-11-10', morningAt: null, eveningAt: 5 }, followUps: [{ id: 'a', at: 9, topic: 't', attempts: 0 }],
        };
        first.set(ALICE, EMPTY_STATE);
        first.set(ALICE, state);
        await first.flush();
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(await readdir(dir)).toEqual(['proactive.json']);

        const second = new FileProactiveStore(file, silentLogger);
        await second.load();
        expect(second.get(ALICE)).toEqual(state);
        second.delete(ALICE);
        await second.flush();
        await first.load();
        expect(first.get(ALICE)).toEqual(EMPTY_STATE);
    });

    it('starts afresh from an unusable file', async () => {
        const file = path.join(dir, 'proactive.json');
        await writeFile(file, '{"version":1,"contacts":{"x":{"sent":"lots"}}}');
        const broken = new FileProactiveStore(file, silentLogger);
        await broken.load();
        expect(broken.get('x')).toEqual(EMPTY_STATE);
    });
});
