import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  MCP_ALLOWED_LOCAL_SERVERS,
  MCP_ALLOWED_REMOTE_OAUTH_SERVERS,
  MCP_PAUSED_MARKETPLACE_MARKER,
  MCP_PAUSED_PLUGIN_SET,
} from "./mcpSafeBaseline.ts";

/**
 * Repo-wide MCP and Hook executable contract checks.
 *
 * The baseline is deliberately small: generation-1 hosts execute `.mcp.json`
 * and `hooks/hooks.json` directly, so only the fully bundled first-party local
 * sidecars in MCP_ALLOWED_LOCAL_SERVERS may ship, and every Bun invocation
 * (sidecars and hooks alike) must explicitly disable runtime auto-install and
 * isolate config/env loading.
 */

export type McpContractIssue = {
  severity: "error" | "warning";
  path: string;
  message: string;
};

type ServerDefinition = {
  command?: unknown;
  args?: unknown;
  url?: unknown;
  type?: unknown;
  env?: unknown;
  headers?: unknown;
};

type ShellToken = {
  value: string;
  quoted: boolean;
  quoteChar: '"' | "'" | null;
  raw: string;
};

const PACKAGE_MANAGER_BINARIES = new Set(["bun", "npm", "pnpm", "yarn"]);
const PACKAGE_INSTALL_SUBCOMMANDS = new Set(["install", "i", "ci", "add"]);
const EPHEMERAL_RUNNERS = new Set(["npx", "uvx", "bunx"]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

const BUN_VALUE_FLAGS = new Set([
  "--cwd",
  "--config",
  "-c",
  "--preload",
  "-r",
  "--env-file",
  "--conditions",
  "--tsconfig-override",
  "--define",
  "-d",
  "--loader",
  "--port",
  "-e",
  "--eval",
  "-p",
  "--print",
]);

const BUN_FORBIDDEN_FLAGS = new Set([
  "--preload",
  "-r",
  "--env-file",
  "-e",
  "--eval",
  "-p",
  "--print",
]);

function binaryName(token: string): string {
  const normalized = token.replace(/\\/gu, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isBunBinary(token: string): boolean {
  return binaryName(token) === "bun";
}

function parseServers(parsed: unknown): Record<string, ServerDefinition> | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const wrapped = record.mcpServers;
  const source = wrapped && typeof wrapped === "object" && !Array.isArray(wrapped)
    ? wrapped as Record<string, unknown>
    : record;
  const servers: Record<string, ServerDefinition> = {};
  for (const [name, definition] of Object.entries(source)) {
    if (!definition || typeof definition !== "object" || Array.isArray(definition)) return null;
    servers[name] = definition as ServerDefinition;
  }
  return servers;
}

async function readJson(filePath: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function serverArgStrings(definition: ServerDefinition): string[] {
  const parts: string[] = [];
  if (typeof definition.command === "string") parts.push(definition.command);
  if (Array.isArray(definition.args)) {
    for (const value of definition.args) if (typeof value === "string") parts.push(value);
  }
  return parts;
}

/**
 * Split a POSIX shell command string into compound segments (`&&`, `||`, `;`, `|`, `\n`),
 * preserving whether each token was quoted.
 */
function splitShellSegments(command: string): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let currentSegment: ShellToken[] = [];
  let currentValue = "";
  let currentRaw = "";
  let inQuote: '"' | "'" | null = null;
  let tokenQuoted = false;
  let tokenQuoteChar: '"' | "'" | null = null;
  let hasToken = false;

  const flushToken = () => {
    if (!hasToken) return;
    currentSegment.push({
      value: currentValue,
      quoted: tokenQuoted,
      quoteChar: tokenQuoteChar,
      raw: currentRaw,
    });
    currentValue = "";
    currentRaw = "";
    tokenQuoted = false;
    tokenQuoteChar = null;
    hasToken = false;
  };

  const flushSegment = () => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (inQuote) {
      if (ch === "\\" && inQuote === '"' && next !== undefined) {
        currentValue += next;
        currentRaw += ch + next;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        currentRaw += ch;
        inQuote = null;
        continue;
      }
      currentValue += ch;
      currentRaw += ch;
      continue;
    }

    if (ch === "\\" && next !== undefined) {
      hasToken = true;
      currentValue += next;
      currentRaw += ch + next;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      hasToken = true;
      inQuote = ch;
      tokenQuoted = true;
      if (tokenQuoteChar === null) tokenQuoteChar = ch;
      currentRaw += ch;
      continue;
    }

    if (/\s/u.test(ch)) {
      if (ch === "\n") flushSegment();
      else flushToken();
      continue;
    }

    if (ch === ";" || ch === "|") {
      flushSegment();
      if (ch === "|" && next === "|") i += 1;
      continue;
    }
    if (ch === "&" && next === "&") {
      flushSegment();
      i += 1;
      continue;
    }

    hasToken = true;
    currentValue += ch;
    currentRaw += ch;
  }

  flushSegment();
  return segments;
}

/**
 * Unwrap leading `env [VAR=val ...]`, `exec`, and `sh -c "..."` wrappers so
 * hidden Bun or installer calls cannot bypass command inspection.
 */
function expandCommandSegments(tokens: ShellToken[], depth = 0): ShellToken[][] {
  if (tokens.length === 0 || depth > 4) return [];

  // Strip leading inline VAR=val assignments and `env` / `exec` wrappers.
  let idx = 0;
  while (idx < tokens.length) {
    const word = tokens[idx]!.value;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      idx += 1;
      continue;
    }
    const bin = binaryName(word);
    if (bin === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const nextWord = tokens[idx]!.value;
        if (nextWord === "--") {
          idx += 1;
          break;
        }
        if (nextWord.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(nextWord)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === "exec") {
      idx += 1;
      continue;
    }
    break;
  }

  const trimmed = tokens.slice(idx);
  if (trimmed.length === 0) return [];

  const bin = binaryName(trimmed[0]!.value);
  if (SHELL_WRAPPERS.has(bin)) {
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      const arg = trimmed[i]!.value;
      if (arg === "-c" || arg === "-lc" || arg === "-ec") {
        const nested = splitShellSegments(trimmed[i + 1]!.value);
        return [
          trimmed,
          ...nested.flatMap((seg) => expandCommandSegments(seg, depth + 1)),
        ];
      }
    }
  }

  return [trimmed];
}

