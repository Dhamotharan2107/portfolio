// Shared helpers for Cloudflare Pages Functions.
// Files inside functions/ that start with "_" are treated as libraries, not routes.

import { zohoConfigured, sendSmtpMail } from './smtp.js';

export const JSON_HEADERS = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
};

export function json(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...JSON_HEADERS, ...extraHeaders },
    });
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export async function sha256Hex(input) {
    const data = new TextEncoder().encode(String(input));
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^[+]?[\d\s().-]{7,20}$/;

export function isValidEmail(value) {
    return typeof value === 'string' && EMAIL_RE.test(value.trim());
}

export function isValidPhone(value) {
    return typeof value === 'string' && PHONE_RE.test(value.trim());
}

export function clean(value, max = 2000) {
    return String(value ?? '').trim().slice(0, max);
}

/**
 * Details about the caller, derived from Cloudflare's edge headers.
 * CF-Connecting-IP is set by Cloudflare and cannot be spoofed by the browser.
 */
export function getClientInfo(request) {
    const cf = request.cf || {};
    const forwarded = request.headers.get('x-forwarded-for') || '';
    const ip =
        request.headers.get('cf-connecting-ip') ||
        forwarded.split(',')[0].trim() ||
        'unknown';

    return {
        ip,
        country: cf.country || '',
        city: cf.city || '',
        region: cf.region || '',
        timezone: cf.timezone || '',
        colo: cf.colo || '',
        asn: cf.asn || '',
        latitude: cf.latitude || '',
        longitude: cf.longitude || '',
        userAgent: clean(request.headers.get('user-agent') || 'unknown', 500),
        referer: clean(request.headers.get('referer') || '', 500),
    };
}

export function formatLocation(info) {
    return [info.city, info.region, info.country].filter(Boolean).join(', ') || 'Unknown location';
}

export function formatDateTime(date = new Date()) {
    return new Intl.DateTimeFormat('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'medium',
        timeZone: 'Asia/Kolkata',
    }).format(date) + ' IST';
}

export function providerConfigured(env) {
    return zohoConfigured(env) || Boolean(env.RESEND_API_KEY || env.BREVO_API_KEY);
}

/**
 * Sends an email through Zoho SMTP (preferred), falling back to Resend or Brevo.
 * Configure ZOHO_MAIL_EMAIL / ZOHO_MAIL_PASSWORD (plus ZOHO_SMTP_HOST,
 * ZOHO_SMTP_PORT, ZOHO_SMTP_SECURITY=ssl), or one of RESEND_API_KEY / BREVO_API_KEY.
 * Returns { delivered: boolean, error?: string }.
 */
export async function sendEmail(env, { subject, html, text, replyTo, to }) {
    const recipient = to || env.NOTIFY_EMAIL || 'contact@dhamotharan.in';

    // Zoho SMTP is preferred when configured (matches zoho_mail_mcp.py).
    if (zohoConfigured(env)) {
        try {
            const result = await sendSmtpMail(env, {
                to: recipient,
                subject,
                html,
                text,
                replyTo,
            });
            if (result.delivered) return result;
        } catch (err) {
            console.error('zoho smtp failed', err);
            // Fall through to Resend/Brevo so a lead is not lost.
        }
    }

    try {
        if (env.RESEND_API_KEY) {
            const from = env.FROM_EMAIL || 'Portfolio <onboarding@resend.dev>';
            const res = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${env.RESEND_API_KEY}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from,
                    to: [recipient],
                    subject,
                    html,
                    text,
                    ...(replyTo && isValidEmail(replyTo) ? { reply_to: replyTo } : {}),
                }),
            });
            if (!res.ok) {
                return { delivered: false, error: `resend_${res.status}: ${await res.text()}` };
            }
            return { delivered: true };
        }

        if (env.BREVO_API_KEY) {
            const fromEmail = env.FROM_EMAIL || 'contact@dhamotharan.in';
            const res = await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'api-key': env.BREVO_API_KEY,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: JSON.stringify({
                    sender: { name: env.FROM_NAME || 'Portfolio', email: fromEmail },
                    to: [{ email: recipient }],
                    subject,
                    htmlContent: html,
                    textContent: text,
                    ...(replyTo && isValidEmail(replyTo) ? { replyTo: { email: replyTo } } : {}),
                }),
            });
            if (!res.ok) {
                return { delivered: false, error: `brevo_${res.status}: ${await res.text()}` };
            }
            return { delivered: true };
        }

        return { delivered: false, error: 'no_email_provider_configured' };
    } catch (err) {
        return { delivered: false, error: String(err && err.message ? err.message : err) };
    }
}

export function emailWrapper(title, rows) {
    const rowsHtml = rows
        .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
        .map(
            ([label, value]) => `
            <tr>
                <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td>
                <td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#111827;font-size:14px;word-break:break-word;">${value}</td>
            </tr>`
        )
        .join('');

    return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
        <div style="padding:18px 20px;background:linear-gradient(135deg,#2563eb,#7c3aed);color:#ffffff;">
            <h2 style="margin:0;font-size:18px;">${escapeHtml(title)}</h2>
        </div>
        <table style="width:100%;border-collapse:collapse;">${rowsHtml}</table>
        <div style="padding:14px 20px;color:#9ca3af;font-size:12px;">
            Sent automatically from dhamotharan.in
        </div>
    </div>
</body></html>`;
}

export function plainText(rows) {
    return rows
        .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
        .map(([label, value]) => `${label}: ${String(value).replace(/<[^>]*>/g, '')}`)
        .join('\n');
}

export async function readJson(request) {
    const type = request.headers.get('content-type') || '';
    if (!type.includes('application/json')) return null;
    try {
        return await request.json();
    } catch {
        return null;
    }
}
