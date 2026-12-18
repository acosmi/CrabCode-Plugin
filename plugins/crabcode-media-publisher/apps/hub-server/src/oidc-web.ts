import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sha256Hex } from "../../../packages/policy-gateway/src/jcs.ts";
import type { AuthenticatedPrincipal, LocalJwksVerifier } from "../../../packages/policy-gateway/src/jwks-auth.ts";
import type { SecretsVault } from "../../../packages/policy-gateway/src/vault.ts";
import type { HubStore } from "../../../packages/hub-core/src/store.ts";
import type { HubServerConfig } from "./config.ts";
import { SCOPE_APPROVE, SCOPE_READ, SCOPE_WRITE } from "../../../packages/mcp-server/src/handler.ts";

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        // P1-1 fix: malformed percent-encoding in sibling same-domain cookies must never DoS the Hub.
        out[key] = val;
      }
    }
  }
  return out;
}

export class WebOidcSessionManager {
  readonly #config: HubServerConfig;
  readonly #store: HubStore;
  readonly #vault: SecretsVault;
  readonly #verifier: LocalJwksVerifier;
  readonly #fetchFn: typeof fetch;
  #registeredClientId: string;
  #registerPromise: Promise<string> | null = null;

  constructor(opts: {
    config: HubServerConfig;
    store: HubStore;
    vault: SecretsVault;
    verifier: LocalJwksVerifier;
    fetchFn?: typeof fetch;
  }) {
    this.#config = opts.config;
    this.#store = opts.store;
    this.#vault = opts.vault;
    this.#verifier = opts.verifier;
    this.#fetchFn = opts.fetchFn ?? fetch;
    this.#registeredClientId = opts.config.oidcClientId;
  }

