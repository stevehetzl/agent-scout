// Module resolution for the tests, the way Next's bundler resolves the app's imports: `@/x` is
// the repo's `x` (a .ts or .tsx file), and `next/headers`-style imports, which the `next`
// package has no exports map for, are its `.js` files. Registered by test/support/register.mjs.

import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../', import.meta.url);

export async function resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
        const base = new URL(specifier.slice(2), root);
        for (const ext of ['', '.ts', '.tsx']) {
            const path = fileURLToPath(base) + ext;
            if (ext && existsSync(path)) return next(pathToFileURL(path).href, context);
        }
    }
    if (/^next\/[a-z-]+$/.test(specifier)) return next(`${specifier}.js`, context);
    return next(specifier, context);
}
