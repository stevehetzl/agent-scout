'use client'; // Error boundaries must be Client Components

import Link from 'next/link';

// What a page shows when loading it fails (InvokeDB down, a network error). The error's own text
// is never shown: in production it is a generic message anyway, and it could name a service.
export default function ErrorPage({ retry }: { error: unknown; retry: () => void }) {
    return (
        <main>
            <div className="state" role="alert">
                <span className="state-icon state-icon-danger" aria-hidden="true">
                    !
                </span>
                <h1>Something went wrong</h1>
                <p className="muted">
                    Docket couldn&apos;t load this page. It may be a passing problem: try again in a
                    moment.
                </p>
                <div className="state-actions">
                    <button className="btn-primary" onClick={() => retry()}>
                        Try again
                    </button>
                    <Link href="/" className="btn">
                        Your lists
                    </Link>
                </div>
            </div>
        </main>
    );
}
