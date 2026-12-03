import Link from 'next/link';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { AddItemsForm, ResearchButton, WebhookPanel } from '../../forms';
import { get_items, get_list } from '@/lib/data';
import { console_session_url } from '@/lib/research-session';
import { require_user } from '@/lib/session';
import { curl_example, request_origin, webhook_url } from '@/lib/webhook';

export default function ListPage({ params }: PageProps<'/lists/[id]'>) {
    return (
        <main>
            <p>
                <Link href="/">← Lists</Link>
            </p>
            <Suspense fallback={<p className="muted">Loading the list…</p>}>
                <ListView params={params} />
            </Suspense>
        </main>
    );
}

async function ListView({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    await connection();
    const user = await require_user();
    // Another user's list is a 404, the same as one that doesn't exist
    const list = await get_list(id, user.id);
    if (!list) notFound();
    const items = await get_items(list);
    const waiting = items.filter(item => item.status === 'new').length;
    const origin = request_origin(await headers());
    return (
        <>
            <h1>{list.name}</h1>
            <h2>Brief</h2>
            <p className="pre">{list.brief}</p>
            {list.fields.length > 0 && (
                <>
                    <h2>Fields</h2>
                    <ul>
                        {list.fields.map(f => (
                            <li key={f.name}>
                                <strong>{f.name}</strong> <span className="muted">({f.type})</span>
                                {f.description && <> {f.description}</>}
                            </li>
                        ))}
                    </ul>
                </>
            )}
            <h2>Add items</h2>
            <AddItemsForm list_id={list.id} />
            <h2>Add items from anywhere</h2>
            <WebhookPanel
                list_id={list.id}
                url={list.webhook_token ? webhook_url(origin, list.id, list.webhook_token) : null}
                curl={list.webhook_token ? curl_example(origin, list.id, list.webhook_token) : null}
            />
            <h2>Items ({items.length})</h2>
            {waiting > 0 && <ResearchButton list_id={list.id} waiting={waiting} />}
            {items.length === 0 ? (
                <p className="muted">No items yet.</p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>Item</th>
                            <th>Status</th>
                            <th>Summary</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map(item => (
                            <tr key={item.id}>
                                <td>
                                    <Link href={`/items/${encodeURIComponent(item.id)}`}>{item.input}</Link>
                                </td>
                                <td>
                                    <span className={`status status-${item.status}`}>{item.status}</span>
                                </td>
                                <td className="muted">
                                    {item.status === 'failed' ? (
                                        <>
                                            {item.error || 'The research failed.'}
                                            {item.session_id && (
                                                <>
                                                    {' '}
                                                    <a
                                                        href={console_session_url(item.session_id)}
                                                        rel="noopener noreferrer"
                                                    >
                                                        The session in the Console
                                                    </a>
                                                </>
                                            )}
                                        </>
                                    ) : (
                                        item.summary || '–'
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    );
}
