// @ts-check
/**
 * Talks to the WhatsChat server plugin: REST calls plus the event stream.
 */

export const API_BASE = '/api/plugins/whatschat';

/**
 * @typedef {object} BatchView
 * @property {string} id
 * @property {string} contactId
 * @property {string} contactLabel
 * @property {string | null} pushName
 * @property {string} characterAvatar
 * @property {string | null} chatFile
 * @property {string} text
 * @property {string | null} note
 * @property {number} messageCount
 * @property {number} receivedAt
 * @property {'reply' | 'initiate' | 'reflect'} kind "reply" answers messages. The others ask the
 *   character `prompt` quietly and post the answer back.
 * @property {string | null} prompt
 * @property {{ original: string, received: string | null } | null} interrupted These messages cut
 *   off the character's last reply, which should now read `received` (null = nothing was sent).
 */

/**
 * @typedef {object} ProactiveStatus
 * @property {string} contactId
 * @property {'ready' | 'never-messaged' | 'unanswered'} state
 * @property {number} sentToday
 * @property {number} maxPerDay
 * @property {{ at: number, topic: string }[]} followUps
 * @property {{ at: number, result: 'texted' | 'declined' | 'failed' }} [lastAsked]
 */

/**
 * @typedef {object} ChatRef
 * @property {string} characterAvatar
 * @property {string} chatFile
 * @property {string} [contactId] The contact being answered, whose new chat may not be saved yet
 */

/**
 * @typedef {object} ChatNotes
 * @property {number | null} readTo Everything sent up to then has been read for notes
 * @property {import('./notes.js').Note[]} notes Oldest first
 */

/**
 * @typedef {{ linked: false }
 *   | ({ linked: true, timeZone: string, times: boolean, keep: boolean, every: number } & ChatNotes)} NotesView
 */

/**
 * @typedef {object} NotesChange
 * @property {{ from: number | null, to: number }} [read]
 * @property {import('./notes.js').NewNote[]} [add]
 * @property {string[]} [remove]
 * @property {{ id: string, text: string }} [edit]
 */

/**
 * @typedef {object} TransportStatus
 * @property {'disabled' | 'connecting' | 'pairing' | 'connected' | 'reconnecting' | 'logged_out' | 'error'} state
 * @property {string} [pairingCode]
 * @property {string} [self]
 * @property {number} [attempt]
 * @property {number} [nextRetryAt]
 * @property {string} [error]
 */

/**
 * @typedef {object} BackgroundStatus
 * @property {boolean} enabled
 * @property {'off' | 'waiting' | 'starting' | 'running' | 'error'} state
 * @property {string} [error]
 * @property {string} [browserVersion]
 * @property {string} [url]
 * @property {number} [nextRetryAt]
 * @property {{ connected: boolean, api: string }} [ai]
 */

/**
 * @typedef {object} BridgeStatus
 * @property {string} [version] Missing from versions before 0.2.1
 * @property {boolean} enabled
 * @property {string} transportKind
 * @property {TransportStatus} transport
 * @property {number} pendingBatches
 * @property {number} queuedTasks
 * @property {BackgroundStatus} [background]
 * @property {ProactiveStatus[]} [proactive]
 */

/**
 * @typedef {object} StreamHandlers
 * @property {(status: BridgeStatus) => void} [status]
 * @property {(batch: BatchView) => void} [batch]
 * @property {(dropped: { batchId: string, contactId: string, reason: string }) => void} [batchDropped]
 * @property {(config: any) => void} [config]
 * @property {(chat: { characterAvatar: string, chatFile: string }) => void} [chatUpdated]
 * @property {(stale: { at: number }) => void} [stale]
 * @property {(state: 'open' | 'reconnecting') => void} [connection]
 */

export class ApiError extends Error {
    /**
     * @param {number} status
     * @param {unknown} body
     */
    constructor(status, body) {
        super(describeError(status, body));
        this.name = 'ApiError';
        this.status = status;
        this.body = body;
    }
}

/**
 * @typedef {{
 *   addEventListener(type: string, listener: (event: MessageEvent) => void): void,
 *   close(): void,
 *   readyState: number,
 *   onerror: ((event: Event) => void) | null,
 *   onopen: ((event: Event) => void) | null,
 * }} EventSourceLike
 */

