// @ts-check
/**
 * The WhatsChat panel in SillyTavern's Extensions menu. All state lives on the server; this
 * renders it and sends changes back.
 */

import { describeNoteTime } from './notes.js';
import {
    checkContacts,
    contactToForm,
    describeBackground,
    describeNotes,
    describeProactive,
    describeStatus,
    describeTryProblem,
    emptyContact,
    formToContact,
    formToOverrides,
    overridesToForm,
    PRESETS,
    TIMING_FIELDS,
} from './settings-model.js';

/**
 * @typedef {import('./api-client.js').ApiClient} ApiClient
 * @typedef {import('./api-client.js').BridgeStatus} BridgeStatus
 * @typedef {import('./st-bridge.js').Bridge} Bridge
 * @typedef {import('./settings-model.js').ContactForm} ContactForm
 */

const PROACTIVE_CHECKBOXES = /** @type {const} */ (['followUps', 'dailyMoments', 'checkIns']);

const TEMPLATE_URL = new URL('./settings.html', import.meta.url);

export class SettingsPanel {
    /**
     * @param {{ api: ApiClient, bridge: Bridge, memory: Pick<import('./memory.js').ChatMemory, 'catchUp'> }} deps
     */
    constructor(deps) {
        this.api = deps.api;
        this.bridge = deps.bridge;
        this.memory = deps.memory;
        /** @type {HTMLElement | null} */
        this.root = null;
        /** @type {Record<string, any> | null} The config the form was last filled from. */
        this.config = null;
        /** @type {Record<string, any> | null} The newest config the server has sent. */
        this.latest = null;
        this.dirty = false;
        /** @type {string | null} */
        this.shownPairingCode = null;
        /** @type {import('./api-client.js').ProactiveStatus[]} */
        this.proactive = [];
        this.versionProblem = '';
    }

    /** @param {HTMLElement} container */
    async mount(container) {
        const response = await fetch(TEMPLATE_URL, { cache: 'no-cache' }); // must match this code
        const wrapper = document.createElement('div');
        wrapper.innerHTML = await response.text();
        const root = /** @type {HTMLElement} */ (wrapper.firstElementChild);
        container.append(root);
        this.root = root;

        fillOptions(this.select('[data-setting="preset"]'), PRESETS.map((p) => [p.value, p.label]));
        this.renderTimingFields();
        this.el('[data-role="time-zones"]').replaceChildren(
            ...Intl.supportedValuesOf('timeZone').map((zone) => {
                const option = document.createElement('option');
                option.value = zone;
                return option;
            }),
        );
        this.bindEvents();
    }

    /** @param {string} message */
    showNotice(message) {
        const notice = this.el('[data-role="notice"]');
        notice.textContent = message;
        notice.hidden = message === '';
        if (message) this.el('[data-role="loading"]').hidden = true;
    }

    /**
     * Hide the settings while this panel and the server part are different versions. A form that
     * is only partly filled in must not be saved: it would overwrite what it couldn't show.
     * @param {string} problem What to do about it, or "" if there's no problem
     */
    setVersionProblem(problem) {
        this.versionProblem = problem;
        this.showNotice(problem);
        this.el('[data-role="form"]').hidden = problem !== '' || !this.config;
    }

    /** @param {BridgeStatus} status */
    async showStatus(status) {
        const { text, tone } = describeStatus(status);
        this.el('[data-role="status-text"]').textContent = text;
        this.el('[data-role="status-dot"]').dataset['tone'] = tone;
        this.input('[data-role="enabled"]').checked = status.enabled;
        const background = describeBackground(status.background);
        this.el('[data-role="background-text"]').textContent = background.text;
        this.el('[data-role="background-dot"]').dataset['tone'] = background.tone;
        this.el('[data-action="restart-background"]').hidden = status.background?.state !== 'error';
        this.proactive = status.proactive ?? [];
        this.renderProactive();

        const pairing = status.transport.state === 'pairing' ? (status.transport.pairingCode ?? null) : null;
        const qrBox = this.el('[data-role="qr"]');
        if (!pairing) {
            qrBox.hidden = true;
            this.shownPairingCode = null;
            return;
        }
        if (pairing === this.shownPairingCode) return;
        this.shownPairingCode = pairing;
        try {
            const { qr } = await this.api.qr();
            if (qr && this.shownPairingCode === pairing) {
                /** @type {HTMLImageElement} */ (this.el('[data-role="qr-image"]')).src = qr;
                qrBox.hidden = false;
            }
        } catch (error) {
            console.warn('[WhatsChat] Could not load the QR code', error);
        }
    }

