import 'server-only';

// The two GitHub calls of the OAuth sign-in: trade the code for a token, then read who it
// belongs to. The token is used once and never stored. `fetch` is injectable so tests run without
// the network. Errors say what failed, never the client secret, the code or the token.

export type GitHubUser = { github_id: number; login: string };

export type GitHubOptions = {
    client_id: string;
    client_secret: string;
    fetch?: typeof fetch;
};

export class GitHubError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'GitHubError';
    }
}

/** The GitHub user who approved the sign-in that returned `code`. */
export async function github_user(
    code: string,
    redirect_uri: string,
    options: GitHubOptions
): Promise<GitHubUser> {
    const f = options.fetch ?? globalThis.fetch;

    const token_res = await f('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
            client_id: options.client_id,
            client_secret: options.client_secret,
            code,
            redirect_uri
        })
    });
    if (!token_res.ok) throw new GitHubError(`access_token: HTTP ${token_res.status}`);
    const token_body = (await token_res.json().catch(() => null)) as Record<string, unknown> | null;
    const token = token_body?.access_token;
    if (typeof token !== 'string' || !token) {
        // GitHub answers 200 with an `error` code (e.g. bad_verification_code) on failure
        const why = typeof token_body?.error === 'string' ? token_body.error : 'no access_token';
        throw new GitHubError(`access_token: ${why.slice(0, 100)}`);
    }

    const user_res = await f('https://api.github.com/user', {
        headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'agent-scout',
            'x-github-api-version': '2022-11-28'
        }
    });
    if (!user_res.ok) throw new GitHubError(`user: HTTP ${user_res.status}`);
    const user = (await user_res.json().catch(() => null)) as Record<string, unknown> | null;
    const id = user?.id;
    const login = user?.login;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof login !== 'string' || !login) {
        throw new GitHubError('user: no id or login in the answer');
    }
    return { github_id: id, login };
}
