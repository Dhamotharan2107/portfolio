import {
    json,
    getClientInfo,
    sha256Hex,
    formatLocation,
    formatDateTime,
    sendEmail,
    providerConfigured,
    emailWrapper,
    plainText,
    readJson,
    escapeHtml,
    clean,
} from '../_lib/email.js';

// Fallback de-dupe used only when the VISITORS KV binding is not configured.
// It survives inside a single Worker isolate, which is enough to stop refresh spam
// in most cases. Configure the KV binding for reliable, long-lived de-duplication.
const memorySeen = new Map();

const DEDUPE_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days
const MEMORY_TTL_MS = 60 * 60 * 1000; // 1 hour

export async function onRequestPost({ request, env }) {
    const body = await readJson(request);
    if (!body || typeof body !== 'object') {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    if (JSON.stringify(body).length > 20000) {
        return json({ ok: false, error: 'payload_too_large' }, 413);
    }

    // Honeypot: real users never fill this hidden field.
    if (body.company) {
        return json({ ok: true, unique: false });
    }

    const info = getClientInfo(request);
    const ipHash = await sha256Hex(info.ip);
    const key = `visit:${ipHash}`;
    const now = Date.now();

    // Optional allow-list of IPs to ignore (e.g. your own office/home IP).
    const ignored = String(env.IGNORE_IPS || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    if (ignored.includes(info.ip)) {
        return json({ ok: true, unique: false, ignored: true });
    }

    let alreadySeen = false;
    let count = 1;

    try {
        if (env.VISITORS) {
            const existing = await env.VISITORS.get(key, { type: 'json' });
            if (existing) {
                alreadySeen = true;
                count = (Number(existing.count) || 1) + 1;
                await env.VISITORS.put(
                    key,
                    JSON.stringify({ firstSeen: existing.firstSeen || new Date().toISOString(), count }),
                    { expirationTtl: DEDUPE_TTL_SECONDS }
                );
            } else {
                await env.VISITORS.put(
                    key,
                    JSON.stringify({ firstSeen: new Date().toISOString(), count: 1 }),
                    { expirationTtl: DEDUPE_TTL_SECONDS }
                );
            }
        } else {
            if (memorySeen.size > 1000) {
                for (const [seenIp, seenAt] of memorySeen) {
                    if (now - seenAt > MEMORY_TTL_MS) memorySeen.delete(seenIp);
                }
                if (memorySeen.size > 2000) memorySeen.clear();
            }
            const seenAt = memorySeen.get(ipHash);
            if (seenAt && now - seenAt < MEMORY_TTL_MS) {
                alreadySeen = true;
                count = 2;
            } else {
                memorySeen.set(ipHash, now);
            }
        }
    } catch (err) {
        // Never let storage problems stop a visit from being recorded.
        console.error('visitor dedupe failed', err);
    }

    if (alreadySeen) {
        return json({ ok: true, unique: false });
    }

    const visitorId = clean(body.visitorId, 80);
    const page = clean(body.page, 200) || '/';
    const referrer = clean(body.referrer, 500);
    const screen = clean(body.screen, 40);
    const language = clean(body.language, 40);
    const timezone = clean(body.timezone, 80);
    const location = formatLocation(info);
    const when = formatDateTime();

    const rows = [
        ['IP address', escapeHtml(info.ip)],
        ['Location', escapeHtml(location)],
        ['ISP / ASN', escapeHtml(info.asn ? `AS${info.asn}` : '')],
        ['Cloudflare PoP', escapeHtml(info.colo)],
        ['Page', escapeHtml(page)],
        ['Referrer', referrer ? `<a href="${escapeHtml(referrer)}" style="color:#2563eb;">${escapeHtml(referrer)}</a>` : 'Direct / none'],
        ['Device', escapeHtml(info.userAgent)],
        ['Screen', escapeHtml(screen)],
        ['Language', escapeHtml(language)],
        ['Visitor timezone', escapeHtml(timezone)],
        ['Visitor ID', escapeHtml(visitorId)],
        ['Time', escapeHtml(when)],
    ];

    const subject = `New visitor on dhamotharan.in — ${location}`;
    const html = emailWrapper('New unique visitor', rows);
    const text = plainText(rows);

    let delivered = false;
    if (providerConfigured(env)) {
        const result = await sendEmail(env, { subject, html, text });
        delivered = result.delivered;
        if (!result.delivered) console.error('visitor email failed', result.error);
    } else {
        console.warn('Visitor email skipped: no RESEND_API_KEY or BREVO_API_KEY configured');
    }

    return json({ ok: true, unique: true, delivered, count });
}

export async function onRequestGet() {
    return json({ ok: false, error: 'method_not_allowed' }, 405);
}
