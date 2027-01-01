// @ts-check
import { describe, expect, it } from 'vitest';
import manifest from '../../manifest.json' with { type: 'json' };
import packageJson from '../../package.json' with { type: 'json' };
import { VERSION as SERVER_VERSION } from '../../server/src/version.js';
import { FILES, onActivate } from '../index.js';
import { VERSION } from '../version.js';

describe('extension entry point', () => {
    it('exports the activate hook named in manifest.json', () => {
        expect(manifest.hooks.activate).toBe('onActivate');
        expect(manifest.js).toBe('extension/index.js');
        expect(typeof onActivate).toBe('function');
    });

    it('lists all its code files, so old saved copies can be replaced', () => {
        // @ts-expect-error Vite fills this in when it runs the tests
        const found = Object.keys(import.meta.glob('../*.js')).map((file) => file.replace('../', ''));
        expect(FILES).toEqual(found.sort());
    });

    it('has the same version everywhere it is written', () => {
        expect([manifest.version, VERSION, SERVER_VERSION]).toEqual(Array(3).fill(packageJson.version));
    });
});
