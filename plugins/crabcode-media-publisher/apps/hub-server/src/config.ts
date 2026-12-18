export interface HubServerConfig {
  host: string;
  port: number;
  /** Canonical public base URL without trailing slash, e.g. https://acosmi.com/publish-hub */
  publicBaseUrl: string;
  /** Derived URL path prefix, e.g. /publish-hub (or "" for subdomain root) */
  basePath: string;
  /** Canonical RFC 8707 resource URL without trailing slash, e.g. https://acosmi.com/publish-hub/mcp */
  mcpResourceUrl: string;
  /** RFC 9728 Protected Resource Metadata URL */
  prmUrl: string;
  /** Acosmi OAuth 2.1 issuer, e.g. https://acosmi.com */
  acosmiIssuer: string;
  /** Acosmi RS256 JWKS URI, e.g. https://acosmi.com/.well-known/jwks.json */
  acosmiJwksUri: string;
  /** Acosmi Authorization endpoint for Web OIDC/OAuth login */
  acosmiAuthorizeUrl: string;
  /** Acosmi Token endpoint for Web OIDC/OAuth login */
  acosmiTokenUrl: string;
  /** Acosmi RFC 7591 Dynamic Client Registration endpoint */
  acosmiRegisterUrl: string;
  /** Optional pre-registered OAuth client ID for Hub Web UI login (empty = auto DCR) */
  oidcClientId: string;
  /** Optional OAuth client secret for Hub Web UI login */
  oidcClientSecret: string;
  /** PostgreSQL connection URL (empty only in unit tests using MemoryHubStore) */
  databaseUrl: string;
  /** Pool max connections (capped at 10 per DECISION 3) */
  dbPoolMax: number;
  /** 32-byte AES-256-GCM master key (64-hex or base64) */
  secretsMasterKey: string;
  /** Migration SQL path */
  migrationFilePath: string;
  /** Separation of duties default: false (distinct reviewer required) */
  allowSelfApprove: boolean;
  /** Cookie security flag (true on https://) */
  secureCookies: boolean;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  const parsed = new URL(trimmed);
  const path = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${path}`;
}

export function buildHubConfigFromEnv(env: Record<string, string | undefined> = process.env): HubServerConfig {
  const publicBaseUrl = normalizeBaseUrl(env["CRABPUBLISH_PUBLIC_BASE_URL"] ?? "https://acosmi.com/publish-hub");
  const parsedPublic = new URL(publicBaseUrl);
  const basePath = parsedPublic.pathname === "/" ? "" : parsedPublic.pathname.replace(/\/+$/u, "");
  const mcpResourceUrl = `${publicBaseUrl}/mcp`;
  const prmUrl = `${parsedPublic.origin}/.well-known/oauth-protected-resource${basePath}/mcp`;

  const acosmiIssuer = (env["CRABPUBLISH_ACOSMI_ISSUER"] ?? "https://acosmi.com").trim().replace(/\/+$/u, "");
  const acosmiJwksUri = (env["CRABPUBLISH_ACOSMI_JWKS_URI"] ?? `${acosmiIssuer}/.well-known/jwks.json`).trim();
  const acosmiAuthorizeUrl = (env["CRABPUBLISH_ACOSMI_AUTHORIZE_URL"] ?? `${acosmiIssuer}/oauth/authorize`).trim();
  const acosmiTokenUrl = (env["CRABPUBLISH_ACOSMI_TOKEN_URL"] ?? `${acosmiIssuer}/oauth/token`).trim();
  const acosmiRegisterUrl = (env["CRABPUBLISH_ACOSMI_REGISTER_URL"] ?? `${acosmiIssuer}/oauth/register`).trim();

  const port = Number.parseInt(env["CRABPUBLISH_PORT"] ?? "4180", 10);
  const dbPoolMax = Math.min(Math.max(Number.parseInt(env["CRABPUBLISH_DB_POOL_MAX"] ?? "10", 10) || 10, 2), 10);

  return {
    host: (env["CRABPUBLISH_HOST"] ?? "127.0.0.1").trim(),
    port: Number.isFinite(port) && port > 0 ? port : 4180,
    publicBaseUrl,
    basePath,
    mcpResourceUrl,
    prmUrl,
    acosmiIssuer,
    acosmiJwksUri,
    acosmiAuthorizeUrl,
    acosmiTokenUrl,
    acosmiRegisterUrl,
    oidcClientId: (env["CRABPUBLISH_OIDC_CLIENT_ID"] ?? "").trim(),
    oidcClientSecret: (env["CRABPUBLISH_OIDC_CLIENT_SECRET"] ?? "").trim(),
    databaseUrl: (env["CRABPUBLISH_DATABASE_URL"] ?? "").trim(),
    dbPoolMax,
    secretsMasterKey: (env["CRABPUBLISH_SECRETS_MASTER_KEY"] ?? "").trim(),
    migrationFilePath: (env["CRABPUBLISH_MIGRATION_FILE"] ?? "migrations/001_initial.sql").trim(),
    allowSelfApprove: env["CRABPUBLISH_ALLOW_SELF_APPROVE"] === "true",
    secureCookies: parsedPublic.protocol === "https:",
  };
}
