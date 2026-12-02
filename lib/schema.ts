// The InvokeDB tables: the one place the schema lives. scripts/setup-tables.mjs makes them, and
// the app imports the names from here.
//
// InvokeDB's MCP server takes string, number and date columns. Relations are plain id columns
// (list_id, item_id) holding the other row's `_id`, joined by the app. JSON goes in string
// columns. Plain JavaScript syntax only (no enums): Node runs this file with its types stripped.

export type ColumnType = 'string' | 'number' | 'date';
export type Column = { name: string; type: ColumnType };
export type Table = { name: string; columns: Column[] };

const s = (name: string): Column => ({ name, type: 'string' });
const n = (name: string): Column => ({ name, type: 'number' });
const d = (name: string): Column => ({ name, type: 'date' });

export const TABLES: Table[] = [
    {
        // A list of things to research. `brief` says what to find out about each item; `fields`
        // is JSON text, [{name, type, description}] (lib/fields.ts)
        name: 'scout_lists',
        columns: [s('name'), s('brief'), s('fields'), d('created_at')]
    },
    {
        // One thing to research. `status` is new, researching, done or failed; `answers` is JSON
        // text, field name → value
        name: 'scout_items',
        columns: [
            s('list_id'),
            s('input'),
            s('status'),
            s('summary'),
            s('answers'),
            s('session_id'),
            n('cost_usd'),
            s('error'),
            d('created_at'),
            d('updated_at')
        ]
    },
    {
        // One finding about an item, with its source. `confidence` is high, medium or low
        name: 'scout_findings',
        columns: [
            s('item_id'),
            s('claim'),
            s('source_url'),
            s('source_title'),
            s('quote'),
            s('confidence'),
            d('created_at')
        ]
    }
];

/** The table names, for code that reads or writes them. */
export const TABLE = {
    lists: 'scout_lists',
    items: 'scout_items',
    findings: 'scout_findings'
} as const;
