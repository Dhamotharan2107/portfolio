// Small fixed-window rate limiter backed by the VISITORS KV namespace.
// KV is eventually consistent, so counters are approximate — Turnstile is the
// primary spam defence and this adds a cheap per-IP / global ceiling on top.

const IP_WINDOWS = [
    { name: '10m', span: 10 * 60 * 1000, max: 5 },
    { name: '1h', span: 60 * 60 * 1000, max: 12 },
    { name: '1d', span: 24 * 60 * 60 * 1000, max: 30 },
];

const GLOBAL_WINDOW = { name: 'global-1h', span: 60 * 60 * 1000, max: 100 };

function bucketFor(scope, window, now) {
    const start = Math.floor(now / window.span) * window.span;
    return {
        key: `lead-rate:${scope}:${window.name}:${start}`,
        span: window.span,
        max: window.max,
        resetAt: start + window.span,
    };
}

async function readCount(env, key) {
    try {
        return Number(await env.VISITORS.get(key)) || 0;
    } catch (err) {
        console.error('rate limit read failed', err);
        return 0;
    }
}

async function bump(env, bucket) {
    try {
        const current = await readCount(env, bucket.key);
        await env.VISITORS.put(bucket.key, String(current + 1), {
            expirationTtl: Math.max(60, Math.ceil(bucket.span / 1000) + 60),
        });
    } catch (err) {
        console.error('rate limit write failed', err);
    }
}

/**
 * Checks the per-IP and global lead limits.
 * Returns { allowed: true } or { allowed: false, retryAfter, scope }.
 */
export async function checkLeadRateLimit(env, ipHash) {
    if (!env.VISITORS) {
        console.warn('Rate limiting skipped: VISITORS KV namespace is not bound');
        return { allowed: true, skipped: true };
    }

    const now = Date.now();
    const buckets = [
        ...IP_WINDOWS.map((w) => bucketFor(`ip:${ipHash}`, w, now)),
        bucketFor('global', GLOBAL_WINDOW, now),
    ];

    const counts = await Promise.all(buckets.map((b) => readCount(env, b.key)));

    const exceeded = buckets
        .map((bucket, index) => ({ bucket, count: counts[index] }))
        .filter(({ bucket, count }) => count >= bucket.max);

    if (exceeded.length) {
        // The longest blocked window determines when the caller may retry.
        const longest = exceeded.reduce((a, b) => (a.bucket.resetAt >= b.bucket.resetAt ? a : b));
        const retryAfter = Math.max(30, Math.ceil((longest.bucket.resetAt - now) / 1000));
        return {
            allowed: false,
            retryAfter,
            scope: longest.bucket.key.includes(':global:') ? 'global' : 'ip',
        };
    }

    // Only count submissions that passed validation + CAPTCHA.
    await Promise.all(buckets.map((bucket) => bump(env, bucket)));

    return { allowed: true };
}
