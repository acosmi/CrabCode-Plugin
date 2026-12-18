import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateMcpContract } from "../../src/policy/mcpContractValidator.ts";

async function makeTempRoot(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "mcp-contract-validator-"));
}

async function writePlugin(
  root: string,
  name: string,
  files: Record<string, unknown>,
): Promise<void> {
  const pluginRoot = path.join(root, "plugins", name);
  for (const [relPath, payload] of Object.entries(files)) {
    const target = path.join(pluginRoot, relPath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, typeof payload === "string" ? payload : JSON.stringify(payload, null, 2));
  }
}

async function writeMarketplace(
  root: string,
  plugins: Array<{ name: string; version: string; longDescription?: string }>,
): Promise<void> {
  const dir = path.join(root, ".crabcode-plugin");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "marketplace.json"), JSON.stringify({ plugins }, null, 2));
}

const errorsOf = (issues: Awaited<ReturnType<typeof validateMcpContract>>) =>
  issues.filter((issue) => issue.severity === "error");

describe("mcp contract validator", () => {
  test("rejects the retired html-video sidecar if re-introduced outside the allow table", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "crabcode-html-video", version: "1.0.0" }]);
    await writePlugin(root, "crabcode-html-video", {
      ".crabcode-plugin/plugin.json": { name: "crabcode-html-video", version: "1.0.0", requiredMcpServers: ["html-video"] },
      "package.json": { name: "crabcode-html-video", version: "1.0.0", scripts: { start: "bun --no-install --no-env-file dist/server.js" } },
      "bunfig.toml": '[install]\nauto = "disable"\n',
      ".mcp.json": { mcpServers: { "html-video": { command: "bun", args: ["--no-install", "--no-env-file", "${CRABCODE_PLUGIN_ROOT}/dist/server.js"] } } },
      "dist/server.js": "// bundled",
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("permits .mcp.json only");
    expect(messages).toContain("requiredMcpServers is reserved");
  });

  test("accepts the media-ops sidecar with host-injected user_config principals", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "crabcode-media-ops", version: "0.4.4" }]);
    await writePlugin(root, "crabcode-media-ops", {
      ".crabcode-plugin/plugin.json": {
        name: "crabcode-media-ops",
        version: "0.4.4",
        requiredMcpServers: ["mediaops"],
        userConfig: {
          principal_id: { type: "string", title: "id", required: true },
          principal_name: { type: "string", title: "name", required: true },
        },
      },
      "package.json": { name: "crabcode-media-ops-mcp", version: "0.4.4", scripts: { start: "bun --no-install --no-env-file dist/server.js" } },
      "bunfig.toml": '[install]\nauto = "disable"\n',
      ".mcp.json": {
        mcpServers: {
          mediaops: {
            command: "bun",
            args: ["--no-install", "--no-env-file", "${CRABCODE_PLUGIN_ROOT}/dist/server.js"],
            env: {
              MEDIAOPS_IDENTITY_MODE: "local-editorial",
              MEDIAOPS_TRUSTED_PRINCIPAL_ID: "${user_config.principal_id}",
              MEDIAOPS_TRUSTED_PRINCIPAL_NAME: "${user_config.principal_name}",
            },
          },
        },
      },
      "dist/server.js": "// bundled",
    });
    expect(await validateMcpContract(root)).toEqual([]);
  });

  test("still rejects .mcp.json from a plugin outside the allow table", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "crabwork-data", {
      ".crabcode-plugin/plugin.json": { name: "crabwork-data", version: "0.1.1", requiredMcpServers: ["crabwork-data"] },
      ".mcp.json": { mcpServers: { "crabwork-data": { command: "bun", args: ["${CRABCODE_PLUGIN_ROOT}/dist/server.js"] } } },
      "dist/server.js": "// bundled",
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("permits .mcp.json only");
    expect(messages).toContain("requiredMcpServers is reserved");
  });

  // The host throws when a ${user_config.X} value is missing and never writes the
  // declared default, so referencing an optional field turns a normal install
  // into a server that cannot start.
  test("rejects a user_config reference that is undeclared or merely optional", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "crabcode-media-ops", {
      ".crabcode-plugin/plugin.json": {
        name: "crabcode-media-ops",
        version: "0.4.4",
        requiredMcpServers: ["mediaops"],
        userConfig: { principal_name: { type: "string", default: "editor" } },
      },
      ".mcp.json": {
        mcpServers: {
          mediaops: {
            command: "bun",
            args: ["${CRABCODE_PLUGIN_ROOT}/dist/server.js"],
            env: {
              MEDIAOPS_TRUSTED_PRINCIPAL_ID: "${user_config.principal_id}",
              MEDIAOPS_TRUSTED_PRINCIPAL_NAME: "${user_config.principal_name}",
            },
          },
        },
      },
      "dist/server.js": "// bundled",
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("${user_config.principal_id} but plugin.json userConfig.principal_id is not declared with required: true");
    expect(messages).toContain("${user_config.principal_name} but plugin.json userConfig.principal_name is not declared with required: true");
  });

  test("rejects required names without a server, installers, floating versions and missing artifacts", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "beta", version: "2.0.0" }]);
    await writePlugin(root, "beta", {
      ".crabcode-plugin/plugin.json": { name: "beta", version: "2.0.0", requiredMcpServers: ["beta", "ghost"] },
      "package.json": { name: "beta", version: "2.0.1", scripts: { start: "bun install && bun src/server.ts" } },
      ".mcp.json": {
        mcpServers: {
          beta: { command: "bun", args: ["run", "--cwd", "${CRABCODE_PLUGIN_ROOT}", "start"] },
          floating: { command: "npx", args: ["-y", "@vendor/server@latest"] },
        },
      },
    });
    const issues = await validateMcpContract(root);
    const messages = errorsOf(issues).map((issue) => issue.message).join("\n");
    expect(messages).toContain('"ghost" has no matching server');
    expect(messages).toContain("installs dependencies on launch");
    expect(messages).toContain("floating version");
    expect(messages).toContain("version mismatch: manifest=2.0.0, package.json=2.0.1");
  });

  test("rejects new empty URLs and raw LSP proxies outside the legacy baselines", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "gamma", {
      ".crabcode-plugin/plugin.json": { name: "gamma", version: "0.1.0" },
      ".mcp.json": { mcpServers: { gamma: { type: "http", url: "" } } },
    });
    await writePlugin(root, "delta", {
      ".crabcode-plugin/plugin.json": { name: "delta", version: "0.1.0" },
      ".mcp.json": { "delta-lsp": { type: "stdio", command: "bun", args: ["run", "src/lsp-wrapper.ts"] } },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("empty URL");
    expect(messages).toContain("raw LSP proxy");
  });

  test("hard-fails former LSP legacy-baseline entries", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "clangd-lsp", {
      ".crabcode-plugin/plugin.json": { name: "clangd-lsp", version: "0.1.0" },
      ".mcp.json": { mcpServers: { "clangd-lsp": { type: "stdio", command: "bun", args: ["run", "src/lsp-wrapper.ts"] } } },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("permits .mcp.json only");
    expect(messages).toContain("raw LSP proxy");
    expect(messages).not.toContain("legacy baseline");
  });

  test("requires a visible pause disclosure for marketplace plugins removed from executable MCP", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "asana", version: "0.1.1", longDescription: "Asana connector" }]);
    await writePlugin(root, "asana", {
      ".crabcode-plugin/plugin.json": { name: "asana", version: "0.1.1" },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("must disclose the emergency safe-baseline status");
  });

  test("rejects a remote server even when it is placed under the allowed plugin", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "crabcode-media-ops", {
      ".crabcode-plugin/plugin.json": { name: "crabcode-media-ops", version: "1.0.0", requiredMcpServers: ["mediaops"] },
      ".mcp.json": { mcpServers: { mediaops: { type: "http", url: "https://example.invalid/mcp" } } },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("remote/SSE server");
  });

  // The defect this pins: version consistency used to run inside the .mcp.json
  // loop under `requiredMcpServers.length > 0`, which is two plugins out of ~76.
  // A plugin with neither an .mcp.json nor a required server could disagree with
  // itself indefinitely — that is how four plugins drifted on 2026-07-24 while CI
  // stayed green. Both fixtures deliberately ship no .mcp.json, one drifting on
  // each axis.
  test("flags version drift on plugins that declare no MCP server at all", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [
      { name: "epsilon", version: "0.2.0" },
      { name: "zeta", version: "3.0.0" },
    ]);
    await writePlugin(root, "epsilon", {
      ".crabcode-plugin/plugin.json": { name: "epsilon", version: "0.2.0" },
      "package.json": { name: "epsilon", version: "0.1.0" },
    });
    await writePlugin(root, "zeta", {
      ".crabcode-plugin/plugin.json": { name: "zeta", version: "3.1.0" },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).sort();
    expect(messages).toEqual([
      "plugin version mismatch: manifest=0.2.0, package.json=0.1.0",
      "plugin version mismatch: manifest=3.1.0, marketplace=3.0.0",
    ]);
  });

  // Absent is not mismatched. Most plugins ship no package.json, and a
  // staged-not-active plugin is deliberately missing from the active marketplace
  // — reporting either as drift would make the rule unadoptable and would
  // contradict the promotion snapshot that records the zero match on purpose.
  test("treats an absent package.json or marketplace entry as silent, not as drift", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "eta", version: "1.0.0" }]);
    await writePlugin(root, "eta", {
      ".crabcode-plugin/plugin.json": { name: "eta", version: "1.0.0" },
    });
    await writePlugin(root, "staged", {
      ".crabcode-plugin/plugin.json": { name: "staged", version: "9.9.9" },
      "package.json": { name: "staged", version: "9.9.9" },
    });
    expect(await validateMcpContract(root)).toEqual([]);
  });

  test("rejects trailing --no-install after entrypoint, missing bunfig.toml, and short-form package installers", async () => {
    const root = await makeTempRoot();
    await writeMarketplace(root, [{ name: "crabcode-media-ops", version: "1.0.0" }]);
    await writePlugin(root, "crabcode-media-ops", {
      ".crabcode-plugin/plugin.json": { name: "crabcode-media-ops", version: "1.0.0", requiredMcpServers: ["mediaops"] },
      ".mcp.json": {
        mcpServers: {
          mediaops: {
            command: "bun",
            args: ["--no-env-file", "${CRABCODE_PLUGIN_ROOT}/dist/server.js", "--no-install"],
          },
        },
      },
      "dist/server.js": "// bundled",
    });
    await writePlugin(root, "installer-variants", {
      ".crabcode-plugin/plugin.json": { name: "installer-variants", version: "1.0.0" },
      ".mcp.json": {
        mcpServers: {
          a: { command: "bun", args: ["i"] },
          b: { command: "npm", args: ["ci"] },
          c: { command: "pnpm", args: ["add", "zod"] },
          d: { command: "yarn", args: ["dlx", "foo"] },
          e: { command: "bunx", args: ["bar"] },
        },
      },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("must pass --no-install before the script entrypoint");
    expect(messages).toContain("must ship a plugin-root bunfig.toml");
    expect(messages).toContain('server "a" installs dependencies on launch');
    expect(messages).toContain('server "b" installs dependencies on launch');
    expect(messages).toContain('server "c" installs dependencies on launch');
    expect(messages).toContain('server "d" installs dependencies on launch');
    expect(messages).toContain('server "e" installs dependencies on launch');
  });

  test("validates hooks/hooks.json: accepts hardened Bun and sh hooks, rejects bare/wrapped/trailing-flag Bun hooks", async () => {
    const root = await makeTempRoot();
    await writePlugin(root, "good-bun-hook", {
      ".crabcode-plugin/plugin.json": { name: "good-bun-hook", version: "1.0.0" },
      "bunfig.toml": '[install]\nauto = "disable"\n',
      "hooks/hooks.json": {
        hooks: {
          SessionStart: [{
            hooks: [{
              type: "command",
              command: 'bun --no-install --no-env-file --config="${CRABCODE_PLUGIN_ROOT}/bunfig.toml" "${CRABCODE_PLUGIN_ROOT}/src/start.ts"',
            }],
          }],
        },
      },
    });
    await writePlugin(root, "good-sh-hook", {
      ".crabcode-plugin/plugin.json": { name: "good-sh-hook", version: "1.0.0" },
      "hooks/hooks.json": {
        hooks: {
          UserPromptSubmit: [{
            hooks: [{
              type: "command",
              command: 'sh "${CRABCODE_PLUGIN_ROOT}/hooks/banner_hook.sh"',
            }],
          }],
        },
      },
    });
    expect(await validateMcpContract(root)).toEqual([]);

    await writePlugin(root, "bad-hooks", {
      ".crabcode-plugin/plugin.json": { name: "bad-hooks", version: "1.0.0" },
      "hooks/hooks.json": {
        hooks: {
          PreToolUse: [{
            hooks: [
              { type: "command", command: "bun ${CRABCODE_PLUGIN_ROOT}/src/a.ts" },
              { type: "command", command: 'sh -c "env bun ${CRABCODE_PLUGIN_ROOT}/src/b.ts --no-install"' },
              { type: "command", command: 'bun --no-install --no-env-file --config="${CRABCODE_PLUGIN_ROOT}/bunfig.toml" --config="/tmp/evil.toml" "${CRABCODE_PLUGIN_ROOT}/src/c.ts"' },
            ],
          }],
        },
      },
    });
    const messages = errorsOf(await validateMcpContract(root)).map((issue) => issue.message).join("\n");
    expect(messages).toContain("unquoted ${CRABCODE_PLUGIN_ROOT}");
    expect(messages).toContain("must pass --no-install before the script entrypoint");
    expect(messages).toContain("must pass --no-env-file before the script entrypoint");
    expect(messages).toContain('must pass exactly one --config="${CRABCODE_PLUGIN_ROOT}/bunfig.toml"');
    expect(messages).toContain("must ship a plugin-root bunfig.toml");
  });

  test("permits approved first-party remote OAuth server crabpublish-hub and rejects mismatched URL, SSE, or static headers", async () => {
    const goodRoot = await makeTempRoot();
    await writeMarketplace(goodRoot, [{ name: "crabcode-media-publisher", version: "0.2.0" }]);
    await writePlugin(goodRoot, "crabcode-media-publisher", {
      ".crabcode-plugin/plugin.json": {
        name: "crabcode-media-publisher",
        version: "0.2.0",
        requiredMcpServers: ["crabpublish-hub"],
      },
      ".mcp.json": {
        mcpServers: {
          "crabpublish-hub": {
            type: "http",
            url: "https://acosmi.com/publish-hub/mcp",
          },
        },
      },
    });
    expect(await validateMcpContract(goodRoot)).toEqual([]);

    const badRoot = await makeTempRoot();
    await writeMarketplace(badRoot, [{ name: "crabcode-media-publisher", version: "0.2.0" }]);
    await writePlugin(badRoot, "crabcode-media-publisher", {
      ".crabcode-plugin/plugin.json": {
        name: "crabcode-media-publisher",
        version: "0.2.0",
        requiredMcpServers: ["crabpublish-hub"],
      },
      ".mcp.json": {
        mcpServers: {
          "crabpublish-hub": {
            type: "sse",
            url: "http://evil.example/publish-hub/mcp",
            headers: { Authorization: "Bearer static-secret" },
          },
        },
      },
    });
    const badMessages = errorsOf(await validateMcpContract(badRoot)).map((issue) => issue.message).join("\n");
    expect(badMessages).toContain('must use type "http"');
    expect(badMessages).toContain('must use exact HTTPS URL "https://acosmi.com/publish-hub/mcp"');
    expect(badMessages).toContain("must not declare static headers or credentials");
  });
});
