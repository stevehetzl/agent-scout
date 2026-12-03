'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** How often a page with work under way asks the server for its latest state. */
export const REFRESH_MS = 15_000;

/**
 * Refreshes the page's Server Components every REFRESH_MS while `active` (research or a search is
 * running), so results that arrive by webhook show without a reload. Makes no requests while
 * inactive or while the tab is hidden; refreshes once when a hidden tab comes back.
 */
export function AutoRefresh({ active }: { active: boolean }) {
    const router = useRouter();
    useEffect(() => {
        if (!active) return;
        let timer: ReturnType<typeof setInterval> | null = null;
        const start = () => {
            if (timer === null) timer = setInterval(() => router.refresh(), REFRESH_MS);
        };
        const stop = () => {
            if (timer !== null) clearInterval(timer);
            timer = null;
        };
        const on_visibility = () => {
            if (document.hidden) {
                stop();
            } else {
                router.refresh();
                start();
            }
        };
        if (!document.hidden) start();
        document.addEventListener('visibilitychange', on_visibility);
        return () => {
            stop();
            document.removeEventListener('visibilitychange', on_visibility);
        };
    }, [active, router]);
    return null;
}