  /**
   * P0-2 fix: when no pre-registered client_id is configured, dynamically register
   * this Hub web workbench with Acosmi via RFC 7591 POST /oauth/register and cache
   * the returned client_id (idempotent across concurrent logins).
   */
  async ensureClientId(): Promise<string> {
    if (this.#registeredClientId) return this.#registeredClientId;
    if (!this.#registerPromise) {
      this.#registerPromise = (async () => {
        const redirectUri = `${this.#config.publicBaseUrl}/auth/callback`;
        const res = await this.#fetchFn(this.#config.acosmiRegisterUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_name: "CrabPublish Hub Web Workbench",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            scope: `${SCOPE_READ} ${SCOPE_WRITE} ${SCOPE_APPROVE}`,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const cid = typeof body["client_id"] === "string" ? body["client_id"].trim() : "";
        if (!res.ok || !cid) {
          throw new Error(
            `Hub Web OIDC dynamic registration failed (${res.status}): ${String(body["error_description"] ?? body["error"] ?? "missing client_id")}`,
          );
        }
        this.#registeredClientId = cid;
        return cid;
      })().finally(() => {
        this.#registerPromise = null;
      });
    }
    return await this.#registerPromise;
  }

  get cookieName(): string {
    return this.#config.secureCookies ? "__Host-crabpublish_sid" : "crabpublish_sid";
  }

  cookieHeader(value: string, maxAgeSeconds: number): string {
    const attrs = [
      `${this.cookieName}=${encodeURIComponent(value)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (this.#config.secureCookies) attrs.push("Secure");
    return attrs.join("; ");
  }

  async startLogin(res: ServerResponse, returnTo?: string): Promise<void> {
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const safeReturnTo =
      returnTo && returnTo.startsWith(`${this.#config.basePath}/app`)
        ? returnTo
        : `${this.#config.basePath}/app`;

    const clientId = await this.ensureClientId();
    const redirectUri = `${this.#config.publicBaseUrl}/auth/callback`;
    await this.#store.saveOidcState({
      stateSha256: sha256Hex(state),
      codeVerifier,
      clientId,
      redirectUri,
      returnTo: safeReturnTo,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });

    const authUrl = new URL(this.#config.acosmiAuthorizeUrl);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", `${SCOPE_READ} ${SCOPE_WRITE} ${SCOPE_APPROVE}`);
    authUrl.searchParams.set("resource", this.#config.mcpResourceUrl);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("prompt", "consent");

    res.statusCode = 302;
    res.setHeader("Location", authUrl.toString());
    res.setHeader("Cache-Control", "no-store");
    res.end();
  }

  async handleCallback(url: URL, res: ServerResponse): Promise<void> {
    const errCode = url.searchParams.get("error");
    if (errCode) {
      const desc = url.searchParams.get("error_description") ?? errCode;
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: errCode, message: desc }));
      return;
    }

    const code = url.searchParams.get("code")?.trim() ?? "";
    const state = url.searchParams.get("state")?.trim() ?? "";
    if (!code || !state) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "invalid_callback", message: "Missing code or state" }));
      return;
    }

    const storedState = await this.#store.consumeOidcState(sha256Hex(state));
    if (!storedState) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "invalid_state", message: "OAuth state is invalid or expired" }));
      return;
    }

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: storedState.redirectUri,
      client_id: storedState.clientId,
      code_verifier: storedState.codeVerifier,
      resource: this.#config.mcpResourceUrl,
    });
    if (this.#config.oidcClientSecret && storedState.clientId === this.#config.oidcClientId) {
      form.set("client_secret", this.#config.oidcClientSecret);
    }

    const tokenRes = await this.#fetchFn(this.#config.acosmiTokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const tokenPayload = (await tokenRes.json().catch(() => ({}))) as Record<string, unknown>;
    const accessToken = typeof tokenPayload["access_token"] === "string" ? tokenPayload["access_token"] : "";
    if (!tokenRes.ok || !accessToken) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          error: "token_exchange_failed",
          message: String(tokenPayload["error_description"] ?? tokenPayload["error"] ?? "Token exchange failed"),
        }),
      );
      return;
    }

    // Fail-closed local RS256 JWKS verification of the issued access_token before establishing session.
    const principal = await this.#verifier.verifyBearerToken(accessToken);
    const rawSid = randomBytes(32).toString("base64url");
    const sessionSha256 = sha256Hex(rawSid);
    const now = new Date();
    const expiresInSec =
      typeof tokenPayload["expires_in"] === "number" && tokenPayload["expires_in"] > 60
        ? Math.min(tokenPayload["expires_in"], 8 * 3600)
        : 3600;
    const expiresAt = new Date(now.getTime() + expiresInSec * 1000).toISOString();

    await this.#store.saveWebSession({
      sessionSha256,
      tenantId: principal.tenantId,
      userId: principal.userId,
      email: principal.email,
      role: principal.role,
      scopes: [...principal.scopes],
      csrfToken: randomBytes(24).toString("base64url"),
      expiresAt,
      createdAt: now.toISOString(),
    });

    res.statusCode = 302;
    res.setHeader("Set-Cookie", this.cookieHeader(rawSid, expiresInSec));
    res.setHeader("Location", storedState.returnTo);
    res.setHeader("Cache-Control", "no-store");
    res.end();
  }

  async handleLogout(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cookies = parseCookies(req);
    const rawSid = cookies[this.cookieName];
    if (rawSid) {
      await this.#store.deleteWebSession(sha256Hex(rawSid));
    }
    res.statusCode = 302;
    res.setHeader("Set-Cookie", this.cookieHeader("", 0));
    res.setHeader("Location", `${this.#config.basePath}/app`);
    res.setHeader("Cache-Control", "no-store");
    res.end();
  }

  async resolveSessionPrincipal(req: IncomingMessage): Promise<AuthenticatedPrincipal | null> {
    const cookies = parseCookies(req);
    const rawSid = cookies[this.cookieName];
    if (!rawSid) return null;
    const session = await this.#store.getWebSession(sha256Hex(rawSid));
    if (!session) return null;
    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      await this.#store.deleteWebSession(session.sessionSha256);
      return null;
    }
    return {
      userId: session.userId,
      tenantId: session.tenantId,
      email: session.email,
      role: session.role,
      clientId: this.#registeredClientId || "crabpublish-hub-web",
      scopes: new Set(session.scopes),
      jti: `web-${session.sessionSha256.slice(0, 16)}`,
      authType: "web_session",
      audience: this.#config.mcpResourceUrl,
    };
  }

  verifySameOriginCsrf(req: IncomingMessage): boolean {
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
    // Bearer token requests are non-ambient and immune to cookie CSRF.
    if (req.headers.authorization?.startsWith("Bearer ")) return true;
    const expectedOrigin = new URL(this.#config.publicBaseUrl).origin;
    const origin = req.headers.origin;
    if (origin) return origin === expectedOrigin;
    const secFetchSite = req.headers["sec-fetch-site"];
    if (typeof secFetchSite === "string") {
      return secFetchSite === "same-origin" || secFetchSite === "none";
    }
    return false;
  }
}
