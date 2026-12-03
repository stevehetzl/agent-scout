import Link from 'next/link';
import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { RetryItemButton } from '../../forms';
import { Empty, Loading, StatusPill } from '../../ui';
import { get_findings, get_item } from '@/lib/data';
import { console_session_url } from '@/lib/research-session';
import { require_user } from '@/lib/session';

export default function ItemPage({ params }: PageProps<'/items/[id]'>) {
    return (
        <main>
            <Suspense fallback={<Loading label="Loading the item…" kind="item" />}>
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
    // The demo is read only: no Retry
    const can_retry = item.status === 'failed' && !user.demo;
    const pending_text =
        item.status === 'researching'
            ? 'Being researched…'
            : item.status === 'failed'
              ? 'No summary: the research failed.'
              : 'Not researched yet.';
    return (
        <>
            <Link href={`/lists/${encodeURIComponent(item.list_id)}`} className="crumb">
                ← The list
            </Link>
            <div className="page-head">
                <div>
                    <h1 className="pre">{item.input}</h1>
                    <div className="meta">
                        <StatusPill status={item.status} />
                        {item.cost_usd !== null && (
                            <span>Research cost: ${item.cost_usd.toFixed(2)} (list price)</span>
                        )}
                        {item.source_row_id && <span>From InvokeDB row {item.source_row_id}</span>}
                    </div>
                </div>
            </div>

            {(item.error || (item.status === 'failed' && item.session_id)) && (
                <div className="callout callout-danger" role="alert">
                    {item.error && <p>{item.error}</p>}
                    {item.status === 'failed' && item.session_id && (
                        <p>
                            <a href={console_session_url(item.session_id)} rel="noopener noreferrer">
                                The session in the Console
                            </a>
                        </p>
                    )}
                    {can_retry && <RetryItemButton item_id={item.id} />}
                </div>
            )}
            {can_retry && !item.error && !item.session_id && (
                <RetryItemButton item_id={item.id} />
            )}

            {item.writeback_error && (
                <div className="callout callout-danger" role="alert">
                    <p>{item.writeback_error}</p>
                    <p>The research itself is done; its answers are below.</p>
                </div>
            )}

            <section className="section card" aria-labelledby="summary-heading">
                <h2 id="summary-heading">Summary</h2>
                <p className={item.summary ? 'summary-text' : 'muted'}>{item.summary || pending_text}</p>
            </section>

            <section className="section" aria-labelledby="answers-heading">
                <div className="section-head">
                    <h2 id="answers-heading">
                        Answers<span className="count">{answers.length}</span>
                    </h2>
                </div>
                {answers.length === 0 ? (
                    <Empty small>No answers yet.</Empty>
                ) : (
                    <dl className="answers">
                        {answers.map(([name, value]) => (
                            <div key={name} style={{ display: 'contents' }}>
                                <dt>{name}</dt>
                                <dd className={value === null || value === undefined ? 'not-found' : undefined}>
                                    {answer_text(value)}
                                </dd>
                            </div>
                        ))}
                    </dl>
                )}
            </section>

            <section className="section" aria-labelledby="findings-heading">
                <div className="section-head">
                    <h2 id="findings-heading">
                        Findings<span className="count">{findings.length}</span>
                    </h2>
                </div>
                {findings.length === 0 ? (
                    <Empty small>No findings yet.</Empty>
                ) : (
                    <ul className="findings">
                        {findings.map(f => {
                            const url = safe_url(f.source_url);
                            return (
                                <li key={f.id} className="card finding">
                                    <div className="finding-claim">
                                        <span>{f.claim}</span>
                                        {f.confidence && (
                                            <span className={`confidence confidence-${f.confidence}`}>
                                                {f.confidence}
                                                <span className="sr-only"> confidence</span>
                                            </span>
                                        )}
                                    </div>
                                    {f.quote && <blockquote className="quote">{f.quote}</blockquote>}
                                    {url ? (
                                        <a href={url} className="source" rel="noopener noreferrer nofollow">
                                            <span>{f.source_title || f.source_url} ↗</span>
                                            <span className="host">{new URL(url).host}</span>
                                        </a>
                                    ) : (
                                        f.source_title && <span className="source muted">{f.source_title}</span>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>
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
