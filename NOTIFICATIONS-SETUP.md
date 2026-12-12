# Visitor notifications + chat lead capture

This adds two Cloudflare Pages Functions to the static portfolio:

| Endpoint | What it does |
| --- | --- |
| `POST /api/track` | Runs once per browser session. Reads the real visitor IP from Cloudflare (`CF-Connecting-IP`), de-duplicates unique visitors by a **hashed IP** in KV (90-day TTL), and emails you on the first visit. |
| `POST /api/lead` | Receives the contact form and the chatbot lead form (name + email/phone + message + chat transcript) and emails it to you. |

Source files:

- `functions/api/track.js`
- `functions/api/lead.js`
- `functions/_lib/email.js` (shared helpers — the leading `_` keeps it out of routing)
- `functions/_lib/whatsapp.js` (WaGate confirmation sender)

The browser also stores a visitor id in `localStorage` and the chat transcript in memory, so the lead email includes context without any database.

---

## 1. Pick an email provider

### Option A — Zoho Mail SMTP (preferred — matches `zoho_mail_mcp.py`)

The Function sends mail through `smtp.zoho.in` on port 465 (implicit TLS) using
Cloudflare's TCP sockets API, so it uses the same mailbox and app password as
your local MCP server.

1. In Zoho Mail: **Settings → Security → App Passwords → Generate** (use this,
   not the normal account password).
2. Add these variables in Cloudflare Pages (Production + Preview):
   - `ZOHO_MAIL_EMAIL=contact@dhamotharan.in`
   - `ZOHO_MAIL_PASSWORD=<app-specific password>`
   - `ZOHO_SMTP_HOST=smtp.zoho.in`
   - `ZOHO_SMTP_PORT=465`
   - `ZOHO_SMTP_SECURITY=ssl`

If Zoho SMTP fails (for example a wrong app password), the Function
automatically falls back to Brevo/Resend when those keys are set, and the lead
is still stored in KV so nothing is lost.

### Option B — Brevo (HTTP fallback)

1. Create a free account at <https://www.brevo.com> (300 emails/day free).
2. Go to **Senders & IP → Senders → Add a sender** and verify `contact@dhamotharan.in`.
3. Go to **SMTP & API → API Keys → Generate a new API key**.
4. Add `BREVO_API_KEY` and `FROM_EMAIL=contact@dhamotharan.in` in Cloudflare (step 2).

### Option C — Resend

1. Create an account at <https://resend.com>.
2. Add and verify the `dhamotharan.in` domain (add the DNS records it gives you).
3. Create an API key.
4. Add `RESEND_API_KEY` and `FROM_EMAIL=Portfolio <notify@dhamotharan.in>` in Cloudflare.

---

## 2. Add the settings to Cloudflare Pages

Cloudflare Dashboard → **Workers & Pages** → your Pages project → **Settings**.

### 2a. Environment variables

Add these to **Production** (and **Preview** if you use preview deployments):

| Variable | Required | Example | Purpose |
| --- | --- | --- | --- |
| `ZOHO_MAIL_EMAIL` | preferred | `contact@dhamotharan.in` | Zoho mailbox used to send lead emails (same as `zoho_mail_mcp.py`). |
| `ZOHO_MAIL_PASSWORD` | preferred | `app-specific password` | Zoho **app-specific** password for SMTP. |
| `ZOHO_SMTP_HOST` | no | `smtp.zoho.in` | Zoho SMTP host. |
| `ZOHO_SMTP_PORT` | no | `465` | SMTP SSL port. |
| `ZOHO_SMTP_SECURITY` | no | `ssl` | Only `ssl` (port 465) is supported. |
| `BREVO_API_KEY` | fallback | `xkeysib-...` | Brevo API key, used only if Zoho SMTP fails. |
| `RESEND_API_KEY` | one of these | `re_...` | Resend API key |
| `FROM_EMAIL` | yes | `contact@dhamotharan.in` | Verified sender address |
| `FROM_NAME` | no | `Dhamotharan Portfolio` | Sender display name (Brevo) |
| `NOTIFY_EMAIL` | no | `contact@dhamotharan.in` | Where notifications are sent. Defaults to `contact@dhamotharan.in`. |
| `IGNORE_IPS` | no | `49.207.x.x,103.21.x.x` | Comma-separated IPs that never trigger visitor emails (use for your own home/office IP). |
| `WA_API_URL` | no | `https://wagate.opendrap.website/v1` | WaGate base URL (includes `/v1`). |
| `WA_API_TOKEN` | no | `wg_live_...` | WaGate API token. |
| `WA_DEVICE_ID` | no | `dev_14211` | WaGate device that sends the confirmation. |
| `TURNSTILE_SECRET_KEY` | yes (recommended) | `0x4AAAAAAA...` | Cloudflare Turnstile secret key. Without it, CAPTCHA checks are skipped. |

WhatsApp confirmations are optional: when all three `WA_*` variables are set, every contact form submission that includes a phone number also sends the `portfolio_contact_confirmation` template with `{ name }` to that visitor. Failures are logged and never block the email.

Delivery is resilient: a submission succeeds when **either** email or WhatsApp works. If email is not configured (or the provider fails) but the WhatsApp message goes out, the visitor still sees success, and the lead is stored in the `VISITORS` KV namespace as `lead-fallback:<timestamp>:<id>` (30-day TTL) so it is not lost. Add `BREVO_API_KEY` or `RESEND_API_KEY` to restore email lead delivery.

### 2b. KV namespace (recommended)

