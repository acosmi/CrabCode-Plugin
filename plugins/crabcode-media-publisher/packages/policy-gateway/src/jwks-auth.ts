import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";

export interface AuthenticatedPrincipal {
  userId: string;
  tenantId: string;
  email: string;
  role: string;
  clientId: string;
  scopes: ReadonlySet<string>;
  jti: string;
  authType: string;
  audience: string;
}

export interface JwksVerifierConfig {
  issuer: string;
  expectedAudience: string;
  jwksUri: string;
  cacheTtlMs?: number;
  clockSkewSeconds?: number;
  fetchFn?: typeof fetch;
  staticJwks?: { keys: Array<JwkEntry> };
}

export class TokenVerificationError extends Error {
  readonly code: "invalid_token" | "insufficient_scope";
  readonly httpStatus: 401 | 403;

  constructor(code: "invalid_token" | "insufficient_scope", message: string) {
    super(message);
    this.name = "TokenVerificationError";
    this.code = code;
    this.httpStatus = code === "insufficient_scope" ? 403 : 401;
  }
}

export interface JwkEntry {
  kid?: string;
  alg?: string;
  use?: string;
  kty?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const normalized = segment.replace(/-/gu, "+").replace(/_/gu, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const raw = Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8");
  return JSON.parse(raw) as T;
}

function decodeBase64UrlBytes(segment: string): Buffer {
  const normalized = segment.replace(/-/gu, "+").replace(/_/gu, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

function audienceMatches(audClaim: unknown, expected: string): boolean {
  const want = normalizeUrl(expected);
  if (typeof audClaim === "string") {
    return normalizeUrl(audClaim) === want;
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some((item) => typeof item === "string" && normalizeUrl(item) === want);
  }
  return false;
}

/**
 * Local RS256 JWKS verifier using Node 22 / Bun native `node:crypto`.
 *
 * Per DECISION 3:
 * - Never calls Acosmi `/oauth/introspect` (which hard-checks `aud == /api/v4`).
 * - Strictly rejects HS256 / none / unsigned tokens.
 * - Strictly validates `kid`, `iss`, exact `aud == expectedAudience`, `exp`/`nbf`,
 *   non-empty `jti`, `user_id`/`tenant_id`, and `scope`.
 */
export class LocalJwksVerifier {
  readonly #issuer: string;
  readonly #expectedAudience: string;
  readonly #jwksUri: string;
  readonly #cacheTtlMs: number;
  readonly #clockSkewSeconds: number;
  readonly #fetchFn: typeof fetch;
  readonly #staticJwks: { keys: JwkEntry[] } | undefined;

  #keyCache = new Map<string, KeyObject>();
  #cacheExpiresAt = 0;

  constructor(config: JwksVerifierConfig) {
    this.#issuer = normalizeUrl(config.issuer);
    this.#expectedAudience = normalizeUrl(config.expectedAudience);
    this.#jwksUri = config.jwksUri;
    this.#cacheTtlMs = config.cacheTtlMs ?? 5 * 60 * 1000;
    this.#clockSkewSeconds = config.clockSkewSeconds ?? 30;
    this.#fetchFn = config.fetchFn ?? fetch;
    this.#staticJwks = config.staticJwks;
  }

  get expectedAudience(): string {
    return this.#expectedAudience;
  }

  async #loadKeys(forceRefresh = false): Promise<Map<string, KeyObject>> {
    const now = Date.now();
    if (!forceRefresh && this.#keyCache.size > 0 && now < this.#cacheExpiresAt) {
      return this.#keyCache;
    }
    let payload: { keys?: JwkEntry[] };
    if (this.#staticJwks) {
      payload = this.#staticJwks;
    } else {
      const response = await this.#fetchFn(this.#jwksUri, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        throw new TokenVerificationError("invalid_token", `JWKS fetch failed (${response.status})`);
      }
      payload = (await response.json()) as { keys?: JwkEntry[] };
    }

    const next = new Map<string, KeyObject>();
    for (const jwk of payload.keys ?? []) {
      if (!jwk.kid || jwk.kty !== "RSA") continue;
      if (jwk.use && jwk.use !== "sig") continue;
      if (jwk.alg && jwk.alg !== "RS256") continue;
      next.set(jwk.kid, createPublicKey({ key: jwk as unknown as Record<string, unknown>, format: "jwk" }));
    }
    this.#keyCache = next;
    this.#cacheExpiresAt = now + this.#cacheTtlMs;
    return next;
  }

  async verifyBearerToken(token: string): Promise<AuthenticatedPrincipal> {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new TokenVerificationError("invalid_token", "malformed JWT");
    }

    let header: { alg?: unknown; kid?: unknown };
    let claims: Record<string, unknown>;
    try {
      header = decodeBase64UrlJson<{ alg?: unknown; kid?: unknown }>(parts[0]);
      claims = decodeBase64UrlJson<Record<string, unknown>>(parts[1]);
    } catch {
      throw new TokenVerificationError("invalid_token", "invalid JWT encoding");
    }

    if (header.alg !== "RS256") {
      throw new TokenVerificationError("invalid_token", `unsupported JWT alg: ${String(header.alg)}`);
    }
    if (typeof header.kid !== "string" || header.kid.trim() === "") {
      throw new TokenVerificationError("invalid_token", "missing JWT kid header");
    }

    let keys = await this.#loadKeys(false);
    let pubKey = keys.get(header.kid);
    if (!pubKey) {
      keys = await this.#loadKeys(true);
      pubKey = keys.get(header.kid);
    }
    if (!pubKey) {
      throw new TokenVerificationError("invalid_token", `unknown JWKS kid: ${header.kid}`);
    }

    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    const signature = decodeBase64UrlBytes(parts[2]);
    const validSig = cryptoVerify("RSA-SHA256", signingInput, pubKey, signature);
    if (!validSig) {
      throw new TokenVerificationError("invalid_token", "JWT signature verification failed");
    }

    const iss = typeof claims["iss"] === "string" ? normalizeUrl(claims["iss"]) : "";
    if (iss !== this.#issuer) {
      throw new TokenVerificationError("invalid_token", "JWT issuer mismatch");
    }
    if (!audienceMatches(claims["aud"], this.#expectedAudience)) {
      throw new TokenVerificationError("invalid_token", "JWT audience mismatch");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const exp = typeof claims["exp"] === "number" ? claims["exp"] : 0;
    if (!exp || nowSec > exp + this.#clockSkewSeconds) {
      throw new TokenVerificationError("invalid_token", "JWT expired");
    }
    if (typeof claims["nbf"] === "number" && nowSec + this.#clockSkewSeconds < claims["nbf"]) {
      throw new TokenVerificationError("invalid_token", "JWT not yet valid");
    }

    const jti = typeof claims["jti"] === "string" ? claims["jti"].trim() : "";
    const userId =
      (typeof claims["user_id"] === "string" ? claims["user_id"].trim() : "") ||
      (typeof claims["userId"] === "string" ? claims["userId"].trim() : "");
    const tenantId =
      (typeof claims["tenant_id"] === "string" ? claims["tenant_id"].trim() : "") ||
      (typeof claims["tenantId"] === "string" ? claims["tenantId"].trim() : "");
    const scopeStr = typeof claims["scope"] === "string" ? claims["scope"].trim() : "";

    if (!jti || !userId || !tenantId || !scopeStr) {
      throw new TokenVerificationError(
        "invalid_token",
        "JWT missing required identity claims (jti/user_id/tenant_id/scope)",
      );
    }

    return {
      userId,
      tenantId,
      email: typeof claims["email"] === "string" ? claims["email"] : "",
      role: typeof claims["role"] === "string" ? claims["role"] : "member",
      clientId: typeof claims["sub"] === "string" ? claims["sub"] : "",
      scopes: new Set(scopeStr.split(/\s+/u).filter(Boolean)),
      jti,
      authType: typeof claims["auth_type"] === "string" ? claims["auth_type"] : "",
      audience: this.#expectedAudience,
    };
  }
}

export function assertHasScope(principal: AuthenticatedPrincipal, required: string): void {
  if (!principal.scopes.has(required)) {
    throw new TokenVerificationError("insufficient_scope", `required scope: ${required}`);
  }
}
