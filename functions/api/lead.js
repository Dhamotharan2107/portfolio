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
    isValidEmail,
    isValidPhone,
} from '../_lib/email.js';
import { sendWhatsApp, whatsappConfigured } from '../_lib/whatsapp.js';

const FALLBACK_EMAIL = 'dhamotharan21072@gmail.com';
const MAX_PER_HOUR = 6;
const WA_TEMPLATE = 'portfolio_contact_confirmation';

function renderTranscript(transcript) {
    if (!Array.isArray(transcript) || transcript.length === 0) return '';
    const lines = transcript
        .slice(-20)
        .map((m) => {
            const role = m && m.role === 'user' ? 'Visitor' : 'Bot';
            const text = clean(m && m.text, 800);
            if (!text) return '';
            const color = role === 'Visitor' ? '#111827' : '#6b7280';
            return `<p style="margin:0 0 8px;"><strong style="color:${color};">${role}:</strong> <span style="color:#374151;">${escapeHtml(text)}</span></p>`;
        })
        .filter(Boolean)
        .join('');
    return `<div style="padding:12px 12px 4px;border-top:1px solid #e5e7eb;"><div style="font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#9ca3af;margin-bottom:8px;">Chat transcript</div>${lines}</div>`;
}

export async function onRequestPost({ request, env }) {
    const body = await readJson(request);
    if (!body || typeof body !== 'object') {
        return json({ ok: false, error: 'invalid_json' }, 400);
    }

    if (JSON.stringify(body).length > 40000) {
        return json({ ok: false, error: 'payload_too_large' }, 413);
    }

    // Honeypot: pretend success so bots do not learn anything.
    if (body.company) {
        return json({ ok: true });
    }

    const type = body.type === 'contact' ? 'contact' : 'chat';
    const name = clean(body.name, 120);
    const email = clean(body.email, 200);
    const phone = clean(body.phone, 40);
    const message = clean(body.message, 4000);
    const page = clean(body.page, 200) || '/';
    const visitorId = clean(body.visitorId, 80);
    const submissionId = crypto.randomUUID();

    if (!name) {
        return json({ ok: false, error: 'name_required', message: 'Please enter your name.' }, 400);
    }
    if (!email && !phone) {
        return json(
            { ok: false, error: 'contact_required', message: 'Please add an email address or phone number so I can reply.' },
            400
        );
    }
    if (email && !isValidEmail(email)) {
        return json({ ok: false, error: 'invalid_email', message: 'That email address does not look valid.' }, 400);
    }
    if (phone && !isValidPhone(phone)) {
        return json({ ok: false, error: 'invalid_phone', message: 'That phone number does not look valid.' }, 400);
    }
    if (type === 'contact' && !message) {
        return json({ ok: false, error: 'message_required', message: 'Please add a few project details.' }, 400);
    }

    const info = getClientInfo(request);
    const ipHash = await sha256Hex(info.ip);

    // Light-touch abuse protection, only when KV is available.
    if (env.VISITORS) {
        const bucket = Math.floor(Date.now() / (60 * 60 * 1000));
        const rateKey = `lead-rate:${ipHash}:${bucket}`;
        try {
            const current = Number(await env.VISITORS.get(rateKey)) || 0;
            if (current >= MAX_PER_HOUR) {
                return json(
                    { ok: false, error: 'rate_limited', message: 'Too many submissions. Please try again later.' },
                    429
                );
            }
            await env.VISITORS.put(rateKey, String(current + 1), { expirationTtl: 3600 });
        } catch (err) {
            console.error('lead rate limit failed', err);
        }
    }

    const location = formatLocation(info);
    const when = formatDateTime();
    const transcriptHtml = type === 'chat' ? renderTranscript(body.transcript) : '';

    const rows = [
        ['Name', escapeHtml(name)],
        ['Email', email ? `<a href="mailto:${escapeHtml(email)}" style="color:#2563eb;">${escapeHtml(email)}</a>` : ''],
        ['Phone', phone ? `<a href="tel:${escapeHtml(phone)}" style="color:#2563eb;">${escapeHtml(phone)}</a>` : ''],
        ['Message', message ? escapeHtml(message).replace(/\n/g, '<br>') : ''],
        ['Source', type === 'contact' ? 'Contact form' : 'Chat assistant'],
        ['Page', escapeHtml(page)],
        ['Location', escapeHtml(location)],
        ['IP address', escapeHtml(info.ip)],
        ['Device', escapeHtml(info.userAgent)],
        ['Visitor ID', escapeHtml(visitorId)],
        ['Time', escapeHtml(when)],
    ];

    const safeName = name.replace(/[\r\n]+/g, ' ');
    const safeEmail = email.replace(/[\r\n]+/g, ' ');
    const subject =
        type === 'contact'
            ? `New enquiry from ${safeName} — dhamotharan.in`
            : `New chat lead: ${safeName}${safeEmail ? ` (${safeEmail})` : ''}`;
    const html = emailWrapper(type === 'contact' ? 'New contact form enquiry' : 'New chat lead', rows) + transcriptHtml;
    const text = plainText(rows) + (type === 'chat' && body.transcript ? `\n\nChat transcript:\n${plainText(
        (body.transcript || []).slice(-20).map((m) => [m && m.role === 'user' ? 'Visitor' : 'Bot', m && m.text])
    )}` : '');

    if (!providerConfigured(env)) {
        console.error('Lead not emailed: no RESEND_API_KEY or BREVO_API_KEY configured');
        return json(
            {
                ok: false,
                error: 'email_not_configured',
                message: 'The form is not connected to email yet.',
                fallbackEmail: FALLBACK_EMAIL,
            },
            503
        );
    }

    const result = await sendEmail(env, {
        subject,
        html,
        text,
        replyTo: email || undefined,
    });

    if (!result.delivered) {
        console.error('lead email failed', result.error);
        return json(
            {
                ok: false,
                error: 'delivery_failed',
                message: 'I could not deliver your message right now.',
                fallbackEmail: FALLBACK_EMAIL,
            },
            502
        );
    }

    // Best-effort WhatsApp confirmation to the visitor. A failure here must never
    // block the enquiry itself, which has already reached the owner by email.
    let whatsappSent = false;
    if (phone && whatsappConfigured(env)) {
        const wa = await sendWhatsApp(env, {
            to: phone,
            template: WA_TEMPLATE,
            variables: { name },
            idempotencyKey: `portfolio-${submissionId}`,
        });
        whatsappSent = wa.sent;
        if (!wa.sent) console.error('lead whatsapp failed', wa.error);
    }

    return json({ ok: true, whatsappSent });
}

export async function onRequestGet() {
    return json({ ok: false, error: 'method_not_allowed' }, 405);
}
