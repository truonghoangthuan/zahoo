# Zahoo Mobile PWA Production Deploy Runbook

Step-by-step guide to deploy and verify the Zahoo Mobile PWA (`dist-pwa/`) on Cloudflare Pages with Supabase Edge Functions.

## 1. Cloudflare Pages Project Setup

1. Sign in to the Cloudflare Dashboard and open **Workers & Pages** -> **Create** -> **Pages**.
2. Choose **Direct Upload** (deployed via Wrangler CI, not Git auto-build).
3. Create the project (for example, `zahoo-pwa`) and note the assigned production URL:
   - Default: `https://<project>.pages.dev`
   - Optional: attach a custom domain under **Custom domains** and wait for TLS provisioning.

## 2. GitHub Repository Variables & Secrets

Configure these under **GitHub Repository** -> **Settings** -> **Secrets and variables** -> **Actions**.

### Repository Variables (`vars.*`)

| Variable | Description |
| --- | --- |
| `VITE_SUPABASE_URL` | Hosted Supabase project URL (`https://<project-ref>.supabase.co`). Must use `https://`. |
| `VITE_SUPABASE_ANON_KEY` | Public Supabase `anon` key for client API requests. |
| `VITE_VAPID_PUBLIC_KEY` | Uncompressed P-256 VAPID public key (65 bytes, base64url) matching the `send-web-push` Edge Function. |
| `CLOUDFLARE_PAGES_PROJECT` | Exact Cloudflare Pages project name created in Step 1. |

### Repository Secrets (`secrets.*`)

| Secret | Description |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with **Account -> Cloudflare Pages -> Edit** permission. |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID (visible on the Workers & Pages overview sidebar). |

## 3. Supabase Edge Function Origin Lock (`PWA_ALLOWED_ORIGIN`)

Lock `fetch-link-preview` CORS to your exact production PWA origin:

```powershell
npx supabase secrets set PWA_ALLOWED_ORIGIN=https://<your-pwa-domain>
```

Deploy or verify both Edge Functions:

```powershell
npx supabase functions deploy send-web-push --no-verify-jwt
npx supabase functions deploy fetch-link-preview
```

Verify `send-web-push` configuration:

- Confirm secrets are set: `npx supabase secrets list`
  - Required: `PUSH_WEBHOOK_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are auto-provided).
- Confirm Database Webhook in Supabase Dashboard (**Database -> Webhooks**) fires on `public.messages` `INSERT` only, `POST` to `https://<project-ref>.supabase.co/functions/v1/send-web-push`, with header `x-webhook-secret` matching `PUSH_WEBHOOK_SECRET`.

Verify `fetch-link-preview` CORS preflight accepts only your PWA origin:

```powershell
# Allowed origin -> returns Access-Control-Allow-Origin: https://<your-pwa-domain>
curl -i -X OPTIONS "https://<project-ref>.supabase.co/functions/v1/fetch-link-preview" `
  -H "Origin: https://<your-pwa-domain>" `
  -H "Access-Control-Request-Method: POST" `
  -H "Access-Control-Request-Headers: Authorization, Content-Type"

# Unauthorized origin -> must NOT echo https://evil.example in Access-Control-Allow-Origin
curl -i -X OPTIONS "https://<project-ref>.supabase.co/functions/v1/fetch-link-preview" `
  -H "Origin: https://evil.example" `
  -H "Access-Control-Request-Method: POST" `
  -H "Access-Control-Request-Headers: Authorization, Content-Type"
```

## 4. Trigger & Smoke-Test Deploy

### Trigger Deployment

Push to `master` or trigger **Actions -> Deploy Zahoo PWA -> Run workflow** (`workflow_dispatch`).

The workflow fails closed before uploading if:
- any required repository variable is empty,
- `dist-pwa/_headers` or `dist-pwa/sw.js` is missing,
- `dist-pwa/_headers` still contains `__SUPABASE_HTTP_ORIGIN__` or `__SUPABASE_WS_ORIGIN__`, or
- `dist-pwa/_headers` lacks `Content-Security-Policy:` or `X-Frame-Options: DENY`.

### Verify Production HTTP Headers

```powershell
curl -sI "https://<your-pwa-domain>/"
```

Confirm the response includes:
- `Content-Security-Policy` with `connect-src 'self' https://<project-ref>.supabase.co wss://<project-ref>.supabase.co;` (no `__SUPABASE_*__` placeholders),
- `X-Frame-Options: DENY`,
- `X-Content-Type-Options: nosniff`,
- `Referrer-Policy: no-referrer`,
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`.

Verify Service Worker caching:

```powershell
curl -sI "https://<your-pwa-domain>/sw.js"
```

Confirm the response includes `Cache-Control: no-cache`.

### Manual Device Verification Checklist

- [ ] **iOS Safari:** Open PWA URL -> Share -> Add to Home Screen -> launch standalone -> enable Web Push -> send/receive notification -> play `.mov` video attachment inline.
- [ ] **Android Chrome:** Open PWA URL -> Install app -> enable Web Push -> verify hardware back button navigates within the app cleanly (thread -> list -> exit).
- [ ] **Desktop <-> Mobile E2EE Sync:** Exchange encrypted text and media messages both ways; verify bookmarks and conversation mute state stay in sync.
- [ ] **Privacy Shield & Locking:** Switch away/background app to confirm blur shield activates immediately; verify idle lock clears unlocked session state and requires re-unlock.