function hasPackageInstallerAction(parts: string[]): boolean {
  const segments = splitShellSegments(parts.join(" "));
  for (const segment of segments) {
    for (const expanded of expandCommandSegments(segment)) {
      if (expanded.length === 0) continue;
      const bin = binaryName(expanded[0]!.value);
      if (EPHEMERAL_RUNNERS.has(bin)) return true;

      if (PACKAGE_MANAGER_BINARIES.has(bin)) {
        // Find the first non-flag positional subcommand token.
        let i = 1;
        while (i < expanded.length) {
          const tok = expanded[i]!.value;
          if (tok === "--") break;
          if (tok.startsWith("-")) {
            if (BUN_VALUE_FLAGS.has(tok)) i += 2;
            else i += 1;
            continue;
          }
          const sub = tok.toLowerCase();
          if (PACKAGE_INSTALL_SUBCOMMANDS.has(sub)) return true;
          if ((bin === "yarn" || bin === "pnpm") && sub === "dlx") return true;
          break;
        }
      }
    }
  }
  return false;
}

/**
 * `${user_config.KEY}` references the host substitutes from the value the user
 * supplied for `plugin.json.userConfig[KEY]`. Substitution throws when the value
 * is missing and the host never writes the declared `default`, so an allowed
 * plugin may only reference keys it declares as `required: true`.
 */
const USER_CONFIG_REFERENCE = /\$\{user_config\.([A-Za-z0-9_]+)\}/gu;

