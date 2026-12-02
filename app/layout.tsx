import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { sign_out_action } from './actions';
import { TAGLINE } from '@/lib/product';
import { viewer } from '@/lib/session';
import './globals.css';

export const metadata: Metadata = {
    title: 'agent-scout',
    description: TAGLINE
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
    return (
        <html lang="en">
            <body>
                <header className="header">
                    <Link href="/">agent-scout</Link>
                    <Suspense>
                        <SignedIn />
                    </Suspense>
                </header>
                {children}
            </body>
        </html>
    );
}

/** The signed-in login and "Sign out" (also for someone taken off the allow-list). */
async function SignedIn() {
    const v = await viewer();
    if (v.status === 'signed-out') return null;
    const login = v.status === 'ok' ? v.user.login : v.login;
    return (
        <form action={sign_out_action} className="header-user">
            <span className="muted">{login}</span>
            <button>Sign out</button>
        </form>
    );
}
