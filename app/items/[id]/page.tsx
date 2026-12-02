import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { get_findings, get_item } from '@/lib/data';
import { require_user } from '@/lib/session';

export default function ItemPage({ params }: PageProps<'/items/[id]'>) {
    return (
        <main>
            <Suspense fallback={<p className="muted">Loading the item…</p>}>
                <ItemView params={params} />
            </Suspense>
        </main>
    );
}

async function ItemView({ params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    await connection();
    const user = await require_user();
    // An item on another user's list is a 404, the same as one that doesn't exist
    const item = await get_item(id, user.id);
    if (!item) notFound();
    const findings = await get_findings(item);
    const answers = Object.entries(item.answers);
    return (
        <>
            <p>
                <Link href={`/lists/${encodeURIComponent(item.list_id)}`}>← The list</Link>
            </p>
            <h1 className="pre">{item.input}</h1>
            <p>
                <span className={`status status-${item.status}`}>{item.status}</span>
            </p>
            {item.error && <p className="errors">{item.error}</p>}
            <h2>Summary</h2>
            <p className={item.summary ? 'pre' : 'muted'}>{item.summary || 'Not researched yet.'}</p>
            <h2>Answers</h2>
            {answers.length === 0 ? (
                <p className="muted">None yet.</p>
            ) : (
                <dl>
                    {answers.map(([name, value]) => (
                        <div key={name}>
                            <dt>{name}</dt>
                            <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
                        </div>
                    ))}
                </dl>
            )}
            <h2>Findings</h2>
            {findings.length === 0 ? (
                <p className="muted">None yet.</p>
            ) : (
                <ul>
                    {findings.map(f => (
                        <li key={f.id}>
                            {f.claim} <span className="muted">({f.confidence})</span>
                            {f.quote && <blockquote>{f.quote}</blockquote>}
                            {safe_url(f.source_url) && (
                                <a href={safe_url(f.source_url)} rel="noopener noreferrer nofollow">
                                    {f.source_title || f.source_url}
                                </a>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}

/** Only http(s) links from findings are shown: a source URL comes from the web. */
function safe_url(url: string): string | undefined {
    try {
        const u = new URL(url);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : undefined;
    } catch {
        return undefined;
    }
}