function userConfigReferences(definition: ServerDefinition): string[] {
  const env = definition.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return [];
  const keys = new Set<string>();
  for (const value of Object.values(env as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    for (const match of value.matchAll(USER_CONFIG_REFERENCE)) keys.add(match[1]!);
  }
  return [...keys];
}

function allowedPluginList(): string {
  return [
    ...MCP_ALLOWED_LOCAL_SERVERS.keys(),
    ...MCP_ALLOWED_REMOTE_OAUTH_SERVERS.keys(),
  ].join(", ");
}

function hasFloatingVersion(parts: string[]): boolean {
  const joined = parts.join(" ");
  if (joined.includes("@latest")) return true;
  if (joined.includes("git+") && !/#[0-9a-f]{7,40}/.test(joined)) return true;
  // npx/uvx/bunx/dlx launching a package without a pinned version downloads whatever is newest.
  if (/\b(?:npx|uvx|bunx)\b|\b(?:yarn|pnpm)\s+dlx\b/u.test(joined)) {
    const scopedPackages = parts.filter((part) => part.startsWith("@") && part.includes("/"));
    if (scopedPackages.some((name) => !name.includes("@", 1))) return true;
    // Also detect unscoped package names passed to ephemeral runners without @version.
    const segments = splitShellSegments(joined).flatMap((seg) => expandCommandSegments(seg));
    for (const seg of segments) {
      if (seg.length === 0) continue;
      const bin = binaryName(seg[0]!.value);
      let start = -1;
      if (EPHEMERAL_RUNNERS.has(bin)) start = 1;
      else if ((bin === "yarn" || bin === "pnpm") && seg[1]?.value.toLowerCase() === "dlx") start = 2;
      if (start < 0) continue;
      for (let i = start; i < seg.length; i += 1) {
        const tok = seg[i]!.value;
        if (tok === "--") break;
        if (tok.startsWith("-")) continue;
        if (tok.startsWith("@") ? !tok.includes("@", 1) : !tok.includes("@")) return true;
        break;
      }
    }
  }
  return false;
}

type BunInvocationAudit = {
  hasNoInstall: boolean;
  hasNoEnvFile: boolean;
  configValues: string[];
  forbiddenFlags: string[];
  entrypoint: ShellToken | null;
  subcommand: string | null;
};

function parseBunInvocation(tokens: ShellToken[]): BunInvocationAudit {
  let hasNoInstall = false;
  let hasNoEnvFile = false;
  const configValues: string[] = [];
  const forbiddenFlags: string[] = [];
  let entrypoint: ShellToken | null = null;
  let subcommand: string | null = null;

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const value = tok.value;

    // Flags appearing after `--` or after the positional script entrypoint are
    // passed to the script, NOT to the Bun runtime.
    if (value === "--") {
      entrypoint = tokens[i + 1] ?? null;
      break;
    }

    if (value.startsWith("-")) {
      const eq = value.indexOf("=");
      const flagName = eq >= 0 ? value.slice(0, eq) : value;
      const inlineVal = eq >= 0 ? value.slice(eq + 1) : null;

      if (flagName === "--no-install") {
        hasNoInstall = true;
        continue;
      }
      if (flagName === "--no-env-file") {
        hasNoEnvFile = true;
        continue;
      }
      if (flagName === "--config" || flagName === "-c") {
        const cfg = inlineVal !== null ? inlineVal : tokens[i + 1]?.value ?? "";
        configValues.push(cfg);
        if (inlineVal === null) i += 1;
        continue;
      }
      if (BUN_FORBIDDEN_FLAGS.has(flagName)) {
        forbiddenFlags.push(flagName);
        if (inlineVal === null && BUN_VALUE_FLAGS.has(flagName)) i += 1;
        continue;
      }
      if (inlineVal === null && BUN_VALUE_FLAGS.has(flagName)) {
        i += 1;
      }
      continue;
    }

    if (value === "run" && entrypoint === null) {
      subcommand = "run";
      continue;
    }

    entrypoint = tok;
    break;
  }

  return { hasNoInstall, hasNoEnvFile, configValues, forbiddenFlags, entrypoint, subcommand };
}

async function checkPluginBunfig(
  pluginRoot: string,
  relativePath: string,
  forbidPreload: boolean,
): Promise<McpContractIssue[]> {
  const issues: McpContractIssue[] = [];
  const bunfigPath = path.join(pluginRoot, "bunfig.toml");
  if (!existsSync(bunfigPath)) {
    issues.push({
      severity: "error",
      path: relativePath,
      message: "Bun-launched plugin must ship a plugin-root bunfig.toml with [install] auto = \"disable\"",
    });
    return issues;
  }
  let text: string;
  try {
    text = await readFile(bunfigPath, "utf8");
  } catch (error) {
    issues.push({
      severity: "error",
      path: relativePath,
      message: `unreadable plugin-root bunfig.toml: ${error instanceof Error ? error.message : String(error)}`,
    });
    return issues;
  }
  const hasInstallSection = /^\s*\[install\]\s*(?:#.*)?$/mu.test(text);
  const hasAutoDisable = /^\s*auto\s*=\s*["']disable["']\s*(?:#.*)?$/mu.test(text);
  if (!hasInstallSection || !hasAutoDisable) {
    issues.push({
      severity: "error",
      path: relativePath,
      message: "plugin-root bunfig.toml must declare [install] with auto = \"disable\"",
    });
  }
  if (forbidPreload && /^\s*preload\s*=/mu.test(text)) {
    issues.push({
      severity: "error",
      path: relativePath,
      message: "plugin-root bunfig.toml must not declare preload entries",
    });
  }
  return issues;
}

function collectHookCommands(parsed: unknown): string[] {
  const commands: string[] = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return commands;
  const hooksMap = (parsed as { hooks?: unknown }).hooks;
  if (!hooksMap || typeof hooksMap !== "object" || Array.isArray(hooksMap)) return commands;
  for (const entries of Object.values(hooksMap as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue;
    for (const group of entries) {
      if (!group || typeof group !== "object") continue;
      const inner = (group as { hooks?: unknown }).hooks;
      if (!Array.isArray(inner)) continue;
      for (const hook of inner) {
        if (!hook || typeof hook !== "object") continue;
        const cmd = (hook as { type?: unknown; command?: unknown }).command;
        if (typeof cmd === "string" && cmd.trim().length > 0) commands.push(cmd);
      }
    }
  }
  return commands;
}

async function validateHookContracts(
  root: string,
  pluginsRoot: string,
  entries: string[],
  issues: McpContractIssue[],
): Promise<void> {
  for (const pluginName of entries) {
    const pluginRoot = path.join(pluginsRoot, pluginName);
    const hooksPath = path.join(pluginRoot, "hooks", "hooks.json");
    if (!existsSync(hooksPath)) continue;
    const relativeHooks = path.relative(root, hooksPath);
    const parsed = await readJson(hooksPath);
    if (parsed === null) {
      issues.push({
        severity: "error",
        path: relativeHooks,
        message: "invalid hooks/hooks.json: expected valid JSON",
      });
      continue;
    }

    const commands = collectHookCommands(parsed);
    let pluginRequiresBunfig = false;

    for (const command of commands) {
      const rawSegments = splitShellSegments(command);
      const expandedSegments = rawSegments.flatMap((seg) => expandCommandSegments(seg));

      if (hasPackageInstallerAction([command])) {
        issues.push({
          severity: "error",
          path: relativeHooks,
          message: `hook command installs dependencies on execution: ${command}`,
        });
      }
      if (hasFloatingVersion(rawSegments.flat().map((tok) => tok.value))) {
        issues.push({
          severity: "error",
          path: relativeHooks,
          message: `hook command references a floating version: ${command}`,
        });
      }

      // Every shell token referencing ${CRABCODE_PLUGIN_ROOT} must be double-quoted
      // so spaces in plugin install paths do not word-split.
      for (const seg of rawSegments) {
        for (const tok of seg) {
          if (tok.value.includes("${CRABCODE_PLUGIN_ROOT}")) {
            const hasDoubleQuotedPlaceholder = tok.raw.includes('"${CRABCODE_PLUGIN_ROOT}') || tok.quoteChar === '"';
            if (!hasDoubleQuotedPlaceholder) {
              issues.push({
                severity: "error",
                path: relativeHooks,
                message: `hook command references unquoted \${CRABCODE_PLUGIN_ROOT} (breaks on paths with spaces): ${command}`,
              });
            }
          }
        }
      }

      for (const seg of expandedSegments) {
        if (seg.length === 0) continue;
        if (!isBunBinary(seg[0]!.value)) continue;

        pluginRequiresBunfig = true;
        const audit = parseBunInvocation(seg);
        if (!audit.hasNoInstall) {
          issues.push({
            severity: "error",
            path: relativeHooks,
            message: `Bun hook command must pass --no-install before the script entrypoint: ${command}`,
          });
        }
        if (!audit.hasNoEnvFile) {
          issues.push({
            severity: "error",
            path: relativeHooks,
            message: `Bun hook command must pass --no-env-file before the script entrypoint: ${command}`,
          });
        }
        const expectedConfig = "${CRABCODE_PLUGIN_ROOT}/bunfig.toml";
        if (audit.configValues.length !== 1 || audit.configValues[0] !== expectedConfig) {
          issues.push({
            severity: "error",
            path: relativeHooks,
            message: `Bun hook command must pass exactly one --config="${expectedConfig}" before the script entrypoint (prevents workspace bunfig.toml preload RCE): ${command}`,
          });
        }
        if (audit.forbiddenFlags.length > 0) {
          issues.push({
            severity: "error",
            path: relativeHooks,
            message: `Bun hook command uses forbidden runtime flag(s) [${audit.forbiddenFlags.join(", ")}]: ${command}`,
          });
        }
        if (!audit.entrypoint || !audit.entrypoint.value.startsWith("${CRABCODE_PLUGIN_ROOT}/")) {
          issues.push({
            severity: "error",
            path: relativeHooks,
            message: `Bun hook command must execute a script inside \${CRABCODE_PLUGIN_ROOT}/: ${command}`,
          });
        }
      }
    }

    if (pluginRequiresBunfig) {
      issues.push(...(await checkPluginBunfig(pluginRoot, relativeHooks, true)));
    }
  }
}

export async function validateMcpContract(root: string): Promise<McpContractIssue[]> {
  const issues: McpContractIssue[] = [];
  const pluginsRoot = path.join(root, "plugins");
  let entries: string[] = [];
  try {
    entries = (await readdir(pluginsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return issues;
  }

  const marketplace = await readJson(path.join(root, ".crabcode-plugin", "marketplace.json")) as
    | { plugins?: Array<{ name?: unknown; version?: unknown; longDescription?: unknown }> }
    | null;
  const marketplaceVersions = new Map<string, string>();
  const marketplaceLongDescriptions = new Map<string, string>();
  for (const entry of marketplace?.plugins ?? []) {
    if (typeof entry.name === "string" && typeof entry.version === "string") marketplaceVersions.set(entry.name, entry.version);
    if (typeof entry.name === "string" && typeof entry.longDescription === "string") {
      marketplaceLongDescriptions.set(entry.name, entry.longDescription);
    }
  }

  // Per-plugin version consistency & MCP safe-baseline checks.
  for (const pluginName of entries) {
    const pluginRoot = path.join(pluginsRoot, pluginName);
    const manifestPath = existsSync(path.join(pluginRoot, ".crabcode-plugin", "plugin.json"))
      ? path.join(pluginRoot, ".crabcode-plugin", "plugin.json")
      : path.join(pluginRoot, "plugin.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = await readJson(manifestPath) as { version?: unknown; requiredMcpServers?: unknown } | null;
    const manifestVersion = typeof manifest?.version === "string" ? manifest.version : null;
    if (!manifest || !manifestVersion) continue;

    const packageJson = await readJson(path.join(pluginRoot, "package.json")) as { version?: unknown } | null;
    const packageVersion = typeof packageJson?.version === "string" ? packageJson.version : null;
    if (packageVersion && manifestVersion !== packageVersion) {
      issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `plugin version mismatch: manifest=${manifestVersion}, package.json=${packageVersion}` });
    }

    const marketVersion = marketplaceVersions.get(pluginName) ?? null;
    if (marketVersion && manifestVersion !== marketVersion) {
      issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `plugin version mismatch: manifest=${manifestVersion}, marketplace=${marketVersion}` });
    }

    const required = Array.isArray(manifest.requiredMcpServers)
      ? manifest.requiredMcpServers.filter((name): name is string => typeof name === "string")
      : [];
    const allowedLocalServer = MCP_ALLOWED_LOCAL_SERVERS.get(pluginName);
    const allowedRemoteServer = MCP_ALLOWED_REMOTE_OAUTH_SERVERS.get(pluginName);
    const expectedServerName = allowedLocalServer ?? allowedRemoteServer?.serverName;
    if (expectedServerName !== undefined) {
      if (required.length !== 1 || required[0] !== expectedServerName) {
        issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `MCP safe baseline requires requiredMcpServers=["${expectedServerName}"]` });
      }
      if (!existsSync(path.join(pluginRoot, ".mcp.json"))) {
        issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `MCP safe baseline requires the ${expectedServerName} .mcp.json` });
      }
    } else if (required.length > 0) {
      issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `requiredMcpServers is reserved for the approved first-party servers (${allowedPluginList()}) during the MCP safe baseline` });
    }

    if (MCP_PAUSED_PLUGIN_SET.has(pluginName)) {
      const description = marketplaceLongDescriptions.get(pluginName);
      if (description !== undefined && !description.includes(MCP_PAUSED_MARKETPLACE_MARKER)) {
        issues.push({ severity: "error", path: ".crabcode-plugin/marketplace.json", message: `paused MCP plugin "${pluginName}" must disclose the emergency safe-baseline status` });
      }
    }
  }

  for (const pluginName of entries) {
    const pluginRoot = path.join(pluginsRoot, pluginName);
    const mcpPath = path.join(pluginRoot, ".mcp.json");
    if (!existsSync(mcpPath)) continue;
    const relativeMcp = path.relative(root, mcpPath);

    const allowedLocalServer = MCP_ALLOWED_LOCAL_SERVERS.get(pluginName);
    const allowedRemoteServer = MCP_ALLOWED_REMOTE_OAUTH_SERVERS.get(pluginName);
    const expectedServerName = allowedLocalServer ?? allowedRemoteServer?.serverName;
    if (expectedServerName === undefined) {
      issues.push({ severity: "error", path: relativeMcp, message: `MCP safe baseline permits .mcp.json only for the approved first-party servers (${allowedPluginList()})` });
    }

    const parsed = await readJson(mcpPath);
    const servers = parsed === null ? null : parseServers(parsed);
    if (!servers) {
      issues.push({ severity: "error", path: relativeMcp, message: "invalid .mcp.json: expected wrapped mcpServers or a bare server map of objects" });
      continue;
    }

    const manifestPath = existsSync(path.join(pluginRoot, ".crabcode-plugin", "plugin.json"))
      ? path.join(pluginRoot, ".crabcode-plugin", "plugin.json")
      : path.join(pluginRoot, "plugin.json");
    const manifest = await readJson(manifestPath) as { version?: unknown; requiredMcpServers?: unknown; channels?: unknown; userConfig?: unknown } | null;
    if (!manifest) {
      issues.push({ severity: "error", path: relativeMcp, message: "plugin declares MCP servers but has no parseable plugin manifest" });
      continue;
    }
    const required = Array.isArray(manifest.requiredMcpServers)
      ? manifest.requiredMcpServers.filter((name): name is string => typeof name === "string")
      : [];

    const serverNames = Object.keys(servers);
    if (
      expectedServerName !== undefined &&
      (serverNames.length !== 1 || serverNames[0] !== expectedServerName)
    ) {
      issues.push({ severity: "error", path: relativeMcp, message: `MCP safe baseline permits exactly one server named "${expectedServerName}" for ${pluginName}` });
    }
    if (allowedLocalServer !== undefined) {
      const declared = manifest.userConfig && typeof manifest.userConfig === "object" && !Array.isArray(manifest.userConfig)
        ? manifest.userConfig as Record<string, unknown>
        : {};
      for (const definition of Object.values(servers)) {
        for (const key of userConfigReferences(definition)) {
          const field = declared[key];
          const isRequired = Boolean(field && typeof field === "object" && !Array.isArray(field) && (field as Record<string, unknown>).required === true);
          if (!isRequired) {
            issues.push({
              severity: "error",
              path: relativeMcp,
              message: `env references \${user_config.${key}} but plugin.json userConfig.${key} is not declared with required: true; the host throws on substitution when the value is missing and never writes the declared default`,
            });
          }
        }
      }
    }
    for (const name of required) {
      if (!servers[name]) {
        issues.push({ severity: "error", path: path.relative(root, manifestPath), message: `requiredMcpServers entry "${name}" has no matching server in .mcp.json` });
      }
    }

    const packageJson = await readJson(path.join(pluginRoot, "package.json")) as { version?: unknown; scripts?: Record<string, unknown> } | null;
    const startScript = typeof packageJson?.scripts?.start === "string" ? packageJson.scripts.start : "";
    const startInstalls = startScript.length > 0 && hasPackageInstallerAction([startScript]);

    let mcpRequiresBunfig = false;

    for (const [serverName, definition] of Object.entries(servers)) {
      const parts = serverArgStrings(definition);
      const joined = parts.join(" ");
      const isRequired = required.includes(serverName);
      const url = typeof definition.url === "string" ? definition.url : null;

      const isApprovedRemote =
        allowedRemoteServer !== undefined && serverName === allowedRemoteServer.serverName;

      if (isApprovedRemote) {
        if (definition.type !== allowedRemoteServer.type) {
          issues.push({
            severity: "error",
            path: relativeMcp,
            message: `first-party remote OAuth server "${serverName}" must use type "${allowedRemoteServer.type}" (got ${String(definition.type)})`,
          });
        }
        if (url !== allowedRemoteServer.url || !url.startsWith("https://")) {
          issues.push({
            severity: "error",
            path: relativeMcp,
            message: `first-party remote OAuth server "${serverName}" must use exact HTTPS URL "${allowedRemoteServer.url}"`,
          });
        }
        if (definition.headers !== undefined) {
          issues.push({
            severity: "error",
            path: relativeMcp,
            message: `first-party remote OAuth server "${serverName}" must not declare static headers or credentials; authenticate via Acosmi OAuth 2.1`,
          });
        }
        if (definition.command !== undefined || definition.args !== undefined || definition.env !== undefined) {
          issues.push({
            severity: "error",
            path: relativeMcp,
            message: `first-party remote OAuth server "${serverName}" must not declare stdio command, args, or env`,
          });
        }
        continue;
      }

      if (url !== null || definition.type === "http" || definition.type === "sse") {
        issues.push({ severity: "error", path: relativeMcp, message: `remote/SSE server "${serverName}" is disabled by the emergency MCP safe baseline` });
      }

      // Raw LSP byte-stream proxies do not speak MCP initialize/tools-list.
      if (joined.includes("lsp-wrapper")) {
        issues.push({ severity: "error", path: relativeMcp, message: `raw LSP proxy "${serverName}" must not be declared in .mcp.json (it has no MCP handshake)` });
        continue;
      }

      if (url !== null && url.trim() === "") {
        issues.push({ severity: "error", path: relativeMcp, message: `server "${serverName}" has an empty URL; executable config must not ship unset endpoints` });
      }

      if (hasFloatingVersion(parts)) {
        issues.push({ severity: "error", path: relativeMcp, message: `server "${serverName}" launches a floating version (@latest/unpinned); ${isRequired ? "required servers must be fully pinned" : "pin the launcher version"}` });
      }

      const runsStartScript = joined.includes(" start") || (Array.isArray(definition.args) && (definition.args as unknown[]).includes("start"));
      const installsOnLaunch = hasPackageInstallerAction(parts) || (runsStartScript && startInstalls);
      if (installsOnLaunch) {
        issues.push({ severity: "error", path: relativeMcp, message: `${isRequired ? "required " : ""}server "${serverName}" installs dependencies on launch; ship a prebuilt artifact instead` });
      }

      if (parts.length > 0) {
        const rawTokens: ShellToken[] = parts.map((value) => ({ value, quoted: false, quoteChar: null, raw: value }));
        const expandedSegments = expandCommandSegments(rawTokens);
        for (const expanded of expandedSegments) {
          if (expanded.length === 0 || !isBunBinary(expanded[0]!.value)) continue;
          mcpRequiresBunfig = true;
          const audit = parseBunInvocation(expanded);
          if (!audit.hasNoInstall) {
            issues.push({
              severity: "error",
              path: relativeMcp,
              message: `Bun stdio server "${serverName}" must pass --no-install before the script entrypoint to disable runtime auto-install`,
            });
          }
          if (audit.forbiddenFlags.length > 0) {
            issues.push({
              severity: "error",
              path: relativeMcp,
              message: `Bun stdio server "${serverName}" uses forbidden runtime flag(s) [${audit.forbiddenFlags.join(", ")}]`,
            });
          }
        }
      }

      if (isRequired) {
        const artifactArgs = parts.filter((part) => part.startsWith("${CRABCODE_PLUGIN_ROOT}/"));
        for (const artifact of artifactArgs) {
          const relativeArtifact = artifact.replace("${CRABCODE_PLUGIN_ROOT}/", "");
          const artifactPath = path.join(pluginRoot, relativeArtifact);
          try {
            const stats = await stat(artifactPath);
            if (!stats.isFile()) throw new Error("not a file");
          } catch {
            issues.push({ severity: "error", path: relativeMcp, message: `required server "${serverName}" references missing artifact ${relativeArtifact}; build and commit the distribution` });
          }
        }
      }
    }

    if (mcpRequiresBunfig) {
      issues.push(...(await checkPluginBunfig(pluginRoot, relativeMcp, true)));
    }
  }

  await validateHookContracts(root, pluginsRoot, entries, issues);

  return issues;
}

export function formatMcpContractIssues(issues: McpContractIssue[], root: string): string {
  void root;
  return issues
    .map((issue) => `${issue.severity === "error" ? "ERROR" : "warn"} ${issue.path}: ${issue.message}`)
    .join("\n");
}
