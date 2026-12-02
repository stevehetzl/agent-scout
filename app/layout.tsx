import type { Metadata } from 'next';
import { TAGLINE } from '@/lib/product';
import './globals.css';

export const metadata: Metadata = {
    title: 'agent-scout',
    description: TAGLINE
};

export default function RootLayout({ children }: LayoutProps<'/'>) {
    return (
        <html lang="en">
            <body>{children}</body>
        </html>
    );
}