    /** Update the line under each contact about texting first. */
    renderProactive() {
        for (const row of this.el('[data-role="contacts"]').querySelectorAll('.whatschat-contact')) {
            const id = /** @type {HTMLElement} */ (row).dataset['originalId'];
            const status = this.proactive.find((s) => s.contactId === id);
            const text = /** @type {HTMLElement} */ (row.querySelector('[data-role="proactive-text"]'));
            text.textContent = describeProactive(status, formatTime);
            /** @type {HTMLElement} */ (row.querySelector('[data-action="clear-follow-ups"]')).hidden = !status?.followUps.length;
        }
    }

    /** @param {{ username: string, passwordSet: boolean }} login */
    showLogin(login) {
        this.input('[data-role="login-username"]').value = login.username;
        const password = this.input('[data-role="login-password"]');
        password.value = '';
        password.placeholder = login.passwordSet ? 'Saved (type to change)' : '';
    }

    /**
     * New config from the server. Re-fill the form unless the user is mid-edit.
     * @param {Record<string, any>} config
     */
    showConfig(config) {
        this.latest = config;
        if (this.versionProblem || (this.dirty && this.config)) return;
        this.fillForm(config);
        this.config = config; // only now is it safe to save
        this.el('[data-role="form"]').hidden = false;
        this.el('[data-role="loading"]').hidden = true;
    }

    // ---- form ----

    /** @param {Record<string, any>} config */
    fillForm(config) {
        this.select('[data-setting="preset"]').value = config['realistic']['preset'];
        this.input('[data-setting="injectNote"]').checked = config['realistic']['injectNote'];
        /** @type {HTMLTextAreaElement} */ (this.el('[data-setting="note"]')).value = config['realistic']['note'];
        const timing = overridesToForm(config['realistic']['overrides']);
        for (const field of TIMING_FIELDS) this.input(`[data-timing="${field.key}"]`).value = timing[field.key];
        this.input('[data-setting="restorePreviousChat"]').checked = config['sillytavern']['restorePreviousChat'];
        this.input('[data-setting="neutraliseMacros"]').checked = config['inbound']['neutraliseMacros'];
        this.input('[data-setting="mediaPlaceholders"]').checked = config['inbound']['mediaPlaceholders'];
        this.input('[data-setting="waitWhileTyping"]').checked = config['inbound']['waitWhileTyping'];
        this.input('[data-setting="markOnlineOnConnect"]').checked = config['whatsapp']['markOnlineOnConnect'];
        this.input('[data-setting="quietSeconds"]').value = String(config['inbound']['quietMs'] / 1000);
        this.input('[data-setting="backgroundEnabled"]').checked = config['background']['enabled'];
        this.input('[data-setting="backgroundExecutablePath"]').value = config['background']['executablePath'];
        this.input('[data-setting="backgroundUrl"]').value = config['background']['url'];
        this.input('[data-setting="memoryTimes"]').checked = config['memory']['times'];
        this.input('[data-setting="memoryNotes"]').checked = config['memory']['notes'];
        this.input('[data-setting="memoryEvery"]').value = String(config['memory']['every']);
        const proactive = config['proactive'];
        for (const key of PROACTIVE_CHECKBOXES) this.input(`[data-setting="${key}"]`).checked = proactive[key];
        this.input('[data-setting="maxPerDay"]').value = String(proactive['maxPerDay']);
        this.input('[data-setting="stopAfterUnanswered"]').value = String(proactive['stopAfterUnanswered']);
        this.input('[data-setting="quietStart"]').value = proactive['quietStart'];
        this.input('[data-setting="quietEnd"]').value = proactive['quietEnd'];
        // Servers usually run on UTC, so suggest this browser's zone until one has been saved.
        this.input('[data-setting="timeZone"]').value =
            proactive['timeZone'] || Intl.DateTimeFormat().resolvedOptions().timeZone;

        const list = this.el('[data-role="contacts"]');
        list.replaceChildren();
        for (const contact of config['contacts']) this.addContactRow(contactToForm(contact));
        this.renderProactive();
        this.setDirty(false);
        this.showErrors([]);
    }

