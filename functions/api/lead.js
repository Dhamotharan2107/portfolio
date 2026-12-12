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
import { verifyTurnstile } from '../_lib/turnstile.js';
import { checkLeadRateLimit } from '../_lib/ratelimit.js';

const FALLBACK_EMAIL = 'dhamotharan21072@gmail.com';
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

    // CAPTCHA first: it is the main defence and keeps junk away from KV.
    const captcha = await verifyTurnstile(env, body.turnstileToken, info.ip);
    if (!captcha.ok) {
        console.warn('lead captcha failed', captcha.error);
        return json(
            {
                ok: false,
                error: captcha.error === 'missing_token' ? 'captcha_required' : 'captcha_failed',
                message: 'Please complete the verification challenge and try again.',
            },
            400
        );
    }

    // Per-IP and global limits, only when KV is available.
    const limit = await checkLeadRateLimit(env, ipHash);
    if (!limit.allowed) {
        return json(
            {
                ok: false,
                error: 'rate_limited',
                message: 'Too many submissions. Please try again later.',
            },
            429,
            { 'Retry-After': String(limit.retryAfter) }
        );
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
    }

    // Email is the primary lead channel; WhatsApp is the fallback (and the
    // visitor-facing confirmation). A submission succeeds when either works.
    let emailDelivered = false;
    if (providerConfigured(env)) {
        const result = await sendEmail(env, {
            subject,
            html,
            text,
            replyTo: email || undefined,
        });
        emailDelivered = result.delivered;
        if (!result.delivered) console.error('lead email failed', result.error);
    }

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

    // If email did not go out, keep the lead in KV for 30 days so it is not
    // lost while the form is running on the WhatsApp fallback.
    if (!emailDelivered && env.VISITORS) {
        try {
            await env.VISITORS.put(
                `lead-fallback:${Date.now()}:${submissionId}`,
                JSON.stringify({
                    type,
                    name,
                    email,
                    phone,
                    message,
                    page,
                    visitorId,
                    location,
                    ip: info.ip,
                    userAgent: info.userAgent,
                    time: when,
                    whatsappSent,
                }),
                { expirationTtl: 60 * 60 * 24 * 30 }
            );
        } catch (err) {
            console.error('lead fallback store failed', err);
        }
    }

    if (emailDelivered || whatsappSent) {
        return json({ ok: true, emailDelivered, whatsappSent });
    }

    if (!providerConfigured(env)) {
        return json(
            {
                ok: false,
                error: 'email_not_configured',
                message: 'The form is not connected to email yet.',
                fallbackEmail: FALLBACK_EMAIL,
                whatsappConfigured: whatsappConfigured(env),
            },
            503
        );
    }

    return json(
        {
            ok: false,
            error: 'delivery_failed',
            message: 'I could not deliver your message right now.',
            fallbackEmail: FALLBACK_EMAIL,
            whatsappConfigured: whatsappConfigured(env),
        },
        502
    );
}

export async function onRequestGet() {
    return json({ ok: false, error: 'method_not_allowed' }, 405);
}