A KV namespace is what makes "unique visitor" detection reliable across requests and deployments. Without it, de-duplication only lasts inside one Worker instance (about an hour), so you may get occasional repeat emails.

1. **Workers & Pages → KV → Create a namespace** (e.g. `portfolio-visitors`).
2. Back in the Pages project → **Settings → Bindings → Add → KV namespace**:
   - Variable name: `VISITORS`
   - KV namespace: `portfolio-visitors`
3. Add the binding for **Production** and **Preview**.

> If you deploy with `wrangler pages deploy`, add this to `wrangler.toml` instead:
>
> ```toml
> name = "dhamotharan-portfolio"
> pages_build_output_dir = "."
> compatibility_date = "2026-01-01"
>
> [[kv_namespaces]]
> binding = "VISITORS"
> id = "<your-kv-namespace-id>"
> ```

### 2c. Turnstile CAPTCHA + rate limits (recommended)

Both lead endpoints (contact form and chat lead form) are protected by
[Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/), a free
CAPTCHA that usually verifies visitors without any puzzle.

1. In the Cloudflare dashboard open **Turnstile → Add widget**.
2. Add `dhamotharan.in` (and `localhost` if you want to test locally).
3. Copy the **Site Key** and paste it into `index.html`:

   ```js
   const TURNSTILE_SITE_KEY = '0x4AAAAAAA...';
   ```

4. Copy the **Secret Key** into the Pages project as `TURNSTILE_SECRET_KEY`
   (Production and Preview), and into `.dev.vars` for local development.

The frontend only loads the Turnstile script when a site key is set, so the
form still works (without CAPTCHA) in local setups that have no keys. The
server skips verification only when `TURNSTILE_SECRET_KEY` is missing — set
both keys together in production.

**Rate limits** (stored in the `VISITORS` KV namespace, per hashed IP):

| Window | Max submissions |
| --- | --- |
| 10 minutes | 5 |
| 1 hour | 12 |
| 24 hours | 30 |

A global ceiling of **100 submissions per hour** across all IPs also applies.
Blocked requests receive `429 Too Many Requests` with a `Retry-After` header,
and the form shows the returned message. Counters are approximate because KV
is eventually consistent; Turnstile remains the primary spam defence.

---

## 3. Deploy

Commit and push — Cloudflare Pages rebuilds automatically:

```bash
git add functions index.html NOTIFICATIONS-SETUP.md .dev.vars.example
git commit -m "Add visitor notifications and chat lead capture"
git push origin main
```

No build command is needed; `index.html` stays the static output.

---

## 4. Test it

1. Open `https://dhamotharan.in/` in a private window with a different network (mobile data works well) — you should get one "New unique visitor" email.
2. Reload: no second email (same IP, inside the 90-day window).
3. Open the chat, ask two questions, fill the lead form → "New chat lead" email.
4. Submit the contact form → "New enquiry" email, plus a WhatsApp confirmation on the number you entered (if the `WA_*` variables are set).

### Stop your own visits from notifying you

- Add your IP to `IGNORE_IPS` (comma-separated), **or**
- Visit `https://dhamotharan.in/?notrack=1` once in that browser — it saves an opt-out in `localStorage`.

Clearing site data or using a private window will re-enable tracking.

### Local development

```bash
npm install -g wrangler
cp .dev.vars.example .dev.vars   # then fill in your keys
wrangler pages dev . --kv VISITORS --port 8788
```

Then open <http://localhost:8788>.

`wrangler pages dev` reads `.dev.vars` automatically. `.dev.vars` is git-ignored — never commit it.

---

## How "unique visitor by IP" works

1. The browser calls `/api/track` once per session.
2. Cloudflare supplies the client IP in `CF-Connecting-IP` (the browser cannot spoof it).
3. The function hashes the IP with SHA-256 and looks up `visit:<hash>` in the `VISITORS` KV namespace.
4. If the key is new: send the email, then store the key with a 90-day TTL.
5. If the key exists: do nothing (return `{ ok: true, unique: false }`).

The email contains the full IP, city/region/country, ISP/ASN, page, referrer, device, screen, language and visitor id. Nothing is shown publicly on the site.

### Privacy note

You are collecting IP addresses for security/analytics. Consider adding a short line to the site (or a privacy page) such as:

> This site records visits (IP address and basic device information) and stores contact details you submit, solely to respond to enquiries.

The KV store only keeps a **hash** of the IP, not the raw address; the raw IP appears only in the notification email.

---

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| Contact form shows "Could not send right now" | No email provider configured, or the API key/sender is invalid. Check the Pages Functions logs. |
| No visitor email, but leads work | `VISITORS` KV binding missing (tracking still works, just de-dupes in memory), or the page was opened from `file://` where `/api/*` does not exist. |
| Repeated visitor emails | KV binding missing, or the visitor is behind a changing IP (mobile networks commonly rotate IPs). |
| `503 email_not_configured` | Add `BREVO_API_KEY` or `RESEND_API_KEY` and redeploy. If WhatsApp is configured, the form still works via the fallback. |
| `502 delivery_failed` | Provider rejected the send — usually an unverified sender/domain. Check the function logs. |
| `429 rate_limited` | Hit the per-IP or global lead limit (5 / 10 min, 12 / hour, 30 / day, or 100 / hour globally). |
| `captcha_required` / `captcha_failed` | The Turnstile widget was not completed, expired, or the secret key is wrong. Check `TURNSTILE_SITE_KEY` in `index.html` matches `TURNSTILE_SECRET_KEY` in Pages. |
