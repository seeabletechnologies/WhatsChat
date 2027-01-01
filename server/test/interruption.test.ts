import { describe, expect, it } from 'vitest';
import { splitBubbles } from '../src/core/bubble-splitter.js';
import { interruptionNote, interruptReply } from '../src/core/interruption.js';
import { cleanReply } from '../src/core/reply-cleaner.js';
import { makeConfig } from './helpers.js';

const config = makeConfig({ splitter: { minBubbleChars: 0 } });
const clean = (text: string) => cleanReply(text, { ...config.cleaner, names: ['Seraphina'] });
const cutAfter = (raw: string, sent: number) => interruptReply(raw, splitBubbles(clean(raw), config.splitter), sent, clean);

describe('interruptReply', () => {
    it('cuts the original where the unsent part starts, keeping narration and name', () => {
        expect(cutAfter('Seraphina: good luck!! *hugs you*\n\nyou will smash it\n\ntext me after', 1)).toEqual({
            original: 'Seraphina: good luck!! *hugs you*\n\nyou will smash it\n\ntext me after',
            received: 'Seraphina: good luck!! *hugs you*',
            unsent: 'you will smash it\n\ntext me after',
        });
    });

    it('drops formatting that opened on the unsent line', () => {
        expect(cutAfter('hey\n\n**guess what**', 1).received).toBe('hey');
        expect(cutAfter('hey\n\n"guess what"', 1).received).toBe('hey');
    });

    it('is not fooled by words that also appear earlier', () => {
        expect(cutAfter('hey *grins knowingly*\n\nno', 1).received).toBe('hey *grins knowingly*');
        expect(cutAfter('ok\n\nok\n\nok', 2)).toMatchObject({ received: 'ok\n\nok', unsent: 'ok' });
    });

    it('falls back to the text that was sent when the original cannot be cut', () => {
        expect(cutAfter('hey\n\nyou **really** mean it?', 1)).toMatchObject({ received: 'hey', unsent: 'you really mean it?' });
    });

    it('leaves nothing if nothing was sent', () => {
        expect(cutAfter('hey\n\nyou', 0)).toEqual({ original: 'hey\n\nyou', received: null, unsent: 'hey\n\nyou' });
    });
});

describe('interruptionNote', () => {
    it('says what was and was not seen, with macros defused', () => {
        const partly = interruptionNote({ original: '', received: 'hey', unsent: 'a {{roll::6}} b' });
        expect(partly).toContain('cut in while {{char}} was still texting');
        expect(partly).toContain('a {\u200B{roll::6}} b');
        expect(interruptionNote({ original: '', received: null, unsent: 'x' })).toContain('before {{char}} had sent anything');
    });
});