export class ApiClient {
    /**
     * @param {{
     *   headers: () => Record<string, string>,
     *   fetchImpl?: typeof fetch,
     *   createEventSource?: (url: string) => EventSourceLike,
     *   clientId?: string,
     *   role?: 'tab' | 'worker',
     *   base?: string,
     *   setTimeoutImpl?: (callback: () => void, ms: number) => unknown,
     * }} options
     */
    constructor(options) {
        this.headers = options.headers;
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.createEventSource = options.createEventSource ?? ((url) => new EventSource(url));
        /** This tab's id. It survives stream reconnects, so a brief drop doesn't lose a claim. */
        this.clientId = options.clientId ?? crypto.randomUUID();
        /** "worker" when this is the hidden background copy of SillyTavern. */
        this.role = options.role ?? 'tab';
        this.base = options.base ?? API_BASE;
        this.setTimeoutImpl = options.setTimeoutImpl ?? ((callback, ms) => setTimeout(callback, ms));
    }

    /**
     * @param {string} method
     * @param {string} path
     * @param {unknown} [body]
     * @param {number[]} [acceptedStatuses] Non-2xx statuses whose JSON body is a normal answer.
     * @param {number} [timeoutMs]
     * @returns {Promise<any>}
     */
    async request(method, path, body, acceptedStatuses = [], timeoutMs) {
        /** @type {RequestInit} */
        const init = { method, headers: { ...this.headers(), 'Content-Type': 'application/json' } };
        if (body !== undefined) init.body = JSON.stringify(body);
        if (timeoutMs !== undefined) init.signal = AbortSignal.timeout(timeoutMs);
        const response = await this.fetchImpl(`${this.base}${path}`, init);
        /** @type {unknown} */
        let json = null;
        try {
            json = await response.json();
        } catch {
            // Not JSON (e.g. SillyTavern's 404 page when the plugin isn't loaded).
        }
        if (!response.ok && !acceptedStatuses.includes(response.status)) throw new ApiError(response.status, json);
        return json;
    }

    /** @returns {Promise<BridgeStatus>} */
    status() {
        return this.request('GET', '/status');
    }

    /** @returns {Promise<{ qr: string | null }>} */
    qr() {
        return this.request('GET', '/qr');
    }

    getConfig() {
        return this.request('GET', '/config');
    }

    /** @param {unknown} config */
    saveConfig(config) {
        return this.request('PUT', '/config', config);
    }

    connect() {
        return this.request('POST', '/connect');
    }

    disconnect() {
        return this.request('POST', '/disconnect');
    }

    logout() {
        return this.request('POST', '/logout');
    }

    /**
     * Claim (or renew a claim on) a batch.
     * @param {string} batchId
     * @returns {Promise<{ ok: true, batch: BatchView } | { ok: false, reason: string }>}
     */
    claim(batchId) {
        return this.request('POST', `/batches/${encodeURIComponent(batchId)}/claim`, { clientId: this.clientId }, [409]);
    }

    /**
     * @param {string} batchId
     * @param {{ text: string, chatFile?: string, characterName?: string, userName?: string }} reply
     * @returns {Promise<{ ok: true, bubbles: number } | { ok: false, reason: string }>}
     */
    reply(batchId, reply) {
        return this.request(
            'POST',
            `/batches/${encodeURIComponent(batchId)}/reply`,
            { clientId: this.clientId, ...reply },
            [409, 422],
        );
    }

    /**
     * @param {string} batchId
     * @param {string} reason
     * @param {string} [chatFile] The chat the user message was added to, if it got that far.
     */
    fail(batchId, reason, chatFile) {
        return this.request(
            'POST',
            `/batches/${encodeURIComponent(batchId)}/fail`,
            { clientId: this.clientId, reason: reason.slice(0, 2_000), ...(chatFile ? { chatFile } : {}) },
            [409],
        );
    }

    /**
     * The character's answer to a quiet question. The server says whether to send it.
     * @param {string} batchId
     * @param {string} text
     * @returns {Promise<{ ok: true, send: true, text: string } | { ok: true, send: false } | { ok: false, reason: string }>}
     */
    answer(batchId, text) {
        return this.request(
            'POST',
            `/batches/${encodeURIComponent(batchId)}/answer`,
            { clientId: this.clientId, text },
            [409],
        );
    }

    /**
     * Ask the character now whether it would text this contact.
     * @param {string} contactId
     * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
     */
    tryTextingFirst(contactId) {
        return this.request('POST', `/proactive/${encodeURIComponent(contactId)}/try`, undefined, [409]);
    }

