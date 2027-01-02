// @ts-check
/**
 * Gives the character a sense of time in chats linked to a contact. Before each reply it adds
 * send times, the current time and the dated notes to the prompt; after one, it has the AI write
 * notes on what's new. The notes live in the server plugin. The chat itself is never changed.
 */

import { ApiError } from './api-client.js';
import {
    MAX_MESSAGES,
    firstUnread,
    hasWords,
    isShorter,
    looksCutOff,
    notesPrompt,
    parseNotes,
    planCondense,
    planRead,
    readableMessages,
    renderNotes,
    resumeAt,
} from './notes.js';
import { addTimes, describeNow } from './times.js';

/**
 * @typedef {import('./api-client.js').ApiClient} ApiClient
 * @typedef {import('./api-client.js').ChatRef} ChatRef
 * @typedef {Extract<import('./api-client.js').NotesView, { linked: true }>} LinkedNotes
 * @typedef {import('./st-bridge.js').Bridge} Bridge
 * @typedef {{ retryAt: number, atMost: number }} Attempt How to go about a chat's next part:
 *   `retryAt`: wait for this many unread messages. `atMost`: read no more than this many at once.
 */

/** A reply never waits longer than this for the notes. */
const LOOKUP_TIMEOUT_MS = 5_000;
/** The newest messages are still in the prompt, and may yet be edited or cut short. */
const HOLD_BACK = 6;
/** After a failed attempt, wait for this many more messages before paying for another. */
const RETRY_AFTER = 10;
/** Parts get smaller after a bad answer, but not so small that the notes can't keep up. */
const FEWEST_MESSAGES = 5;
/** Survives reloads of the page: the hidden copy reloads after every quiet spell. */
const ATTEMPTS_KEY = 'whatschat.notesAttempts';

/** The AI answered, but there was nothing usable in it. */
class BadAnswerError extends Error {}

export class ChatMemory {
    /**
     * @param {{
     *   api: Pick<ApiClient, 'getNotes' | 'changeNotes'>,
     *   bridge: Bridge,
     *   storage?: import('./worker.js').SmallStorage | undefined,
     *   now?: () => number,
     *   lookupTimeoutMs?: number,
     * }} deps
     */
    constructor(deps) {
        this.api = deps.api;
        this.bridge = deps.bridge;
        this.now = deps.now ?? (() => Date.now());
        this.lookupTimeoutMs = deps.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS;
        /** The contact being answered right now: their new chat may not be linked yet. */
        this.answering = '';
        this.writing = false;
        this.storage = deps.storage;
        /** @type {Record<string, Attempt>} By chat. */
        this.attempts = {};
        try {
            this.attempts = JSON.parse(this.storage?.getItem(ATTEMPTS_KEY) ?? '{}');
        } catch {
            // Only costs an extra attempt.
        }
    }

    /** @param {string} key @param {Attempt} attempt */
    setAttempt(key, attempt) {
        this.attempts[key] = attempt;
        this.storage?.setItem(ATTEMPTS_KEY, JSON.stringify(this.attempts));
    }

    /**
     * SillyTavern is about to build a prompt. `messages` are copies, so the chat stays as it is.
     * @param {STChatMessage[]} messages
     * @param {string} type 'normal', 'swipe', 'quiet'…
     */
    async beforePrompt(messages, type) {
        this.bridge.setTimeNote('');
        this.bridge.setMemories('');
        const open = this.bridge.getActiveChat();
        if (open?.kind !== 'character' || !open.chatFile) return;
        const view = await this.lookUp({ characterAvatar: open.characterAvatar, chatFile: open.chatFile, contactId: this.answering });
        if (!view) return;

        const now = this.now();
        const times = messages.map((message) => this.bridge.messageTime(message));
        const last = times.findLast((at) => at !== null) ?? null;
        if (view.keep) {
            // Notes from after the last message belong to messages that have been deleted.
            const notes = last === null ? [] : view.notes.filter((note) => note.at <= last);
            this.bridge.setMemories(renderNotes(notes, { now, timeZone: view.timeZone }));
        }
        if (!view.times) return;
        addTimes(messages, times, view.timeZone);
        // Quiet prompts are questions, and ours already say what time it is.
        if (type === 'quiet') return;
        const lastText = messages.findLastIndex((message) => message.is_user && !message.is_system);
        this.bridge.setTimeNote(describeNow(now, view.timeZone, times[lastText] ?? null));
    }

    /**
     * Write notes if enough new messages have built up. Never throws: it's a bonus after a reply.
     * @param {ChatRef} chat
     */
    async afterReply(chat) {
        if (this.writing) return;
        try {
            await this.write(chat, false);
        } catch (error) {
            console.warn('[WhatsChat] Could not write notes', error);
        }
    }

    /**
     * Write notes on everything that hasn't been read yet, because someone asked for it.
     * @param {ChatRef} chat
     * @param {(progress: { read: number, total: number }) => void} [onProgress]
     */
    async catchUp(chat, onProgress) {
        if (this.writing) throw new Error('Notes are already being written. Try again in a minute.');
        return this.write(chat, true, onProgress);
    }

