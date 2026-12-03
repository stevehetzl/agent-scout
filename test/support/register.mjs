// Loaded with `node --import` by `npm test`: makes the app's `@/` and `next/*` imports resolve
// (test/support/resolve.mjs), so tests can import server actions.

import { register } from 'node:module';

register('./resolve.mjs', import.meta.url);