    /** @param {ContactForm} form */
    addContactRow(form) {
        const template = /** @type {HTMLTemplateElement} */ (this.el('[data-role="contact-template"]'));
        const row = /** @type {HTMLElement} */ (
            /** @type {DocumentFragment} */ (template.content.cloneNode(true)).firstElementChild
        );
        row.dataset['originalId'] = form.id;
        const field = (/** @type {string} */ name) =>
            /** @type {HTMLInputElement & HTMLSelectElement} */ (row.querySelector(`[data-field="${name}"]`));

        field('id').value = form.id;
        field('label').value = form.label;
        field('enabled').checked = form.enabled;
        fillOptions(field('preset'), [['', 'Default style'], ...PRESETS.map((p) => /** @type {[string, string]} */ ([p.value, p.label.split(':')[0] ?? p.value]))]);
        field('preset').value = form.preset;
        field('proactive').checked = form.proactive;
        field('timeZone').value = form.timeZone;
        onClick(row, 'try', () => this.tryTextingFirst(form.id), this.bridge);
        onClick(row, 'clear-follow-ups', () => this.api.clearFollowUps(form.id), this.bridge);

        const notes = /** @type {HTMLDetailsElement} */ (row.querySelector('[data-role="notes"]'));
        notes.addEventListener('toggle', () => {
            if (!notes.open) return;
            this.showNotes(notes, form.id).catch((/** @type {unknown} */ error) => {
                this.bridge.notify(error instanceof Error ? error.message : String(error), 'error');
            });
        });
        onClick(notes, 'write-notes', () => this.writeNotes(notes, form.id, false), this.bridge);
        onClick(notes, 'restart-notes', () => this.writeNotes(notes, form.id, true), this.bridge);

        const characterSelect = field('characterAvatar');
        const chatSelect = field('chatFile');
        this.fillCharacters(characterSelect, form.characterAvatar);
        void this.fillChats(chatSelect, form.characterAvatar, form.chatFile);

        // Characters can change while the panel is open, so refresh the lists when opened.
        characterSelect.addEventListener('focus', () => {
            this.fillCharacters(characterSelect, characterSelect.value);
        });
        characterSelect.addEventListener('change', () => {
            void this.fillChats(chatSelect, characterSelect.value, '');
        });
        chatSelect.addEventListener('focus', () => {
            void this.fillChats(chatSelect, characterSelect.value, chatSelect.value);
        });
        row.querySelector('[data-action="remove"]')?.addEventListener('click', () => {
            row.remove();
            this.setDirty(true);
        });
        this.el('[data-role="contacts"]').append(row);
    }

    /**
     * @param {HTMLSelectElement} select
     * @param {string} selected
     */
    fillCharacters(select, selected) {
        /** @type {[string, string][]} */
        const options = [['', 'Choose a character\u2026'], ...this.bridge.listCharacters().map((c) => /** @type {[string, string]} */ ([c.avatar, c.name]))];
        if (selected && !options.some(([value]) => value === selected)) options.push([selected, `${selected} (not found)`]);
        fillOptions(select, options);
        select.value = selected;
    }

    /**
     * @param {HTMLSelectElement} select
     * @param {string} avatar
     * @param {string} selected
     */
    async fillChats(select, avatar, selected) {
        /** @type {[string, string][]} */
        const options = [['', 'New chat on the first message']];
        if (avatar) {
            try {
                for (const chat of await this.bridge.listChats(avatar)) options.push([chat, chat]);
            } catch (error) {
                console.warn('[WhatsChat] Could not list chats', error);
            }
        }
        if (selected && !options.some(([value]) => value === selected)) options.push([selected, `${selected} (not found)`]);
        fillOptions(select, options);
        select.value = selected;
    }

    /** @returns {ContactForm[]} */
    readContacts() {
        return [...this.el('[data-role="contacts"]').querySelectorAll('.whatschat-contact')].map((row) => {
            const value = (/** @type {string} */ name) =>
                /** @type {HTMLInputElement} */ (row.querySelector(`[data-field="${name}"]`));
            return {
                id: value('id').value,
                label: value('label').value,
                enabled: value('enabled').checked,
                characterAvatar: value('characterAvatar').value,
                chatFile: value('chatFile').value,
                preset: value('preset').value,
                proactive: value('proactive').checked,
                timeZone: value('timeZone').value,
            };
        });
    }

