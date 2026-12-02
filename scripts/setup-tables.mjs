#!/usr/bin/env node
// Makes the tables of lib/schema.ts in the InvokeDB account through its MCP server
// (list_tables, create_table, add_columns). Idempotent: it adds missing tables and columns and
// never drops or changes anything. A column that exists with another type is reported, not
// changed. The approach follows agent-console's scripts/setup-tables.mjs.
//
//   node scripts/setup-tables.mjs [--dry-run]
//
// Reads INVOKEDB_BASE and INVOKEDB_API_KEY (read-write) from the environment or .env.local.
// --dry-run reads the tables and prints the plan without changing anything.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TABLES } from '../lib/schema.ts';

const env_file = fileURLToPath(new URL('../.env.local', import.meta.url));
if (existsSync(env_file)) process.loadEnvFile(env_file);

const base = (process.env.INVOKEDB_BASE || 'https://api.invokedb.com').replace(/\/+$/, '');
const key = process.env.INVOKEDB_API_KEY;
const dry_run = process.argv.includes('--dry-run');

if (!key) {
    console.error('INVOKEDB_API_KEY is not set (put it in .env.local)');
    process.exit(1);
}

/** Removes the key from text that might echo it back. */
const redact = text => String(text).split(key).join('[redacted]');

let next_id = 1;

/** Calls one MCP tool and returns its structured result; throws on a tool or protocol error. */
async function call_tool(name, args = {}) {
    const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: next_id++,
            method: 'tools/call',
            params: { name, arguments: args }
        })
    });
    if (!res.ok) throw new Error(redact(`${name}: HTTP ${res.status} ${await res.text()}`));
    const body = await res.json();
    if (body.error) throw new Error(redact(`${name}: ${body.error.message}`));
    const result = body.result;
    if (result.isError) throw new Error(redact(`${name}: ${result.content?.[0]?.text}`));
    return result.structuredContent;
}

const { tables: existing } = await call_tool('list_tables');
const by_name = new Map(existing.map(t => [t.name, t]));
let changes = 0;
let mismatches = 0;

if (dry_run) console.log('Dry run: nothing will be changed.');

for (const table of TABLES) {
    const found = by_name.get(table.name);
    if (!found) {
        console.log(`create ${table.name} (${table.columns.map(c => `${c.name}:${c.type}`).join(', ')})`);
        if (!dry_run) await call_tool('create_table', table);
        changes++;
        continue;
    }
    const have = new Map(found.columns.map(c => [c.name, c.type]));
    const missing = table.columns.filter(c => !have.has(c.name));
    for (const c of table.columns) {
        if (have.has(c.name) && have.get(c.name) !== c.type) {
            console.warn(`  ${table.name}.${c.name} is ${have.get(c.name)}, the schema says ${c.type}`);
            mismatches++;
        }
    }
    if (missing.length) {
        console.log(`add to ${table.name}: ${missing.map(c => `${c.name}:${c.type}`).join(', ')}`);
        if (!dry_run) await call_tool('add_columns', { table: table.name, columns: missing });
        changes++;
    } else {
        console.log(`ok ${table.name}`);
    }
}

console.log(
    changes === 0
        ? 'Nothing to do: every table and column exists.'
        : `${dry_run ? 'Would make' : 'Made'} ${changes} change(s).`
);
if (mismatches) {
    console.warn(`${mismatches} column(s) have another type than the schema; change them in InvokeDB.`);
    process.exitCode = 1;
}
