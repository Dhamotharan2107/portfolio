// Cloudflare Turnstile verification for the lead endpoints.
// Free, privacy-friendly CAPTCHA that works well on Cloudflare Pages.

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function turnstileConfigured(env) {
    return Boolean(env.TURNSTILE_SECRET_KEY);
}

/**
 * Verifies a Turnstile token server-side.
 * Returns { ok: true, skipped?: true } when the secret is not configured,
 * so local/preview environments keep working before keys are added.
 */
export async function verifyTurnstile(env, token, ip) {
    if (!turnstileConfigured(env)) {
        console.warn('Turnstile skipped: TURNSTILE_SECRET_KEY is not configured');
        return { ok: true, skipped: true };
    }

    if (!token || typeof token !== 'string' || token.length > 2048) {
        return { ok: false, error: 'missing_token' };
    }

    try {
        const form = new FormData();
        form.append('secret', env.TURNSTILE_SECRET_KEY);
        form.append('response', token);
        if (ip && ip !== 'unknown') form.append('remoteip', ip);

        const res = await fetch(SITEVERIFY_URL, { method: 'POST', body: form });
        if (!res.ok) {
            return { ok: false, error: `siteverify_http_${res.status}` };
        }

        const data = await res.json();
        if (data && data.success === true) return { ok: true };

        const codes = Array.isArray(data && data['error-codes']) ? data['error-codes'].join(',') : '';
        return { ok: false, error: codes || 'verification_failed' };
    } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
    }
}
