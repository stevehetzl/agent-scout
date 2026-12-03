#!/usr/bin/env node
// Makes or resets the demo (See the demo on the sign-in page): the shared, read-only demo user and
// its sample lists, items and findings, from the fixed data in scripts/demo-data.json. Idempotent:
// rerunning it deletes the demo user's lists and writes the data again. Touches nothing else.
// Run `npm run setup-tables` first (the `demo` columns).
//
//   npm run seed-demo [-- --dry-run]
//
// Reads INVOKEDB_BASE and INVOKEDB_API_KEY (read-write) from the environment or .env.local.
// --dry-run checks the data and prints what it would write, without calling InvokeDB. Runs with
// the react-server condition (the npm script sets it) so it can use the app's InvokeDB client.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { demo_data_errors, seed_demo } from '../lib/demo-seed.ts';
import { InvokeDB } from '../lib/invokedb.ts';

const env_file = fileURLToPath(new URL('../.env.local', import.meta.url));
if (existsSync(env_file)) process.loadEnvFile(env_file);

const data = JSON.parse(readFileSync(new URL('./demo-data.json', import.meta.url), 'utf8'));
const errors = demo_data_errors(data);
if (errors.length) {
    console.error(`scripts/demo-data.json is not valid:\n- ${errors.join('\n- ')}`);
    process.exit(1);
}

if (process.argv.includes('--dry-run')) {
    console.log(`Dry run: nothing will be written. The demo user "${data.login}" would get:`);
    for (const list of data.lists) {
        const findings = list.items.reduce((n, item) => n + (item.findings?.length ?? 0), 0);
        console.log(`  "${list.name}": ${list.items.length} items, ${findings} findings`);
    }
    process.exit(0);
}

if (!process.env.INVOKEDB_API_KEY) {
    console.error('INVOKEDB_API_KEY is not set (put it in .env.local)');
    process.exit(1);
}

try {
    // InvokeDBError messages never contain the key
    const id = await seed_demo(new InvokeDB(), data, Date.now(), line => console.log(line));
    console.log(`Done: the demo user is ${id}. See the demo on the sign-in page shows its lists.`);
} catch (e) {
    console.error('seed-demo:', e instanceof Error ? e.message : e);
    process.exit(1);
}