    async save() {
        const base = this.config;
        if (!base || this.versionProblem) return;
        const rows = this.readContacts();
        /** @type {Record<string, string>} */
        const timingForm = {};
        for (const field of TIMING_FIELDS) timingForm[field.key] = this.input(`[data-timing="${field.key}"]`).value;
        const timing = formToOverrides(/** @type {any} */ (timingForm), base['realistic']['overrides']);
        const quiet = Number(this.input('[data-setting="quietSeconds"]').value);
        const errors = [...checkContacts(rows), ...timing.errors];
        if (!Number.isFinite(quiet) || quiet < 0) errors.push('The wait for more messages must be a number of seconds');
        if (errors.length > 0) {
            this.showErrors(errors);
            return;
        }

        const latest = this.latest ?? base;
        /** @type {Record<string, any>} */
        const config = structuredClone(latest);
        const originals = /** @type {Record<string, any>[]} */ (base['contacts']);
        const latestContacts = /** @type {Record<string, any>[]} */ (latest['contacts']);
        const rowElements = [...this.el('[data-role="contacts"]').querySelectorAll('.whatschat-contact')];
        config['contacts'] = rows.map((row, i) => {
            const originalId = /** @type {HTMLElement | undefined} */ (rowElements[i])?.dataset['originalId'] ?? '';
            return formToContact(
                row,
                originals.find((c) => c['id'] === originalId),
                latestContacts.find((c) => c['id'] === originalId),
            );
        });
        config['realistic'] = {
            ...config['realistic'],
            preset: this.select('[data-setting="preset"]').value,
            injectNote: this.input('[data-setting="injectNote"]').checked,
            note: /** @type {HTMLTextAreaElement} */ (this.el('[data-setting="note"]')).value,
            overrides: timing.overrides,
        };
        config['sillytavern'] = {
            ...config['sillytavern'],
            restorePreviousChat: this.input('[data-setting="restorePreviousChat"]').checked,
        };
        config['inbound'] = {
            ...config['inbound'],
            neutraliseMacros: this.input('[data-setting="neutraliseMacros"]').checked,
            mediaPlaceholders: this.input('[data-setting="mediaPlaceholders"]').checked,
            waitWhileTyping: this.input('[data-setting="waitWhileTyping"]').checked,
            quietMs: Math.round(quiet * 1000),
        };
        config['whatsapp'] = {
            ...config['whatsapp'],
            markOnlineOnConnect: this.input('[data-setting="markOnlineOnConnect"]').checked,
        };
        config['background'] = {
            ...config['background'],
            enabled: this.input('[data-setting="backgroundEnabled"]').checked,
            executablePath: this.input('[data-setting="backgroundExecutablePath"]').value.trim(),
            url: this.input('[data-setting="backgroundUrl"]').value.trim(),
        };
        config['memory'] = {
            ...config['memory'],
            times: this.input('[data-setting="memoryTimes"]').checked,
            notes: this.input('[data-setting="memoryNotes"]').checked,
            every: Number(this.input('[data-setting="memoryEvery"]').value),
        };
        config['proactive'] = {
            ...config['proactive'],
            ...Object.fromEntries(PROACTIVE_CHECKBOXES.map((key) => [key, this.input(`[data-setting="${key}"]`).checked])),
            maxPerDay: Number(this.input('[data-setting="maxPerDay"]').value),
            stopAfterUnanswered: Number(this.input('[data-setting="stopAfterUnanswered"]').value),
            quietStart: this.input('[data-setting="quietStart"]').value,
            quietEnd: this.input('[data-setting="quietEnd"]').value,
            timeZone: this.input('[data-setting="timeZone"]').value.trim(),
        };

        try {
            const saved = await this.api.saveConfig(config);
            this.dirty = false;
            this.config = saved;
            this.latest = saved;
            this.fillForm(saved);
            this.bridge.notify('Settings saved', 'success');
        } catch (error) {
            this.showErrors([error instanceof Error ? error.message : String(error)]);
        }
    }

