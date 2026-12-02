import { Suspense } from 'react';
import { TAGLINE } from '@/lib/product';

export default function SignInPage({ searchParams }: PageProps<'/signin'>) {
    return (
        <main>
            <h1>agent-scout</h1>
            <p className="muted">{TAGLINE}</p>
            <Suspense>
                <Failed searchParams={searchParams} />
            </Suspense>
            {/* A plain link, not next/link: /auth/github is a route that redirects to GitHub */}
            <a className="button" href="/auth/github">
                Sign in with GitHub
            </a>
        </main>
    );
}

async function Failed({ searchParams }: Pick<PageProps<'/signin'>, 'searchParams'>) {
    const { error } = await searchParams;
    return error ? <p className="errors">Signing in didn&apos;t work. Try again.</p> : null;
}
