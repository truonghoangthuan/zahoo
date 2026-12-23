# Supabase Edge Functions

## `send-web-push`

Zero-plaintext Web Push fan-out using pure Web Crypto (`RFC 8291` `aes128gcm` + `RFC 8292` VAPID `ES256`).
Triggered by a Supabase Database Webhook on `public.messages` `INSERT`.

### Security Guarantees

- Sends only `{ "type": "new_message", "conversation_id": "<uuid>" }`.
- Never includes sender names, message bodies, or ciphertext in push payloads.
- Fails closed (`401`) if `PUSH_WEBHOOK_SECRET` is unset, missing, or mismatched.
- Never logs endpoints, tokens, secrets, or private keys.
- Prunes stale subscriptions returning `404` or `410`.

### Required Secrets

Configure via `supabase secrets set`:

| Secret | Description |
| --- | --- |
| `SUPABASE_URL` | Project API URL (auto-provided in Supabase hosted runtime). |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key for querying push metadata (auto-provided in hosted runtime). |
| `PUSH_WEBHOOK_SECRET` | Random shared secret matched against `x-webhook-secret`. |
| `VAPID_PUBLIC_KEY` | Uncompressed P-256 public key (65 bytes, base64url). |
| `VAPID_PRIVATE_KEY` | P-256 private key as JSON JWK or base64url PKCS#8. |
| `VAPID_SUBJECT` | Contact URI (`mailto:admin@example.com` or `https://...`). |

### Deploy

```powershell
supabase functions deploy send-web-push --no-verify-jwt
```

`--no-verify-jwt` is required because authentication uses `x-webhook-secret` (constant-time verified inside the handler).

### Database Webhook Configuration

Create a Database Webhook in the Supabase Dashboard (Database -> Webhooks):

- **Table:** `public.messages`
- **Events:** `INSERT` only
- **Type:** HTTP Request
- **Method:** `POST`
- **URL:** `https://<project-ref>.supabase.co/functions/v1/send-web-push`
- **HTTP Headers:**
  - `Content-Type`: `application/json`
  - `x-webhook-secret`: `<exact value of PUSH_WEBHOOK_SECRET>`

## `fetch-link-preview`

Authenticated Open Graph / HTML metadata fetcher for the Mobile PWA (`POST` JSON `{ "url": "https://..." }`).

### Security Guarantees

- Requires a valid Supabase user JWT (`Authorization: Bearer <token>`), verified against `/auth/v1/user`.
- Locks CORS via `PWA_ALLOWED_ORIGIN` (emits `Access-Control-Allow-Origin` for that exact origin plus `Vary: Origin`).
- Enforces strict SSRF protection (`ssrf.ts`):
  - Allows only `http:` and `https:` URLs without userinfo, whitespace, or control characters (max 2048 chars).
  - Rejects `localhost`, `*.localhost`, `*.local`, and `*.internal`.
  - Resolves DNS (`A` and `AAAA`) before every request and blocks private, loopback, link-local, unspecified, multicast, CGNAT, documentation, benchmarking, reserved/broadcast IPv4 and loopback, unspecified, ULA, link-local, NAT64, 6to4, Teredo, site-local, and IPv4-mapped forbidden IPv6 addresses.
  - Handles redirects manually (max 3 hops) and re-validates every hop and its resolved IPs.
- Enforces a 3-second total timeout, `text/html` / `application/xhtml+xml` content types, and capped body reads (`MAX_PREVIEW_BYTES`).
- Returns generic `internal_error` on failure and never logs requested URLs or JWTs.

### Required Secrets

| Secret | Description |
| --- | --- |
| `SUPABASE_URL` | Project API URL (auto-provided in hosted runtime). |
| `SUPABASE_ANON_KEY` | Public anon key used with the caller's Bearer JWT to verify the session. |
| `PWA_ALLOWED_ORIGIN` | Exact production PWA origin (for example, `https://<your-pwa-domain>`). |

### Deploy

```powershell
npx supabase secrets set PWA_ALLOWED_ORIGIN=https://<your-pwa-domain>
npx supabase functions deploy fetch-link-preview
```