    /** @param {string} contactId "" for a contact that hasn't been saved yet */
    async tryTextingFirst(contactId) {
        const result = await this.api.tryTextingFirst(contactId || 'unsaved');
        if (result.ok) this.bridge.notify('Asking the character whether it would text them\u2026', 'info');
        else this.bridge.notify(describeTryProblem(result.reason), 'warning');
    }

    // ---- notes ----

    /**
     * The saved chat a contact's texts go into, if there is one yet.
     * @param {string} contactId
     * @returns {import('./api-client.js').ChatRef | null}
     */
    chatOf(contactId) {
        const contacts = /** @type {Record<string, any>[]} */ (this.latest?.['contacts'] ?? []);
        const contact = contacts.find((c) => c['id'] === contactId);
        return contact?.['chatFile'] ? { characterAvatar: contact['characterAvatar'], chatFile: contact['chatFile'] } : null;
    }

    /**
     * Notes are saved as soon as they're changed; the Save button is only for settings.
     * @param {HTMLElement} box
     * @param {string} contactId
     */
    async showNotes(box, contactId) {
        const chat = this.chatOf(contactId);
        const view = chat ? await this.api.getNotes(chat) : /** @type {const} */ ({ linked: false });
        part(box, 'notes-text').textContent = describeNotes(view);
        const notes = view.linked ? view.notes : [];
        /** @type {HTMLElement} */ (box.querySelector('[data-action="restart-notes"]')).hidden = notes.length === 0;
        part(box, 'notes-list').replaceChildren(
            ...notes.toReversed().map((note) => {
                const row = document.createElement('div');
                row.className = 'whatschat-note';
                const time = document.createElement('small');
                time.textContent = describeNoteTime(note, view.linked ? view.timeZone : 'UTC');
                const text = document.createElement('textarea');
                text.className = 'text_pole';
                text.rows = 2;
                text.value = note.text;
                text.dataset['role'] = 'note-text';
                const remove = document.createElement('div');
                remove.className = 'menu_button fa-solid fa-trash';
                remove.title = 'Delete this note';
                remove.dataset['action'] = 'delete-note';
                row.append(time, text, remove);

                /** @param {import('./api-client.js').NotesChange} change */
                const change = async (change) => {
                    if (chat) await this.api.changeNotes(chat, change);
                    await this.showNotes(box, contactId);
                };
                text.addEventListener('change', () => {
                    const edited = text.value.trim();
                    change(edited ? { edit: { id: note.id, text: edited } } : { remove: [note.id] }).catch(
                        (/** @type {unknown} */ error) => {
                            this.bridge.notify(error instanceof Error ? error.message : String(error), 'error');
                        },
                    );
                });
                onClick(row, 'delete-note', () => change({ remove: [note.id] }), this.bridge);
                return row;
            }),
        );
    }

    /**
     * @param {HTMLElement} box
     * @param {string} contactId
     * @param {boolean} restart Delete the notes first, so the whole chat is read again
     */
    async writeNotes(box, contactId, restart) {
        const chat = this.chatOf(contactId);
        if (!chat) {
            await this.showNotes(box, contactId);
            return;
        }
        if (restart) {
            if (!window.confirm('Delete these notes, including any you changed, and have the AI read the whole chat again?')) return;
            await this.api.clearNotes(chat);
        }
        const status = part(box, 'notes-text');
        status.textContent = 'Reading the chat\u2026';
        try {
            const added = await this.memory.catchUp(chat, ({ read, total }) => {
                status.textContent = `Reading the chat\u2026 ${String(read)} of ${String(total)} messages`;
            });
            this.bridge.notify(added === 0 ? 'Nothing new to note' : `Added ${String(added)} ${added === 1 ? 'note' : 'notes'}`, 'success');
        } finally {
            await this.showNotes(box, contactId);
        }
    }

    // ---- wiring ----