    /**
     * @param {ChatRef} chat
     * @param {boolean} everything
     * @param {(progress: { read: number, total: number }) => void} [onProgress]
     * @returns {Promise<number>} How many notes were added
     */
    async write(chat, everything, onProgress) {
        this.writing = true;
        try {
            let view = await this.api.getNotes(chat);
            if (!view.linked || (!view.keep && !everything)) return 0;
            const saved = await this.bridge.readChat(chat);
            const messages = readableMessages(saved.messages, saved.messages.map((message) => this.bridge.messageTime(message)));
            const key = `${chat.characterAvatar}/${chat.chatFile}`;
            const options = everything ? { atLeast: 1, holdBack: 0 } : { atLeast: view.every, holdBack: HOLD_BACK };
            let added = 0;
            for (;;) {
                const unread = messages.length - firstUnread(messages, view.readTo);
                const attempt = this.attempts[key] ?? { retryAt: 0, atMost: MAX_MESSAGES };
                const part = planRead(messages, view.readTo, { ...options, atMost: attempt.atMost });
                if (!part || (!everything && unread < attempt.retryAt)) break;
                const retryAt = unread + RETRY_AFTER;
                this.setAttempt(key, { ...attempt, retryAt }); // stands if anything below fails
                const fewer = Math.max(FEWEST_MESSAGES, Math.floor((part.to - part.from) / 2));

                let { to } = part;
                let answer;
                try {
                    answer = await this.ask(
                        notesPrompt({ ...part, messages, notes: view.notes, timeZone: view.timeZone, userName: this.bridge.userName(), charName: saved.characterName }),
                        messages.slice(part.from, part.to),
                    );
                    // What the AI didn't get to is still unread.
                    if (answer.cutOff) to = resumeAt(messages, part.from, part.from + answer.upTo);
                    if (to === part.from) throw new BadAnswerError(ranOutOfRoom(answer.limit));
                } catch (error) {
                    // This part may be too much at once, so the next attempt reads less of it.
                    if (error instanceof BadAnswerError) this.setAttempt(key, { retryAt, atMost: fewer });
                    throw error;
                }
                const readTo = messages[to - 1]?.at ?? 0;
                const notes = answer.cutOff ? answer.notes.filter((note) => note.at <= readTo) : answer.notes;
                const changed = await this.api.changeNotes(chat, { read: { from: view.readTo, to: readTo }, add: notes });
                // Another page got there first, or the notes were cleared meanwhile.
                if (!changed.ok) break;
                this.setAttempt(key, { retryAt: 0, atMost: answer.cutOff ? fewer : attempt.atMost });
                added += notes.length;
                view = { ...view, ...changed.chat };
                view = await this.condense(chat, view);
                onProgress?.({ read: to, total: messages.length });
                if (!everything) break; // the rest can wait for the next reply
            }
            return added;
        } finally {
            this.writing = false;
        }
    }

    /**
     * Shorten the older notes if there are a lot. Keeps them as they are if that doesn't work out.
     * @param {ChatRef} chat
     * @param {LinkedNotes} view
     * @returns {Promise<LinkedNotes>}
     */
    async condense(chat, view) {
        const plan = planCondense(view.notes, view.timeZone);
        if (!plan) return view;
        try {
            const { notes: shorter, upTo } = await this.ask(plan.prompt, plan.notes);
            const replaced = plan.notes.slice(0, upTo); // keep any the AI didn't get to
            if (!isShorter(shorter, replaced)) return view;
            const changed = await this.api.changeNotes(chat, { add: shorter, remove: replaced.map((note) => note.id) });
            return changed.ok ? { ...view, ...changed.chat } : view;
        } catch (error) {
            console.warn('[WhatsChat] Could not shorten the notes', error);
            return view;
        }
    }

    /**
     * @param {import('./notes.js').Prompt} prompt
     * @param {{ at: number, until?: number }[]} sources
     */
    async ask(prompt, sources) {
        await this.bridge.waitUntilIdle();
        const answer = await this.bridge.askPlainly(prompt);
        const cutOff = answer.cutOff ?? looksCutOff(answer.text);
        const read = parseNotes(answer.text, sources, cutOff);
        if (!read) throw new BadAnswerError(describeBadAnswer({ ...answer, cutOff }));
        return { ...read, cutOff, limit: answer.limit };
    }

    /**
     * @param {ChatRef} chat
     * @returns {Promise<LinkedNotes | null>} null for chats that aren't a contact's
     */
    async lookUp(chat) {
        try {
            const view = await this.api.getNotes(chat, this.lookupTimeoutMs);
            return view.linked ? view : null;
        } catch (error) {
            // Never hold up a reply. A 404 is an older or missing server part, which the panel reports.
            if (!(error instanceof ApiError && error.status === 404)) console.warn('[WhatsChat] Could not look up the notes', error);
            return null;
        }
    }
}

/** @param {{ text: string, cutOff: boolean, limit: number }} answer */
function describeBadAnswer({ text, cutOff, limit }) {
    if (limit === 0) return "The messages fill SillyTavern's whole context size, so there's no room for notes. Raise the context size.";
    if (cutOff || !hasWords(text)) return ranOutOfRoom(limit, cutOff);
    return "The AI's answer wasn't in the form asked for. Another try may help, or a different model.";
}

/** @param {number} limit @param {boolean} [sure] Whether the AI service said so */
function ranOutOfRoom(limit, sure = true) {
    return (
        `The AI ${sure ? 'ran' : 'probably ran'} out of room while thinking, before it could write the notes. ` +
        `It had ${String(limit)} tokens for both. Lower the reasoning effort in SillyTavern's AI settings, ` +
        'or raise the response length above that. If it already is, raise the context size.'
    );
}
