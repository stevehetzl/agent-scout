import Link from 'next/link';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { NewListForm } from './forms';
import { get_lists, type ListSummary } from '@/lib/data';
import { ITEM_STATUSES } from '@/lib/lists';
import { TAGLINE } from '@/lib/product';
import { require_user } from '@/lib/session';

export default function Home() {
    return (
        <main>
            <h1>agent-scout</h1>
            <p className="muted">{TAGLINE}</p>
            <Suspense fallback={<p className="muted">Loading your lists…</p>}>
                <YourLists />
            </Suspense>
        </main>
    );
}

async function YourLists() {
    await connection(); // read the lists at request time, never during the build
    const user = await require_user();
    const lists = await get_lists(user.id);
    return (
        <>
            <h2>Lists</h2>
            <Lists lists={lists} />
            <h2>New list</h2>
            <NewListForm />
        </>
    );
}

function Lists({ lists }: { lists: ListSummary[] }) {
    if (!lists.length) return <p className="muted">No lists yet: make one below.</p>;
    return (
        <table>
            <thead>
                <tr>
                    <th>Name</th>
                    {ITEM_STATUSES.map(s => (
                        <th key={s} className="num">
                            {s}
                        </th>
                    ))}
                    <th className="num">total</th>
                </tr>
            </thead>
            <tbody>
                {lists.map(list => (
                    <tr key={list.id}>
                        <td>
                            <Link href={`/lists/${encodeURIComponent(list.id)}`}>{list.name}</Link>
                        </td>
                        {ITEM_STATUSES.map(s => (
                            <td key={s} className="num">
                                {list.counts[s]}
                            </td>
                        ))}
                        <td className="num">{list.total}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
