// @ts-check
import { describe, expect, it } from 'vitest';
import manifest from '../../manifest.json' with { type: 'json' };
import packageJson from '../../package.json' with { type: 'json' };
import { VERSION as SERVER_VERSION } from '../../server/src/version.js';
import { onActivate } from '../index.js';
import { VERSION } from '../version.js';

describe('extension entry point', () => {
    it('exports the activate hook named in manifest.json', () => {
        expect(manifest.hooks.activate).toBe('onActivate');
        expect(manifest.js).toBe('extension/index.js');
        expect(typeof onActivate).toBe('function');
    });

    it('has the same version everywhere it is written', () => {
        expect([manifest.version, VERSION, SERVER_VERSION]).toEqual(Array(3).fill(packageJson.version));
    });
});
