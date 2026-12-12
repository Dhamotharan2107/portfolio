// Minimal SMTP client for Cloudflare Workers/Pages Functions.
// Cloudflare cannot run Python/smtplib, so this speaks SMTP directly over
// `cloudflare:sockets` using the same Zoho settings as zoho_mail_mcp.py:
//   ZOHO_SMTP_HOST   (default smtp.zoho.in)
//   ZOHO_SMTP_PORT   (default 465)
//   ZOHO_MAIL_EMAIL / ZOHO_MAIL_PASSWORD (app-specific password)

const SMTP_TIMEOUT_MS = 20000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function zohoConfigured(env) {
    return Boolean(env.ZOHO_MAIL_EMAIL && env.ZOHO_MAIL_PASSWORD);
}

function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function base64Utf8(value) {
    return bytesToBase64(encoder.encode(String(value)));
}

function wrapBase64(value) {
    return base64Utf8(value).replace(/(.{76})/g, '$1\r\n');
}

function encodeHeader(value) {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (/^[\x20-\x7e]*$/.test(text)) return text;
    return `=?UTF-8?B?${base64Utf8(text)}?=`;
}

function escapeAddress(value) {
    return String(value ?? '').replace(/[\r\n<>]/g, '').trim();
}

export function buildMimeMessage({ fromName, from, to, replyTo, subject, html, text }) {
    const boundary = `portfolio_${crypto.randomUUID().replace(/-/g, '')}`;
    const messageId = `<${crypto.randomUUID()}@dhamotharan.in>`;
    const display = fromName ? `${encodeHeader(fromName)} ` : '';
    const plain = text || String(html || '').replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();

    const headers = [
        `From: ${display}<${escapeAddress(from)}>`,
        `To: <${escapeAddress(to)}>`,
        `Subject: ${encodeHeader(subject)}`,
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: ${messageId}`,
        'MIME-Version: 1.0',
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ];
    if (replyTo) headers.splice(2, 0, `Reply-To: <${escapeAddress(replyTo)}>`);

    const body = [
        `--${boundary}`,
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(plain),
        `--${boundary}`,
        'Content-Type: text/html; charset=UTF-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrapBase64(html || `<pre>${plain}</pre>`),
        `--${boundary}--`,
        '',
    ].join('\r\n');

    return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

function withTimeout(promise, ms, onTimeout) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
            if (onTimeout) {
                try { onTimeout(); } catch (err) {}
            }
            reject(new Error('smtp_timeout'));
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Sends an email through Zoho SMTP (implicit TLS on 465 by default).
 * Throws on any SMTP error so callers can fall back to an HTTP provider.
 */
export async function sendSmtpMail(env, { to, subject, html, text, replyTo }) {
    const host = env.ZOHO_SMTP_HOST || 'smtp.zoho.in';
    const security = String(env.ZOHO_SMTP_SECURITY || 'ssl').toLowerCase();
    const port = Number(env.ZOHO_SMTP_PORT || (security === 'ssl' ? 465 : 587));
    const from = env.ZOHO_MAIL_EMAIL;
    const fromName = env.FROM_NAME || 'Dhamotharan Portfolio';

    const message = buildMimeMessage({
        fromName,
        from,
        to,
        replyTo,
        subject,
        html,
        text,
    });

    const { connect } = await import('cloudflare:sockets');
    if (security !== 'ssl') {
        throw new Error('smtp_unsupported_security: use ZOHO_SMTP_SECURITY=ssl (port 465)');
    }
    const socket = connect(
        { hostname: host, port, secureTransport: 'on' },
        { allowHalfOpen: false }
    );

    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    let buffer = '';

    const close = () => {
        try { reader.releaseLock(); } catch (err) {}
        try { writer.releaseLock(); } catch (err) {}
        try { socket.close(); } catch (err) {}
    };

    async function readResponse() {
        const lines = [];
        while (true) {
            let index = buffer.indexOf('\r\n');
            while (index === -1) {
                const { value, done } = await withTimeout(reader.read(), SMTP_TIMEOUT_MS, close);
                if (done) throw new Error('smtp_connection_closed');
                buffer += decoder.decode(value, { stream: true });
                index = buffer.indexOf('\r\n');
            }
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            lines.push(line);
            // "250-..." means more lines follow; "250 ..." is the final line.
            if (line.length >= 4 && line[3] === '-') continue;
            break;
        }
        const last = lines[lines.length - 1] || '';
        const code = Number(last.slice(0, 3));
        return { code, text: lines.join(' | ') };
    }

    async function expect(step, allowed) {
        const response = await readResponse();
        if (!allowed.includes(response.code)) {
            throw new Error(`smtp_${step}_rejected: ${response.code} ${response.text.slice(0, 300)}`);
        }
        return response;
    }

    async function command(step, line, allowed) {
        await withTimeout(writer.write(encoder.encode(`${line}\r\n`)), SMTP_TIMEOUT_MS, close);
        return expect(step, allowed);
    }

    try {
        await expect('greeting', [220]);

        const ehlo = await command('ehlo', 'EHLO dhamotharan.in', [250]);

        await command('auth_login', 'AUTH LOGIN', [334]);
        await command('auth_user', base64Utf8(from), [334]);
        await command('auth_pass', base64Utf8(env.ZOHO_MAIL_PASSWORD), [235]);

        await command('mail_from', `MAIL FROM:<${escapeAddress(from)}>`, [250]);
        const rcpt = await command('rcpt_to', `RCPT TO:<${escapeAddress(to)}>`, [250, 251]);
        await command('data', 'DATA', [354]);

        const stuffed = message.replace(/\r\n\./g, '\r\n..');
        await withTimeout(
            writer.write(encoder.encode(`${stuffed}\r\n.\r\n`)),
            SMTP_TIMEOUT_MS,
            close
        );
        await expect('message', [250]);

        try {
            await command('quit', 'QUIT', [221]);
        } catch (err) {
            // The message is already accepted; a broken QUIT must not fail the send.
        }

        return { delivered: true, provider: 'zoho', response: ehlo.text.slice(0, 100) };
    } finally {
        close();
    }
}
