import { resolve } from "node:path";
import { LocalJwksVerifier } from "../../../packages/policy-gateway/src/jwks-auth.ts";
import { SecretsVault } from "../../../packages/policy-gateway/src/vault.ts";
import { MemoryHubStore, PostgresHubStore, type HubStore } from "../../../packages/hub-core/src/store.ts";
import { CrabPublishHubService } from "../../../packages/hub-core/src/service.ts";
import { buildHubConfigFromEnv } from "./config.ts";
import { createHubHttpApp } from "./app.ts";

async function main(): Promise<void> {
  const config = buildHubConfigFromEnv(process.env);
  if (!config.secretsMasterKey) {
    throw new Error("CRABPUBLISH_SECRETS_MASTER_KEY is required (32-byte hex or base64)");
  }

  const vault = new SecretsVault(config.secretsMasterKey);
  let store: HubStore;

  if (config.databaseUrl) {
    const pgStore = new PostgresHubStore(config.databaseUrl, config.dbPoolMax);
    const migrationPath = resolve(process.cwd(), config.migrationFilePath);
    await pgStore.migrateFromFile(migrationPath);
    store = pgStore;
  } else if (process.env["CRABPUBLISH_ALLOW_MEMORY_STORE"] === "1") {
    store = new MemoryHubStore();
  } else {
    throw new Error("CRABPUBLISH_DATABASE_URL is required in production");
  }

  const verifier = new LocalJwksVerifier({
    issuer: config.acosmiIssuer,
    expectedAudience: config.mcpResourceUrl,
    jwksUri: config.acosmiJwksUri,
  });

  const service = new CrabPublishHubService({
    store,
    vault,
    allowSelfApprove: config.allowSelfApprove,
  });

  const { server } = createHubHttpApp({
    config,
    store,
    vault,
    verifier,
    service,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.port, config.host, () => resolveListen());
  });

  console.log(
    JSON.stringify({
      event: "crabpublish_hub_started",
      host: config.host,
      port: config.port,
      publicBaseUrl: config.publicBaseUrl,
      mcpResourceUrl: config.mcpResourceUrl,
      prmUrl: config.prmUrl,
      acosmiIssuer: config.acosmiIssuer,
      storage: config.databaseUrl ? "postgres" : "memory",
    }),
  );

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ event: "crabpublish_hub_stopping", signal }));
    await new Promise<void>((done) => server.close(() => done()));
    await store.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: "crabpublish_hub_fatal",
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
