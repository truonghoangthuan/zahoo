import {
  normalizeSupabaseConfig,
  SupabaseError,
  type AuthSessionTokens,
  type SupabaseConfig,
} from "./types";

interface AuthResponseBody {
  access_token?: string | null;
  refresh_token?: string | null;
  user?: { id?: string } | null;
}

function syntheticEmail(username: string): string {
  return `${username.trim().toLowerCase()}@privatetalk.internal`;
}

function decodeBase64Url(input: string): string {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return atob(normalized + pad);
}

/**
 * Returns true if `token` is a JWT whose `exp` claim is within `leewaySecs` of now (or past).
 * Non-JWT tokens (e.g. local loopback tokens) return false.
 */
export function jwtIsExpiring(token: string, leewaySecs: number): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(decodeBase64Url(parts[1])) as { exp?: unknown };
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return false;
    }
    return payload.exp <= Math.floor(Date.now() / 1000) + leewaySecs;
  } catch {
    return false;
  }
}

export class SupabaseAuthClient {
  private readonly cfg: SupabaseConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SupabaseConfig, fetchImpl: typeof fetch = globalThis.fetch) {
    this.cfg = normalizeSupabaseConfig(config);
    this.fetchImpl = fetchImpl;
  }

  private async postAuth(
    path: string,
    body: Record<string, string>
  ): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.cfg.url}${path}`, {
        method: "POST",
        headers: {
          apikey: this.cfg.anonKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new SupabaseError("NETWORK_ERROR");
    }
  }

  private async parseTokens(
    resp: Response,
    fallbackRefreshToken?: string
  ): Promise<AuthSessionTokens> {
    let body: AuthResponseBody;
    try {
      body = (await resp.json()) as AuthResponseBody;
    } catch {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    const userId = body.user?.id;
    if (!userId || typeof userId !== "string") {
      throw new SupabaseError("INVALID_RESPONSE");
    }
    const accessToken = body.access_token;
    if (!accessToken || typeof accessToken !== "string") {
      throw new SupabaseError("AUTH_REJECTED", "missing access token");
    }
    const refreshToken =
      typeof body.refresh_token === "string" && body.refresh_token.trim().length > 0
        ? body.refresh_token
        : (fallbackRefreshToken ?? "");
    return {
      user_id: userId,
      access_token: accessToken,
      refresh_token: refreshToken,
    };
  }

  async authSignup(
    username: string,
    derivedAuthPassword: string
  ): Promise<AuthSessionTokens> {
    const resp = await this.postAuth("/auth/v1/signup", {
      email: syntheticEmail(username),
      password: derivedAuthPassword,
    });
    if (resp.status === 400 || resp.status === 422) {
      throw new SupabaseError("CONFLICT", "username already exists");
    }
    if (!resp.ok) {
      throw new SupabaseError("AUTH_REJECTED", "signup failed");
    }
    return this.parseTokens(resp);
  }

  async authSignin(
    username: string,
    derivedAuthPassword: string
  ): Promise<AuthSessionTokens> {
    const resp = await this.postAuth("/auth/v1/token?grant_type=password", {
      email: syntheticEmail(username),
      password: derivedAuthPassword,
    });
    if (!resp.ok) {
      throw new SupabaseError("AUTH_REJECTED", "invalid username or password");
    }
    return this.parseTokens(resp);
  }

  async authRefresh(refreshToken: string): Promise<AuthSessionTokens> {
    if (!refreshToken.trim()) {
      throw new SupabaseError("AUTH_REJECTED", "missing refresh token");
    }
    const resp = await this.postAuth("/auth/v1/token?grant_type=refresh_token", {
      refresh_token: refreshToken,
    });
    if (!resp.ok) {
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        throw new SupabaseError("AUTH_REJECTED", "session expired");
      }
      throw new SupabaseError("NETWORK_ERROR");
    }
    return this.parseTokens(resp, refreshToken);
  }
}
