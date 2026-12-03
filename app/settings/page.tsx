import Link from 'next/link';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { RevokeTokenButton, RunnerTokenForm } from '../forms';
import { Empty, Loading } from '../ui';
import { get_runner_tokens } from '@/lib/data';
import { require_user } from '@/lib/session';
import { request_origin } from '@/lib/webhook';

export default function SettingsPage() {
    return (
        <main>
            <Link href="/" className="crumb">
                ← Lists
            </Link>
            <div className="page-head">
                <div>
                    <h1>Settings</h1>
                    <p className="muted">Runners: research on your own machine with your Claude subscription.</p>
                </div>
            </div>
            <Suspense fallback={<Loading label="Loading your runner tokens…" kind="rows" />}>
                <RunnerTokens />
            </Suspense>
        </main>
    );
}

async function RunnerTokens() {
    await connection();
    const user = await require_user();
    const tokens = await get_runner_tokens(user.id);
    const origin = request_origin(await headers());
    return (
        <>
            <section className="card" aria-labelledby="runner-heading">
                <h2 id="runner-heading">Runner tokens</h2>
                <p className="card-sub">
                    A runner (<code>runner/docket-runner.mjs</code>) researches the items of your lists
                    that your own runner researches, on your machine, with headless Claude Code signed in
                    to your Claude subscription. Its token only ever gets your items. See the README:
                    &ldquo;Run research on your own machine&rdquo;.
                </p>
                <p className="muted small">
                    Run it with <code>DOCKET_URL={origin}</code> and the token as{' '}
                    <code>DOCKET_RUNNER_TOKEN</code>. Keep the token secret: anyone with it can read
                    your queued items and save results on them.
                </p>
                <RunnerTokenForm />
            </section>

            <section className="section" aria-labelledby="tokens-heading">
                <div className="section-head">
                    <h2 id="tokens-heading">
                        Your tokens<span className="count">{tokens.length}</span>
                    </h2>
                </div>
                {tokens.length === 0 ? (
                    <Empty title="No runner tokens yet" small>
                        Make one above for each machine that runs a runner.
                    </Empty>
                ) : (
                    <ul className="rows">
                        {tokens.map(t => (
                            <li key={t.id} className="row">
                                <span className="row-title">{t.name}</span>
                                <span className="muted small">
                                    Made {t.created_at.slice(0, 10)}
                                    {t.last_used_at
                                        ? `, last used ${t.last_used_at.slice(0, 16).replace('T', ' ')} UTC`
                                        : ', never used'}
                                </span>
                                <RevokeTokenButton token_id={t.id} name={t.name} />
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </>
    );
}
