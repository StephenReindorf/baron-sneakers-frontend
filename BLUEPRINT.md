# WhatsApp-Commerce Store — Build Blueprint

Reference architecture from Baron Sneakers (`baronsneakers.onrender.com`). Reusable for a similar store (e.g. China imports).

## Stack

- **Backend**: Node.js + Express (CommonJS), single `server.js` (~900 lines)
- **Database**: PostgreSQL via `pg` Pool — Neon free tier in production; in-memory mode for tests (`DEV_MEMORY_DB=true`)
- **Frontend**: static HTML/CSS/vanilla JS, no build step. Shared helpers in `assets/api.js`
- **Hosting**: Render free web service (`render.yaml` blueprint), `node server.js`
- **Bot protection**: Cloudflare Turnstile (free)
- **Sessions**: `express-session` + `connect-pg-simple` (Postgres-backed, survives restarts)
- **Image pipeline**: multer (disk, 5MB, signature-checked) → sharp → WebP → stored as BYTEA in Postgres (ephemeral host FS safe)
- **Automation**: n8n → `POST /api/admin/import` with `x-admin-key` header

## Core flows

### Retail order
1. Customer builds bag on `index.html` → `POST /api/orders` (Turnstile + honeypot + CSRF + rate limit)
2. Server validates items, checks stock, **atomically decrements stock in a DB transaction**, computes prices server-side (never trust client)
3. Order gets reference `BRN-XXXXXX`, 30-min stock hold, max 2 open unpaid orders per phone/IP
4. Response returns `wa_url` → browser redirects to `wa.me/<number>?text=<order summary>` — WhatsApp is the checkout channel
5. Admin marks paid (unique transaction ID required) → status machine: `awaiting_payment → paid → sent_to_warehouse → arrived_at_tudu → delivered` (+ `cancelled`/`expired` which restock)

### Wholesale
- `wholesale.html` gated by phone + shared access code → session flag → wholesale prices (lower add-on, 10-pair minimum)

### Product requests
- `POST /api/requests` — customer asks for an item (name, brand, size, photo upload or picture URL) → stored in `product_requests` table → WhatsApp link returned → admin sees all requests in admin "Requests" tab with photo thumbnails

### Admin
- `admin.html` — email + password + **TOTP ( authenticator app)** + Turnstile + **IP allowlist**
- Product CRUD (name, brand, colourway, colours, CFA cost, sizes/stock, fit note, size shift, on-request, exclusive), exchange-rate settings, holidays, orders, audit log, requests
- `POST /api/admin/import` — API-key endpoint (`x-admin-key` header, timing-safe compare) for n8n automation; accepts image URLs and fetches/stores them server-side

## Pricing model (server-authoritative)

```
cost_ghs = cost_cfa / 1000 * rate        (rate in settings table, default 21.5)
retail    = ceil((cost_ghs + RETAIL_ADD) / 10) * 10     (RETAIL_ADD=100)
wholesale = round((cost_ghs + WHOLESALE_ADD) * 100) / 100 (WHOLESALE_ADD=40)
```

## Security layers

| Layer | Implementation |
|---|---|
| Transport | HTTPS (Render/Cloudflare), HSTS via Helmet |
| Headers | Helmet CSP (self + challenges.cloudflare.com only), no iframes |
| Sessions | httpOnly, Secure, SameSite=Strict cookies; Postgres store; regenerate on login |
| CSRF | per-session token in `baron.csrf` cookie, required on all mutations |
| Origin check | `ALLOWED_ORIGIN` enforced on non-GET |
| Admin auth | email + password (timing-safe compare) + TOTP (±1 window) + Turnstile + IP allowlist + rate limit (5 fails → 15 min lock) |
| Bot protection | Turnstile on checkout, tracking, both logins, product requests |
| Input | `clean()` strips control chars; all SQL parameterized; sizes whitelisted EU 30–55; phone format validated |
| Uploads | mimetype + magic-byte signature check → sharp re-encode (kills polyglots) → size/pixel limits |
| Rate limits | express-rate-limit on orders, logins, tracking, requests, import |
| Secrets | env vars only; `.env` gitignored; `ADMIN_API_KEY` timing-safe compare |
| Audit | every admin action logged to `audit_logs` table |

### Hard-won lessons

- **Client IP behind proxies**: `trust proxy` hop-counting failed through Cloudflare→Render. Fix: read `cf-connecting-ip` header for the admin IP allowlist (unspoofable since Cloudflare sets it).
- **Express 4 async crashes**: unhandled rejections in async routes kill the process. Fix: `express-async-errors` + error middleware → 500 JSON instead of crash.
- **Stock write races**: DELETE+INSERT per size raced under concurrent edits → PK violation crash. Fix: wrap in transaction + `ON CONFLICT DO UPDATE`.
- **TOTP secrets must be base32** (A–Z, 2–7) — base64url chars silently break verification.
- **Double-submit**: disable submit buttons during save; add fetch timeouts so hung requests (e.g. during deploys) can't lock the UI.
- **DB persistence**: never trust host filesystem — images as BYTEA, sessions in Postgres.

## Database tables

`products`, `product_stock` (PK product_id+size), `orders`, `order_items`, `payments` (unique transaction_id), `product_requests`, `wholesale_accounts`, `settings` (rate), `holidays`, `session`, `audit_logs`

## Deployment checklist

1. Postgres (Neon) → `DATABASE_URL`
2. Secrets: `SESSION_SECRET`, `ADMIN_TOTP_SECRET` (base32), `DEV_ADMIN_EMAIL/PASSWORD`, `WHOLESALE_ACCESS_CODE`, `WHATSAPP_NUMBER` (intl format, no +), `ALLOWED_ORIGIN`, `ADMIN_IP_ALLOWLIST` (comma-sep), `TURNSTILE_SITE_KEY/SECRET`, `ADMIN_API_KEY`, `TRUST_PROXY=true`
3. `render.yaml` blueprint → deploy → verify `/api/products`, order flow, admin login
4. Turnstile widget hostnames must include the production domain
5. Keep-alive cron (cron-job.org) pings `/api/arrival` every 10 min to avoid free-tier sleep

## n8n automation contract

`POST /api/admin/import` + `x-admin-key` header. JSON body: `name, brand, colorway, costCfa, sizes ({"42":3} | [{size,stock}] | "41:2,42:3"), imageUrls[], primaryColor, accentColor, fit/description, shift, exclusive, onRequest`. Server fetches first valid image URL → WebP → Postgres. Prices computed server-side from CFA cost.
