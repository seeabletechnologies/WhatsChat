import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Logger } from '../util/logger.js';
import { type ContactState, EMPTY_STATE } from './proactive-planner.js';

const time = z.number().int();
const stateSchema = z.object({
    replyTo: z.object({ transport: z.string(), id: z.string() }).nullable().default(null),
    lastInboundAt: time.nullable().default(null),
    lastActivityAt: time.nullable().default(null),
    unanswered: z.number().int().min(0).default(0),
    sent: z.array(time).default([]),
    checkInAt: time.nullable().default(null),
    daily: z
        .object({ date: z.string(), morningAt: time.nullable(), eveningAt: time.nullable() })
        .nullable()
        .default(null),
    followUps: z
        .array(z.object({ id: z.string(), at: time, topic: z.string(), attempts: z.number().int().min(0) }))
        .default([]),
    reflectAt: time.nullable().default(null),
    reflectAttempts: z.number().int().min(0).default(0),
});
const fileSchema = z.object({ version: z.literal(1), contacts: z.record(z.string(), stateSchema) });

/** Per-contact state kept across restarts, so limits and planned moments survive them. */
export interface ProactiveStore {
    get(contactId: string): ContactState;
    set(contactId: string, state: ContactState): void;
    delete(contactId: string): void;
}

/** JSON file (0600). Saves are atomic and serialised; a burst of changes is written once. */
export class FileProactiveStore implements ProactiveStore {
    private readonly states = new Map<string, ContactState>();
    private writing: Promise<void> = Promise.resolve();
    private dirty = false;

    constructor(
        private readonly filePath: string,
        private readonly logger: Logger,
    ) {}

    async load(): Promise<void> {
        this.states.clear();
        let text: string;
        try {
            text = await readFile(this.filePath, 'utf8');
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                this.logger.warn('Could not read the text-first state; starting afresh', error);
            }
            return;
        }
        try {
            const file = fileSchema.parse(JSON.parse(text));
            for (const [id, state] of Object.entries(file.contacts)) this.states.set(id, state);
        } catch (error) {
            // Losing this only means contacts must message once more before being texted first.
            this.logger.warn('The text-first state file is unusable; starting afresh', error);
        }
    }

    get(contactId: string): ContactState {
        return this.states.get(contactId) ?? EMPTY_STATE;
    }

    set(contactId: string, state: ContactState): void {
        this.states.set(contactId, state);
        this.save();
    }

    delete(contactId: string): void {
        if (this.states.delete(contactId)) this.save();
    }

    /** Resolves once everything is on disk. */
    async flush(): Promise<void> {
        await this.writing;
    }

    private save(): void {
        if (this.dirty) return;
        this.dirty = true;
        this.writing = this.writing.then(async () => {
            this.dirty = false;
            try {
                await mkdir(path.dirname(this.filePath), { recursive: true });
                const temp = `${this.filePath}.${String(process.pid)}.tmp`;
                const body = JSON.stringify({ version: 1, contacts: Object.fromEntries(this.states) }, null, 2);
                await writeFile(temp, `${body}\n`, { encoding: 'utf8', mode: 0o600 });
                await rename(temp, this.filePath);
            } catch (error) {
                this.logger.error('Could not save the text-first state', error);
            }
        });
    }
}
