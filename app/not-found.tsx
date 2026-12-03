import Link from 'next/link';

// A list or item that doesn't exist (or isn't yours), or any unknown URL.
export default function NotFound() {
    return (
        <main>
            <div className="state">
                <span className="state-icon state-icon-accent" aria-hidden="true">
                    ?
                </span>
                <h1>Not found</h1>
                <p className="muted">There&apos;s nothing here, or it isn&apos;t yours to see.</p>
                <div className="state-actions">
                    <Link href="/" className="btn btn-primary">
                        Your lists
                    </Link>
                </div>
            </div>
        </main>
    );
}
