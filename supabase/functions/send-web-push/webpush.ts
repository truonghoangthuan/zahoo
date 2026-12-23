const textEncoder = new TextEncoder();

const AES128GCM_RECORD_SIZE = 4096;
const P256_UNCOMPRESSED_LEN = 65;
const AUTH_SECRET_LEN = 16;
const SALT_LEN = 16;
const VAPID_TTL_SECONDS = 12 * 60 * 60;

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(input: string): Uint8Array {
  if (!input || /[^A-Za-z0-9\-_=]/.test(input)) {
    throw new Error("Invalid base64url input");
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    salt,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, ikm));
}

async function hkdfExpand(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  if (length > 32) {
    throw new Error("HKDF output length exceeds single SHA-256 block");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    prk,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const t1 = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, concatBytes(info, new Uint8Array([1]))),
  );
  return t1.slice(0, length);
}

/**
 * Encrypts a Web Push payload per RFC 8291 (`aes128gcm` content coding) using Web Crypto only.
 */
export async function encryptWebPushAes128Gcm(
  plaintext: Uint8Array,
  p256dhB64Url: string,
  authSecretB64Url: string,
): Promise<Uint8Array> {
  const uaPublicRaw = base64UrlDecode(p256dhB64Url);
  if (uaPublicRaw.length !== P256_UNCOMPRESSED_LEN || uaPublicRaw[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh public key");
  }
  const authSecret = base64UrlDecode(authSecretB64Url);
  if (authSecret.length !== AUTH_SECRET_LEN) {
    throw new Error("Invalid subscriber auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const serverKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublicRaw = new Uint8Array(
    await crypto.subtle.exportKey("raw", serverKeys.publicKey),
  );

  const ecdhShared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      serverKeys.privateKey,
      256,
    ),
  );

  // RFC 8291 Section 3.4 key schedule
  const prkKey = await hkdfExtract(authSecret, ecdhShared);
  const keyInfo = concatBytes(
    textEncoder.encode("WebPush: info\0"),
    uaPublicRaw,
    asPublicRaw,
  );
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
  const prk = await hkdfExtract(salt, ikm);
  const cek = await hkdfExpand(prk, textEncoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpand(prk, textEncoder.encode("Content-Encoding: nonce\0"), 12);

  // RFC 8188 single final record delimiter (0x02)
  const padded = concatBytes(plaintext, new Uint8Array([0x02]));
  if (padded.length + 16 > AES128GCM_RECORD_SIZE) {
    throw new Error("Web Push payload exceeds single aes128gcm record size");
  }

  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      aesKey,
      padded,
    ),
  );

  const header = new Uint8Array(SALT_LEN + 4 + 1 + P256_UNCOMPRESSED_LEN);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(SALT_LEN, AES128GCM_RECORD_SIZE, false);
  header[SALT_LEN + 4] = P256_UNCOMPRESSED_LEN;
  header.set(asPublicRaw, SALT_LEN + 5);

  return concatBytes(header, ciphertext);
}

/**
 * Builds an RFC 8292 VAPID Authorization header (`vapid t=<es256-jwt>, k=<pub>`).
 */
export async function buildVapidAuthHeader(
  endpoint: string,
  subject: string,
  publicKeyB64Url: string,
  privateKey: CryptoKey,
  nowSec?: number,
): Promise<string> {
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "https:") {
    throw new Error("Push endpoint must use https");
  }
  const aud = parsed.origin;
  const currentSec = nowSec ?? Math.floor(Date.now() / 1000);
  const exp = currentSec + VAPID_TTL_SECONDS;

  const jwtHeader = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const jwtPayload = base64UrlEncode(
    textEncoder.encode(JSON.stringify({ aud, exp, sub: subject })),
  );
  const signingInput = `${jwtHeader}.${jwtPayload}`;

  // Web Crypto ECDSA P-256 outputs raw 64-byte IEEE P1363 (r || s), matching RFC 7515 ES256.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      textEncoder.encode(signingInput),
    ),
  );

  const jwt = `${signingInput}.${base64UrlEncode(signature)}`;
  return `vapid t=${jwt}, k=${publicKeyB64Url}`;
}

/**
 * Imports a VAPID P-256 private key from JSON JWK string or base64url PKCS#8 bytes.
 */
export async function importVapidPrivateKey(raw: string): Promise<CryptoKey> {
  const trimmed = raw.trim();
  try {
    if (trimmed.startsWith("{")) {
      const jwk = JSON.parse(trimmed) as JsonWebKey;
      return await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
    }
    const pkcs8 = base64UrlDecode(trimmed);
    return await crypto.subtle.importKey(
      "pkcs8",
      pkcs8,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error("Invalid VAPID private key");
  }
}
