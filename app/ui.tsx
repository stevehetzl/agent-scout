// The small pieces every page shares: the logo, item status pills, empty states and loading
// skeletons. The styles are in globals.css.

import type { ReactNode } from 'react';
import { ITEM_STATUSES, type ItemStatus } from '@/lib/lists';

const STATUS_LABEL: Record<ItemStatus, string> = {
    new: 'New',
    queued: 'Queued',
    researching: 'Researching',
    done: 'Done',
    failed: 'Failed'
};

export function Logo({ size = 22 }: { size?: number }) {
    return (
        <svg
            className="brand-mark"
            width={size}
            height={size}
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
        >
            <rect width="24" height="24" rx="6" fill="#5a4bc9" />
            <rect x="6" y="7" width="12" height="2" rx="1" fill="#fff" />
            <rect x="6" y="11" width="9" height="2" rx="1" fill="#fff" opacity="0.8" />
            <rect x="6" y="15" width="6" height="2" rx="1" fill="#fff" opacity="0.6" />
        </svg>
    );
}

/** An item's status; "researching" pulses. */
export function StatusPill({ status }: { status: ItemStatus }) {
    return (
        <span className={`pill pill-${status}`}>
            <span className="pill-dot" aria-hidden="true" />
            {STATUS_LABEL[status]}
        </span>
    );
}

/** A list's items by status: a bar and the counts. */
export function StatusCounts({ counts, total }: { counts: Record<ItemStatus, number>; total: number }) {
    return (
        <>
            {total > 0 && (
                <div className="progress" aria-hidden="true">
                    {(['done', 'researching', 'failed', 'queued', 'new'] as const).map(s =>
                        counts[s] > 0 ? (
                            <span
                                key={s}
                                className={`bar-${s}`}
                                style={{ width: `${(counts[s] / total) * 100}%` }}
                            />
                        ) : null
                    )}
                </div>
            )}
            <ul className="counts">
                {ITEM_STATUSES.map(s => (
                    <li key={s}>
                        <span className={`dot dot-${s}`} aria-hidden="true" />
                        <strong>{counts[s]}</strong> {STATUS_LABEL[s].toLowerCase()}
                    </li>
                ))}
            </ul>
        </>
    );
}

export function Empty({ title, children, small }: { title?: string; children?: ReactNode; small?: boolean }) {
    return (
        <div className={small ? 'empty empty-small' : 'empty'}>
            {title && <strong>{title}</strong>}
            {children}
        </div>
    );
}

/** A loading placeholder: shimmering blocks, announced to screen readers by `label`. */
export function Loading({ label, kind }: { label: string; kind: 'cards' | 'rows' | 'item' }) {
    return (
        <div className="stack" role="status" aria-busy="true">
            <span className="sr-only">{label}</span>
            <span className="skeleton skeleton-title" aria-hidden="true" />
            <span className="skeleton skeleton-line" style={{ width: '70%' }} aria-hidden="true" />
            {kind === 'cards' && (
                <div className="list-cards" aria-hidden="true" style={{ marginTop: '1rem' }}>
                    <span className="skeleton skeleton-card" />
                    <span className="skeleton skeleton-card" />
                    <span className="skeleton skeleton-card" />
                </div>
            )}
            {kind === 'rows' && (
                <div className="rows" aria-hidden="true" style={{ marginTop: '1rem' }}>
                    {[0, 1, 2, 3].map(i => (
                        <span key={i} className="skeleton skeleton-row" />
                    ))}
                </div>
            )}
            {kind === 'item' && (
                <div className="stack" aria-hidden="true" style={{ marginTop: '1rem' }}>
                    <span className="skeleton skeleton-card" />
                    <span className="skeleton skeleton-card" />
                </div>
            )}
        </div>
    );
}