    /** @param {string} contactId */
    clearFollowUps(contactId) {
        return this.request('DELETE', `/proactive/${encodeURIComponent(contactId)}/follow-ups`);
    }

    /**
     * The notes for a chat, if a contact's texts go into it.
     * @param {ChatRef} chat
     * @param {number} [timeoutMs]
     * @returns {Promise<NotesView>}
     */
    getNotes(chat, timeoutMs) {
        return this.request('GET', `/notes?${chatQuery(chat)}`, undefined, [], timeoutMs);
    }

    /**
     * @param {ChatRef} chat
     * @param {NotesChange} change
     * @returns {Promise<{ ok: true, chat: ChatNotes } | { ok: false, reason: string }>}
     */
    changeNotes(chat, change) {
        return this.request('POST', '/notes', { ...chat, ...change }, [409]);
    }

    /** Delete a chat's notes, so it is read again from the start. @param {ChatRef} chat */
    clearNotes(chat) {
        return this.request('DELETE', `/notes?${chatQuery(chat)}`);
    }

    /** Tell the hidden background copy that SillyTavern's data changed, so it reloads. */
    markStale() {
        return this.request('POST', '/background/stale');
    }

    /**
     * The hidden background page reports its AI connection, for the panel.
     * @param {{ connected: boolean, api: string }} health
     */
    reportHealth(health) {
        return this.request('POST', '/background/health', health);
    }

    /** @returns {Promise<{ username: string, passwordSet: boolean }>} */
    getLogin() {
        return this.request('GET', '/background/login');
    }

    /**
     * @param {string} username
     * @param {string} [password] Leave out to keep the saved password.
     * @returns {Promise<{ username: string, passwordSet: boolean }>}
     */
    saveLogin(username, password) {
        return this.request('PUT', '/background/login', { username, ...(password ? { password } : {}) });
    }

    restartBackground() {
        return this.request('POST', '/background/restart');
    }

    /**
     * Subscribe to the event stream. Reconnects (with backoff) if the stream is closed for
     * good, e.g. while SillyTavern restarts. Returns a function that stops listening.
     * @param {StreamHandlers} handlers
     * @returns {() => void}
     */
    listen(handlers) {
        let stopped = false;
        /** @type {EventSourceLike | null} */
        let source = null;
        let retryMs = 2_000;
        const role = this.role === 'worker' ? '&role=worker' : '';
        const url = `${this.base}/events?clientId=${encodeURIComponent(this.clientId)}${role}`;

        /** @param {string} type @param {(data: any) => void} [handler] */
        const on = (type, handler) => {
            source?.addEventListener(type, (event) => {
                if (!handler) return;
                try {
                    handler(JSON.parse(event.data));
                } catch (error) {
                    console.error(`[WhatsChat] Bad "${type}" event`, error);
                }
            });
        };

        const open = () => {
            if (stopped) return;
            source = this.createEventSource(url);
            source.onopen = () => {
                retryMs = 2_000;
                handlers.connection?.('open');
            };
            source.onerror = () => {
                handlers.connection?.('reconnecting');
                // CLOSED (2) means the browser gave up (e.g. an HTTP error); otherwise it retries itself.
                if (source?.readyState === 2) {
                    source.close();
                    this.setTimeoutImpl(open, retryMs);
                    retryMs = Math.min(retryMs * 2, 60_000);
                }
            };
            on('status', handlers.status);
            on('batch', handlers.batch);
            on('batch-dropped', handlers.batchDropped);
            on('config', handlers.config);
            on('chat-updated', handlers.chatUpdated);
            on('stale', handlers.stale);
        };

        open();
        return () => {
            stopped = true;
            source?.close();
        };
    }
}

/** @param {ChatRef} chat */
function chatQuery(chat) {
    return new URLSearchParams(Object.entries(chat)).toString();
}

/**
 * @param {number} status
 * @param {unknown} body
 */
function describeError(status, body) {
    if (status === 404) return 'The WhatsChat server plugin is not running';
    if (body && typeof body === 'object') {
        const issues = 'issues' in body && Array.isArray(body.issues) ? body.issues.join('; ') : '';
        const error = 'error' in body ? String(body.error) : '';
        if (issues || error) return [error, issues].filter(Boolean).join(': ');
    }
    return `Request failed (${String(status)})`;
}
