import { neutraliseMacros } from './inbound-text.js';

/** A reply the contact cut off by texting before all of it was sent. */
export interface Interruption {
    /** The reply as SillyTavern's chat has it. */
    readonly original: string;
    /** The part that was sent, in the original's wording. Null if nothing was. */
    readonly received: string | null;
    /** What was never sent, as it would have been texted. */
    readonly unsent: string;
}

/**
 * Work out what to leave in the chat after `sent` of the bubbles went out. Pure. Prefers cutting
 * the original, which keeps its formatting and narration; if the bubbles can't be found in it,
 * uses the text that was sent. `clean` is what turned the original into bubbles.
 */
export function interruptReply(
    original: string,
    bubbles: readonly string[],
    sent: number,
    clean: (text: string) => string,
): Interruption {
    const unsent = bubbles.slice(sent).join('\n\n');
    if (sent === 0) return { original, received: null, unsent };
    const sentText = bubbles.slice(0, sent).join('\n\n');

    // Look for the unsent bubbles from the end backwards, to find where the first one starts.
    let cut = original.length;
    for (const bubble of bubbles.slice(sent).reverse()) {
        cut = cut < bubble.length ? -1 : original.lastIndexOf(bubble, cut - bubble.length);
        if (cut < 0) break;
    }
    if (cut > 0) {
        // Also drop markup that opened on the unsent line, such as "**".
        const kept = original.slice(0, cut).replace(/(^|\n)[^\p{L}\p{N}\n]*$/u, '').trimEnd();
        if (words(clean(kept)) === words(sentText)) return { original, received: kept, unsent };
    }
    return { original, received: sentText, unsent };
}

/** Tells the character it was interrupted. {{user}} and {{char}} are filled in by SillyTavern. */
export function interruptionNote({ received, unsent }: Interruption): string {
    const what =
        received === null
            ? '{{user}} texted again while {{char}} was still typing, before {{char}} had sent anything.'
            : "{{user}} cut in while {{char}} was still texting. Only what's shown in {{char}}'s last message was sent.";
    return (
        `[${what} {{char}} had been about to send this, which {{user}} has not seen:\n${neutraliseMacros(unsent)}\n` +
        'Now reply as {{char}} naturally would after being interrupted: finish that thought, work it in, ' +
        'or drop it if it no longer fits. Respond to what {{user}} just said.]'
    );
}

function words(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}
