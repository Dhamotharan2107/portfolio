// WhatsApp confirmation sender for Cloudflare Pages Functions.
// Files inside functions/ that start with "_" are treated as libraries, not routes.

export function whatsappConfigured(env) {
    return Boolean(env.WA_API_URL && env.WA_API_TOKEN && env.WA_DEVICE_ID);
}

/**
 * Keeps a leading "+" (E.164 style) and strips spaces, dashes and brackets.
 * Returns an empty string when the number is too short to be usable.
 */
export function normalizePhone(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 7) return '';
    return (raw.startsWith('+') ? '+' : '') + digits;
}

/**
 * Sends a template message through the WaGate API.
 * Returns { sent: boolean, error?: string }.
 */
export async function sendWhatsApp(env, { to, template, variables, idempotencyKey }) {
    if (!whatsappConfigured(env)) {
        return { sent: false, error: 'whatsapp_not_configured' };
    }

    const phone = normalizePhone(to);
    if (!phone) {
        return { sent: false, error: 'invalid_phone' };
    }

    const base = String(env.WA_API_URL).replace(/\/+$/, '');
    const url = `${base}/devices/${encodeURIComponent(env.WA_DEVICE_ID)}/messages`;

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${env.WA_API_TOKEN}`,
                'Content-Type': 'application/json',
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: JSON.stringify({
                to: phone,
                template,
                variables: variables || {},
            }),
        });

        if (!res.ok) {
            return { sent: false, error: `whatsapp_${res.status}: ${await res.text()}` };
        }
        return { sent: true };
    } catch (err) {
        return { sent: false, error: String(err && err.message ? err.message : err) };
    }
}
