// @ts-check
/**
 * WhatsChat UI extension entry point. SillyTavern loads this as an ES module and calls the
 * exported `onActivate` hook named in manifest.json.
 *
 * The extension is deliberately thin: it shows the settings panel, listens to the server
 * plugin's event stream, and drives SillyTavern to answer each batch of WhatsApp messages.
 * In the hidden background copy of SillyTavern it runs in worker mode instead (worker.js).
 */

import { ApiClient } from './api-client.js';
import { BatchProcessor } from './batch-processor.js';
import { ChatMemory } from './memory.js';
import { describeVersionProblem } from './settings-model.js';
import { SettingsPanel } from './settings-ui.js';
import { createBridge } from './st-bridge.js';
import { isBackgroundWorker, safeSessionStorage, startWorker } from './worker.js';

/** Wait this long after the last change before telling the hidden copy, so bursts send one message. */
const STALE_DEBOUNCE_MS = 2_000;

let activated = false;

/** Every code file of the panel. */
export const FILES = [
    'api-client.js', 'batch-processor.js', 'index.js', 'memory.js', 'notes.js', 'settings-model.js', 'settings-ui.js', 'st-bridge.js',
    'times.js', 'version.js', 'worker.js',
];

/**
 * Replace the browser's saved copies of our files. Phones in particular can keep using old ones
 * after an update; this way the next refresh loads the current ones.
 */
function refetchFiles() {
    for (const file of FILES) fetch(new URL(file, import.meta.url), { cache: 'reload' }).catch(() => undefined);
}

/**
 * SillyTavern calls the global function named in manifest.json before it builds each prompt.
 * @param {ChatMemory} memory
 */
function interceptPrompts(memory) {
    /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis))['whatschatBeforePrompt'] = (
        /** @type {STChatMessage[]} */ messages,
        /** @type {number} */ _contextSize,
        /** @type {() => void} */ _abort,
        /** @type {string} */ type,
    ) => memory.beforePrompt(messages, type);
}

/** Manifest `activate` hook. */
export async function onActivate() {
    if (activated) return;
    activated = true;

    const bridge = createBridge();
    if (isBackgroundWorker()) {
        const api = new ApiClient({ headers: () => bridge.requestHeaders(), role: 'worker' });
        const memory = new ChatMemory({ api, bridge, storage: safeSessionStorage() });
        interceptPrompts(memory);
        // Don't await: SillyTavern waits for this hook before it finishes loading.
        bridge.onReady(() => {
            startWorker({ api, bridge, memory });
        });
        return;
    }

    const api = new ApiClient({ headers: () => bridge.requestHeaders() });
    const memory = new ChatMemory({ api, bridge, storage: safeSessionStorage() });
    interceptPrompts(memory);
    const panel = new SettingsPanel({ api, bridge, memory });
    /** @type {Record<string, any> | null} */
    let config = null;

    const processor = new BatchProcessor({
        api,
        bridge,
        memory,
        settings: () => ({ restorePreviousChat: config?.['sillytavern']?.['restorePreviousChat'] ?? true }),
    });

    const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!container) {
        console.error('[WhatsChat] Could not find the Extensions settings area');
        return;
    }
    await panel.mount(container);

    const refresh = async () => {
        try {
            config = await api.getConfig();
            const status = await api.status();
            const problem = describeVersionProblem(status.version);
            panel.setVersionProblem(problem);
            await panel.showStatus(status);
            if (problem) {
                refetchFiles();
                return;
            }
            panel.showConfig(/** @type {Record<string, any>} */ (config));
            await panel.showLogin(await api.getLogin());
        } catch (error) {
            panel.showNotice(
                "The WhatsChat server plugin isn't running. Put it in SillyTavern's plugins folder, set " +
                    'enableServerPlugins: true in config.yaml, and restart SillyTavern.',
            );
            console.error('[WhatsChat]', error);
        }
    };

    // Wait for SillyTavern to finish loading (the character list in particular), but don't
    // await it here: SillyTavern waits for this hook before it finishes loading.
    bridge.onReady(() => {
        void refresh();
        api.listen({
            status: (status) => {
                void panel.showStatus(status);
            },
            batch: (batch) => {
                processor.offer(batch);
            },
            batchDropped: ({ batchId }) => {
                processor.dropped(batchId);
            },
            config: (next) => {
                config = next;
                panel.showConfig(next);
            },
            chatUpdated: (chat) => {
                // The hidden background copy wrote to this chat; show it, and don't overwrite it.
                bridge.reloadChatIfOpen(chat).catch((/** @type {unknown} */ error) => {
                    console.warn('[WhatsChat] Could not reload the chat', error);
                });
            },
            connection: (state) => {
                // After SillyTavern restarts, pick up anything that changed while we were away.
                if (state === 'open') void refresh();
            },
        });

        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let staleTimer;
        bridge.onSillyTavernChange(() => {
            clearTimeout(staleTimer);
            staleTimer = setTimeout(() => {
                api.markStale().catch(() => undefined);
            }, STALE_DEBOUNCE_MS);
        });
    });
}
