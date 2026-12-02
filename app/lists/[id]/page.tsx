import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { AddItemsForm } from '../../forms';
import { get_items, get_list } from '@/lib/data';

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
    const [list, items] = await Promise.all([get_list(id), get_items(id)]);
    if (!list) notFound();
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
            <h2>Items ({items.length})</h2>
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
                                <td className="muted">{item.summary || '–'}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    );
}
