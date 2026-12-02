import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { get_findings, get_item } from '@/lib/data';
import { console_session_url } from '@/lib/research-session';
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
            {item.status === 'failed' && item.session_id && (
                <p>
                    <a href={console_session_url(item.session_id)} rel="noopener noreferrer">
                        The session in the Console
                    </a>
                </p>
            )}
            {item.cost_usd !== null && (
                <p className="muted">Research cost: ${item.cost_usd.toFixed(2)} (list price)</p>
            )}
            <h2>Summary</h2>
            <p className={item.summary ? 'pre' : 'muted'}>
                {item.summary || (item.status === 'researching' ? 'Being researched…' : 'Not researched yet.')}
            </p>
            <h2>Answers</h2>
            {answers.length === 0 ? (
                <p className="muted">None yet.</p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>Field</th>
                            <th>Answer</th>
                        </tr>
                    </thead>
                    <tbody>
                        {answers.map(([name, value]) => (
                            <tr key={name}>
                                <td>
                                    <strong>{name}</strong>
                                </td>
                                <td className={value === null ? 'muted' : undefined}>
                                    {answer_text(value)}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            <h2>Findings</h2>
            {findings.length === 0 ? (
                <p className="muted">None yet.</p>
            ) : (
                <ul>
                    {findings.map(f => (
                        <li key={f.id}>
                            {f.claim}{' '}
                            <span className={`confidence confidence-${f.confidence}`}>
                                {f.confidence} confidence
                            </span>
                            {f.quote && <blockquote>{f.quote}</blockquote>}
                            {safe_url(f.source_url) ? (
                                <a href={safe_url(f.source_url)} rel="noopener noreferrer nofollow">
                                    {f.source_title || f.source_url}
                                </a>
                            ) : (
                                f.source_title && <span className="muted">{f.source_title}</span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </>
    );
}

function answer_text(value: unknown): string {
    if (value === null || value === undefined) return 'Not found';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    return typeof value === 'string' ? value : JSON.stringify(value);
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
