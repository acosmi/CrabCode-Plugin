import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  MCP_ALLOWED_LOCAL_SERVERS,
  MCP_ALLOWED_PLUGIN,
  MCP_ALLOWED_PLUGIN_SET,
  MCP_ALLOWED_REMOTE_OAUTH_SERVERS,
  MCP_ALLOWED_SERVER,
  MCP_PAUSED_MARKETPLACE_MARKER,
  MCP_PAUSED_PLUGINS,
  MCP_SAFE_BASELINE_ID,
} from "../../src/policy/mcpSafeBaseline.ts";

const root = path.resolve(import.meta.dir, "../..");

function json(relative: string): any {
  return JSON.parse(readFileSync(path.join(root, relative), "utf8"));
}

function nextPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) throw new Error(`invalid fixture version ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function parseVersion(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) throw new Error(`invalid version ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Semver-ish ordering for the three version fields the inventory binds. */
function versionAtLeast(candidate: string, floor: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(floor);
  for (let index = 0; index < 3; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left > right;
  }
  return true;
}

function pluginDirectories(): string[] {
  return readdirSync(path.join(root, "plugins"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

type RestoredEntry = {
  pluginId: string;
  serverName: string;
  transport: string;
  configPath: string;
  configSha256: string;
  previousVersion: string;
  restoredVersion: string;
  identityInjection: string;
};

type HardenedEntry = {
  pluginId: string;
  serverName: string;
  transport: string;
  configPath: string;
  configSha256: string;
  supersededConfigSha256: string;
  bunfigPath: string;
  bunfigSha256: string;
  previousVersion: string;
  hardenedVersion: string;
};

type RetiredEntry = {
  pluginId: string;
  serverName: string;
  transport: string;
  retiredConfigPath: string;
  supersededConfigSha256: string;
  previousVersion: string;
  action: string;
  reason: string;
};

const allowedLocalPlugins = [...MCP_ALLOWED_LOCAL_SERVERS.keys()].sort();
const allowedPlugins = [
  ...MCP_ALLOWED_LOCAL_SERVERS.keys(),
  ...MCP_ALLOWED_REMOTE_OAUTH_SERVERS.keys(),
].sort();
const restore = json("docs/audit/evidence/2026-09-12-mcp-restore/restore-inventory.json") as {
  baselineId: string;
  decision: string;
  restored: RestoredEntry[];
  stillPaused: string[];
};
const hardening = json("docs/audit/evidence/2026-12-18-mcp-hardening/hardening-inventory.json") as {
  baselineId: string;
  supersedesBaselineId: string;
  hardened: HardenedEntry[];
  retired: RetiredEntry[];
};

describe("MCP first-party local baseline", () => {
  test("publishes exactly the allowed bundled local servers and approved first-party OAuth remote servers", () => {
    const mcpFiles = pluginDirectories()
      .map((name) => `plugins/${name}/.mcp.json`)
      .filter((relative) => existsSync(path.join(root, relative)))
      .sort();

    expect(mcpFiles).toEqual(allowedPlugins.map((plugin) => `plugins/${plugin}/.mcp.json`));
    for (const [plugin, serverName] of MCP_ALLOWED_LOCAL_SERVERS) {
      const config = json(`plugins/${plugin}/.mcp.json`);
      const servers = config.mcpServers ?? config;
      expect(Object.keys(servers), plugin).toEqual([serverName]);
      const server = servers[serverName];
      expect(server.type ?? "stdio", plugin).toBe("stdio");
      expect(server.url, plugin).toBeUndefined();
    }
    for (const [plugin, remote] of MCP_ALLOWED_REMOTE_OAUTH_SERVERS) {
      const config = json(`plugins/${plugin}/.mcp.json`);
      const servers = config.mcpServers ?? config;
      expect(Object.keys(servers), plugin).toEqual([remote.serverName]);
      const server = servers[remote.serverName];
      expect(server.type, plugin).toBe("http");
      expect(server.url, plugin).toBe(remote.url);
      expect(server.headers, plugin).toBeUndefined();
      expect(server.command, plugin).toBeUndefined();
    }
  });

  // Allowed and paused are the two halves of one partition. A plugin sitting in
  // both would make every question about it answerable either way, depending on
  // which list the caller happened to consult.
  test("no plugin is both allowed and paused", () => {
    expect([...MCP_ALLOWED_PLUGIN_SET].sort()).toEqual(allowedPlugins);
    for (const plugin of MCP_PAUSED_PLUGINS) {
      expect(MCP_ALLOWED_PLUGIN_SET.has(plugin), plugin).toBe(false);
    }
  });

  test("requiredMcpServers is declared by exactly the allowed plugins", () => {
    const nonEmptyRequired = pluginDirectories()
      .filter((plugin) => {
        const manifest = path.join(root, "plugins", plugin, ".crabcode-plugin", "plugin.json");
        if (!existsSync(manifest)) return false;
        return (JSON.parse(readFileSync(manifest, "utf8")).requiredMcpServers?.length ?? 0) > 0;
      })
      .sort();
    expect(nonEmptyRequired).toEqual(allowedPlugins);
    for (const [plugin, serverName] of MCP_ALLOWED_LOCAL_SERVERS) {
      expect(json(`plugins/${plugin}/.crabcode-plugin/plugin.json`).requiredMcpServers, plugin).toEqual([serverName]);
    }
    for (const [plugin, remote] of MCP_ALLOWED_REMOTE_OAUTH_SERVERS) {
      expect(json(`plugins/${plugin}/.crabcode-plugin/plugin.json`).requiredMcpServers, plugin).toEqual([remote.serverName]);
    }
  });

  // The 2026-08-22 inventory is frozen history: it records what the containment
  // release removed, and nothing about it changes when a plugin is later
  // restored. Traceability is therefore an accounting identity — every plugin it
  // removed is either still paused or named in a restore inventory. Without this
  // a plugin could silently leave both lists.
  test("every 2026-08-22 removal is still accounted for as paused or restored", () => {
    const evidence = json("docs/audit/evidence/2026-08-22-mcp-health/containment-inventory.json");
    expect(evidence.baselineId).toBe("mcp-emergency-safe-baseline-v1");
    expect(evidence.expectedPostContainment).toEqual({
      mcpConfigFiles: 1,
      totalServers: 1,
      httpServers: 0,
      sseServers: 0,
      stdioServers: 1,
      nonEmptyRequiredMcpPlugins: 1,
      pausedMarketplaceDisclosures: 42,
    });

    const removed = evidence.removedConfigurations.map((entry: any) => entry.pluginId).sort();
    const accounted = [
      ...MCP_PAUSED_PLUGINS,
      ...restore.restored.map((entry) => entry.pluginId),
    ].sort();
    expect(removed).toEqual(accounted);
    expect(new Set(accounted).size).toBe(accounted.length);
  });

  test("binds every paused package, disclosure and one-step version bump to the evidence inventory", () => {
    const evidence = json("docs/audit/evidence/2026-08-22-mcp-health/containment-inventory.json");
    const marketplace = json(".crabcode-plugin/marketplace.json");
    const entries = new Map<string, any>(
      marketplace.plugins.map((entry: any) => [entry.name, entry]),
    );
    const removed = new Map<string, any>(
      evidence.removedConfigurations.map((entry: any) => [entry.pluginId, entry]),
    );

    for (const plugin of MCP_PAUSED_PLUGINS) {
      const record: any = removed.get(plugin);
      const marketplaceEntry: any = entries.get(plugin);
      const manifest = json(`plugins/${plugin}/.crabcode-plugin/plugin.json`);
      expect(record.safeVersion, plugin).toBe(nextPatch(record.previousVersion));
      expect(record.configSha256, plugin).toMatch(/^[0-9a-f]{64}$/u);
      expect(existsSync(path.join(root, record.configPath)), plugin).toBe(false);
      expect(manifest.version, plugin).toBe(record.safeVersion);
      expect(marketplaceEntry.version, plugin).toBe(record.safeVersion);
      expect(marketplaceEntry.longDescription, plugin).toContain(
        MCP_PAUSED_MARKETPLACE_MARKER,
      );

      const packagePath = path.join(root, "plugins", plugin, "package.json");
      if (existsSync(packagePath)) {
        expect(JSON.parse(readFileSync(packagePath, "utf8")).version, plugin).toBe(
          record.safeVersion,
        );
      }
    }

    // The 2026-08-22 containment inventory's allowedRuntime (crabcode-html-video)
    // was formally retired and removed from the repository on 2026-12-18.
    const allowed = evidence.allowedRuntime;
    expect(allowed.safeVersion).toBe(nextPatch(allowed.previousVersion));
    expect(MCP_ALLOWED_LOCAL_SERVERS.has(allowed.pluginId)).toBe(false);
    expect(existsSync(path.join(root, "plugins", allowed.pluginId))).toBe(false);
    expect(existsSync(path.join(root, allowed.configPath))).toBe(false);
    expect(entries.has(allowed.pluginId)).toBe(false);

    const retiredRecord = hardening.retired.find((item) => item.pluginId === allowed.pluginId);
    expect(retiredRecord, allowed.pluginId).toBeDefined();
    expect(retiredRecord!.serverName).toBe(allowed.serverName);
    expect(retiredRecord!.retiredConfigPath).toBe(allowed.configPath);
    expect(retiredRecord!.supersededConfigSha256).toBe(allowed.configSha256);
    expect(retiredRecord!.previousVersion).toBe(allowed.safeVersion);
    expect(retiredRecord!.action).toBe("removed-from-repository");

    expect(MCP_ALLOWED_LOCAL_SERVERS.get(MCP_ALLOWED_PLUGIN)).toBe(MCP_ALLOWED_SERVER);
    const activeManifestVersion = json(`plugins/${MCP_ALLOWED_PLUGIN}/.crabcode-plugin/plugin.json`).version as string;
    expect(entries.get(MCP_ALLOWED_PLUGIN).version).toBe(activeManifestVersion);
  });

  // The restore inventory is frozen history; the hardening inventory supersedes
  // its config hashes with explicit --no-install + bunfig.toml bindings while
  // preserving an unbroken cryptographic provenance chain back to 2026-08-22/09-12.
  test("the 2026-09-12 restore inventory and 2026-12-18 hardening inventory form an unbroken hash chain", () => {
    expect(restore.baselineId).toBe(MCP_SAFE_BASELINE_ID);
    expect(restore.decision).toBe("D-0(c)");
    expect(restore.stillPaused).toEqual([...MCP_PAUSED_PLUGINS]);
    expect(hardening.supersedesBaselineId).toBe(MCP_SAFE_BASELINE_ID);
    expect(hardening.hardened.map((item) => item.pluginId).sort()).toEqual(allowedLocalPlugins);

    const marketplace = json(".crabcode-plugin/marketplace.json");
    for (const entry of restore.restored) {
      expect(MCP_ALLOWED_LOCAL_SERVERS.get(entry.pluginId), entry.pluginId).toBe(entry.serverName);
      expect(entry.transport, entry.pluginId).toBe("stdio");
      expect(entry.configPath, entry.pluginId).toBe(`plugins/${entry.pluginId}/.mcp.json`);
      expect(entry.restoredVersion, entry.pluginId).toBe(nextPatch(entry.previousVersion));
      const hardenedEntry = hardening.hardened.find((item) => item.pluginId === entry.pluginId);
      expect(hardenedEntry, entry.pluginId).toBeDefined();
      expect(hardenedEntry!.supersededConfigSha256, entry.pluginId).toBe(entry.configSha256);

      const manifestVersion = json(`plugins/${entry.pluginId}/.crabcode-plugin/plugin.json`).version as string;
      const packageVersion = JSON.parse(readFileSync(path.join(root, "plugins", entry.pluginId, "package.json"), "utf8")).version as string;
      const marketplaceEntry = marketplace.plugins.find((item: any) => item.name === entry.pluginId);
      expect(versionAtLeast(manifestVersion, entry.restoredVersion), `${entry.pluginId} ${manifestVersion} < restored ${entry.restoredVersion}`).toBe(true);
      expect(packageVersion, entry.pluginId).toBe(manifestVersion);
      expect(marketplaceEntry.version, entry.pluginId).toBe(manifestVersion);
      expect(versionAtLeast(entry.previousVersion, entry.restoredVersion)).toBe(false);
    }

    for (const entry of hardening.hardened) {
      expect(MCP_ALLOWED_LOCAL_SERVERS.get(entry.pluginId), entry.pluginId).toBe(entry.serverName);
      expect(entry.transport, entry.pluginId).toBe("stdio");
      expect(entry.configPath, entry.pluginId).toBe(`plugins/${entry.pluginId}/.mcp.json`);
      expect(entry.bunfigPath, entry.pluginId).toBe(`plugins/${entry.pluginId}/bunfig.toml`);
      expect(entry.hardenedVersion, entry.pluginId).toBe(nextPatch(entry.previousVersion));

      const configBytes = readFileSync(path.join(root, entry.configPath));
      const bunfigBytes = readFileSync(path.join(root, entry.bunfigPath));
      expect(createHash("sha256").update(configBytes).digest("hex"), entry.configPath).toBe(entry.configSha256);
      expect(createHash("sha256").update(bunfigBytes).digest("hex"), entry.bunfigPath).toBe(entry.bunfigSha256);

      const manifestVersion = json(`plugins/${entry.pluginId}/.crabcode-plugin/plugin.json`).version as string;
      const packageVersion = JSON.parse(readFileSync(path.join(root, "plugins", entry.pluginId, "package.json"), "utf8")).version as string;
      const marketplaceEntry = marketplace.plugins.find((item: any) => item.name === entry.pluginId);
      expect(versionAtLeast(manifestVersion, entry.hardenedVersion), `${entry.pluginId} ${manifestVersion} < hardened ${entry.hardenedVersion}`).toBe(true);
      expect(packageVersion, entry.pluginId).toBe(manifestVersion);
      expect(marketplaceEntry.version, entry.pluginId).toBe(manifestVersion);
    }

    for (const entry of hardening.retired) {
      expect(MCP_ALLOWED_LOCAL_SERVERS.has(entry.pluginId), entry.pluginId).toBe(false);
      expect(existsSync(path.join(root, "plugins", entry.pluginId)), entry.pluginId).toBe(false);
      expect(existsSync(path.join(root, entry.retiredConfigPath)), entry.retiredConfigPath).toBe(false);
      expect(marketplace.plugins.some((item: any) => item.name === entry.pluginId), entry.pluginId).toBe(false);
    }
  });

  // A restored plugin that keeps the pause disclosure tells every user the
  // opposite of what the release does.
  test("a restored marketplace entry carries no pause disclosure", () => {
    const marketplace = json(".crabcode-plugin/marketplace.json");
    for (const entry of restore.restored) {
      const marketplaceEntry = marketplace.plugins.find((item: any) => item.name === entry.pluginId);
      const text = [
        marketplaceEntry.shortDescription,
        marketplaceEntry.longDescription,
        marketplaceEntry.description,
      ].join("\n");
      expect(text.includes(MCP_PAUSED_MARKETPLACE_MARKER), entry.pluginId).toBe(false);
      expect(text.includes("【连接暂停】"), entry.pluginId).toBe(false);
      expect(text.includes("Executable MCP configuration is intentionally paused"), entry.pluginId).toBe(false);
      // Positive control: the marker really is still carried by a paused entry,
      // so this assertion cannot pass because the marker text stopped matching.
      const paused = marketplace.plugins.find((item: any) => item.name === MCP_PAUSED_PLUGINS[0]);
      expect(paused.longDescription.includes(MCP_PAUSED_MARKETPLACE_MARKER)).toBe(true);
    }
  });
});
