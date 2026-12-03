import type { Metadata, Viewport } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { sign_out_action } from './actions';
import { Logo } from './ui';
import { TAGLINE } from '@/lib/product';
import { viewer } from '@/lib/session';
import './globals.css';

export const metadata: Metadata = {
    title: 'Docket',
    description: TAGLINE
};

export const viewport: Viewport = {
    colorScheme: 'dark light',
    themeColor: [
        { media: '(prefers-color-scheme: light)', color: '#ffffff' },
        { color: '#232323' }
    ]
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
    return (
        <html lang="en">
            <body>
                <header className="header">
                    <div className="header-inner">
                        <Link href="/" className="brand">
                            <Logo />
                            Docket
                        </Link>
                        <Suspense>
                            <SignedIn />
                        </Suspense>
                    </div>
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
            <span className="header-login">
                <span className="avatar" aria-hidden="true">
                    {login.slice(0, 1)}
                </span>
                <span>{login}</span>
            </span>
            {v.status === 'ok' && (
                <Link href="/settings" className="btn-small">
                    Settings
                </Link>
            )}
            <button className="btn-small">Sign out</button>
        </form>
    );
}
