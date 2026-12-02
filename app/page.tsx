import { STEPS, TAGLINE } from '@/lib/product';

export default function Home() {
    return (
        <main>
            <h1>agent-scout</h1>
            <p className="muted">{TAGLINE}</p>
            <ol>
                {STEPS.map(step => (
                    <li key={step}>{step}</li>
                ))}
            </ol>
            <p className="muted">Under construction.</p>
        </main>
    );
}