    bindEvents() {
        const root = /** @type {HTMLElement} */ (this.root);
        root.addEventListener('input', (event) => {
            if (
                /** @type {HTMLElement} */ (event.target).closest('.inline-drawer-content') &&
                !isEnabledToggle(event.target) &&
                !isLoginField(event.target) &&
                !isNote(event.target)
            ) {
                this.setDirty(true);
            }
        });
        this.input('[data-role="enabled"]').addEventListener('change', (event) => {
            const on = /** @type {HTMLInputElement} */ (event.target).checked;
            (on ? this.api.connect() : this.api.disconnect()).catch((/** @type {unknown} */ error) => {
                this.bridge.notify(error instanceof Error ? error.message : String(error), 'error');
            });
        });
        this.on('logout', async () => {
            if (!window.confirm('Log out of WhatsApp? You will need to scan a QR code again to reconnect.')) return;
            await this.api.logout();
        });
        this.on('add-contact', () => {
            this.addContactRow(emptyContact());
            this.setDirty(true);
        });
        this.on('save', () => this.save());
        this.on('restart-background', async () => {
            await this.api.restartBackground();
        });
        this.on('save-login', async () => {
            const username = this.input('[data-role="login-username"]').value;
            const password = this.input('[data-role="login-password"]').value;
            this.showLogin(await this.api.saveLogin(username, password || undefined));
            this.bridge.notify(username.trim() ? 'Login saved' : 'Login removed', 'success');
        });
    }

    /**
     * @param {string} action
     * @param {() => unknown} handler
     */
    on(action, handler) {
        onClick(/** @type {HTMLElement} */ (this.root), action, handler, this.bridge);
    }

    renderTimingFields() {
        const box = this.el('[data-role="timing"]');
        for (const field of TIMING_FIELDS) {
            const label = document.createElement('label');
            const text = document.createElement('span');
            text.textContent = field.label;
            const input = document.createElement('input');
            input.className = 'text_pole';
            input.type = 'number';
            input.min = '0';
            input.step = 'any';
            input.dataset['timing'] = field.key;
            label.append(text, input);
            box.append(label);
        }
    }

    /** @param {string[]} errors */
    showErrors(errors) {
        const box = this.el('[data-role="errors"]');
        box.replaceChildren(
            ...errors.map((message) => {
                const line = document.createElement('div');
                line.textContent = message;
                return line;
            }),
        );
    }

    /** @param {boolean} dirty */
    setDirty(dirty) {
        this.dirty = dirty;
        this.el('[data-action="save"]').classList.toggle('whatschat-unsaved', dirty);
    }

    /** @param {string} selector */
    el(selector) {
        const found = this.root?.querySelector(selector);
        if (!(found instanceof HTMLElement)) throw new Error(`WhatsChat panel is missing ${selector}`);
        return found;
    }

    /** @param {string} selector */
    input(selector) {
        return /** @type {HTMLInputElement} */ (this.el(selector));
    }

    /** @param {string} selector */
    select(selector) {
        return /** @type {HTMLSelectElement} */ (this.el(selector));
    }
}

/**
 * Run `handler` when the element for `action` inside `scope` is clicked, reporting any failure.
 * @param {HTMLElement} scope
 * @param {string} action
 * @param {() => unknown} handler
 * @param {Bridge} bridge
 */
function onClick(scope, action, handler, bridge) {
    const target = scope.querySelector(`[data-action="${action}"]`);
    if (!target) throw new Error(`WhatsChat panel is missing the ${action} button`);
    target.addEventListener('click', () => {
        Promise.resolve()
            .then(handler)
            .catch((/** @type {unknown} */ error) => {
                bridge.notify(error instanceof Error ? error.message : String(error), 'error');
            });
    });
}

/** "Thu 16 Jul, 18:00" in this browser's time zone. @param {number} at */
function formatTime(at) {
    return new Date(at).toLocaleString(undefined, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
    });
}

/**
 * @param {HTMLSelectElement} select
 * @param {[string, string][]} options value/label pairs
 */
function fillOptions(select, options) {
    select.replaceChildren(
        ...options.map(([value, label]) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            return option;
        }),
    );
}

/** @param {EventTarget | null} target */
function isLoginField(target) {
    return target instanceof HTMLElement && (target.dataset['role'] ?? '').startsWith('login-');
}

/** @param {EventTarget | null} target */
function isNote(target) {
    return target instanceof HTMLElement && target.dataset['role'] === 'note-text';
}

/** @param {HTMLElement} scope @param {string} role */
function part(scope, role) {
    return /** @type {HTMLElement} */ (scope.querySelector(`[data-role="${role}"]`));
}

/** @param {EventTarget | null} target */
function isEnabledToggle(target) {
    return target instanceof HTMLElement && target.dataset['role'] === 'enabled';
}
