import { Logo } from '../ui';

export default function NotInvitedPage() {
    return (
        <main className="hero">
            <div className="hero-card">
                <Logo size={40} />
                <h1>Not invited yet</h1>
                <p className="muted">
                    Docket is open to invited GitHub accounts only, and yours isn&apos;t one of them
                    yet. Ask the owner to add your GitHub login.
                </p>
            </div>
        </main>
    );
}
