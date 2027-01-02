import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Logger } from '../util/logger.js';

const time = z.number().int().min(0);

export const NOTE_MAX_CHARS = 1_000;
export const noteTextSchema = z.string().trim().min(1).max(NOTE_MAX_CHARS);

export const newNoteSchema = z.object({
    /** When the message this note comes from was sent. */
    at: time,
    /** When the last of its messages was sent, if it covers a stretch of time. */
    until: time.optional(),
    text: noteTextSchema,
});
export type NewNote = z.infer<typeof newNoteSchema>;

const noteSchema = newNoteSchema.extend({ id: z.string().min(1) });
export type Note = z.infer<typeof noteSchema>;

const chatNotesSchema = z.object({
    /** Everything sent up to this moment has been read for notes. Null = nothing yet. */
    readTo: time.nullable(),
    notes: z.array(noteSchema),
});
export type ChatNotes = z.infer<typeof chatNotesSchema>;

const fileSchema = chatNotesSchema.extend({ version: z.literal(1), characterAvatar: z.string(), chatFile: z.string() });

export interface ChatRef {
    readonly characterAvatar: string;
    readonly chatFile: string;
}

export interface NotesChange {
    /** Mark the chat as read from `from` to `to`. Refused if it has since been read from elsewhere. */
    readonly read?: { readonly from: number | null; readonly to: number } | undefined;
    readonly add?: readonly NewNote[] | undefined;
    /** Ids of notes to delete. Unknown ids are ignored. */
    readonly remove?: readonly string[] | undefined;
    readonly edit?: { readonly id: string; readonly text: string } | undefined;
}

export type NotesChangeResult = { readonly ok: true; readonly chat: ChatNotes } | { readonly ok: false; readonly reason: 'out-of-date' };

const EMPTY: ChatNotes = { readTo: null, notes: [] };

/**
 * Dated notes of what happened in each chat, one JSON file (0600) per chat. Changes are applied
 * one at a time and written atomically, because the hidden copy can be adding notes while
 * someone edits them in the panel.
 */
export class NotesStore {
    private chain: Promise<unknown> = Promise.resolve();
    private tempCounter = 0;

    constructor(
        private readonly dir: string,
        private readonly logger: Logger,
        private readonly newId: () => string,
    ) {}

    get(chat: ChatRef): Promise<ChatNotes> {
        return this.enqueue(() => this.read(chat));
    }

    change(chat: ChatRef, change: NotesChange): Promise<NotesChangeResult> {
        return this.enqueue(async () => {
            const current = await this.read(chat);
            if (change.read && change.read.from !== current.readTo) return { ok: false, reason: 'out-of-date' };
            const remove = new Set(change.remove);
            const notes = current.notes
                .filter((note) => !remove.has(note.id))
                .map((note) => (note.id === change.edit?.id ? { ...note, text: change.edit.text } : note))
                .concat((change.add ?? []).map((note) => ({ ...note, id: this.newId() })))
                .sort((a, b) => a.at - b.at);
            const next: ChatNotes = { readTo: change.read?.to ?? current.readTo, notes };
            await this.write(chat, next);
            return { ok: true, chat: next };
        });
    }

    /** Forget the notes, so the chat is read again from the start. */
    clear(chat: ChatRef): Promise<void> {
        return this.enqueue(() => rm(this.file(chat), { force: true }));
    }

    /** Resolves once every change so far is on disk. */
    async flush(): Promise<void> {
        await this.chain;
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const result = this.chain.then(task);
        this.chain = result.catch(() => undefined);
        return result;
    }

    /** Chat names come from people and characters, so the file is named after a hash instead. */
    private file(chat: ChatRef): string {
        const hash = createHash('sha256').update(`${chat.characterAvatar}\0${chat.chatFile}`).digest('hex');
        return path.join(this.dir, `${hash.slice(0, 32)}.json`);
    }

    private async read(chat: ChatRef): Promise<ChatNotes> {
        const file = this.file(chat);
        let text: string;
        try {
            text = await readFile(file, 'utf8');
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return EMPTY;
            throw error;
        }
        try {
            const { readTo, notes } = fileSchema.parse(JSON.parse(text));
            return { readTo, notes };
        } catch (error) {
            const aside = `${file}.invalid-${new Date().toISOString().replace(/[:.]/g, '-')}`;
            this.logger.warn(`The notes for a chat are unusable. Moved them to ${aside} and starting again.`, error);
            await rename(file, aside);
            return EMPTY;
        }
    }

    private async write(chat: ChatRef, notes: ChatNotes): Promise<void> {
        await mkdir(this.dir, { recursive: true });
        const file = this.file(chat);
        const temp = `${file}.${String(process.pid)}.${String(++this.tempCounter)}.tmp`;
        const body = { version: 1, characterAvatar: chat.characterAvatar, chatFile: chat.chatFile, ...notes };
        await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        await rename(temp, file);
    }
}
