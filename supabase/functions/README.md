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
