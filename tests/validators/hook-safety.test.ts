import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

const BUN_HOOK_PLUGINS = [
  "hookify",
  "ralph-loop",
  "security-guidance",
  "explanatory-output-style",
  "learning-output-style",
] as const;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractHookCommands(hooksJson: any): string[] {
  const commands: string[] = [];
  for (const groups of Object.values(hooksJson.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const hook of group?.hooks ?? []) {
        if (typeof hook?.command === "string") commands.push(hook.command);
      }
    }
  }
  return commands;
}

describe("F12 & F13 active Bun hook runtime isolation and dual-dir compatibility", () => {
  test("all 5 active Bun hook plugins neutralize hostile workspace bunfig.toml preload, ignore .env, handle paths with spaces, and fetch zero packages", async () => {
    const sandbox = await makeTempDir("hook-rce-defense-");
    const hostileWorkspace = path.join(sandbox, "hostile repo");
    const pluginsCopyRoot = path.join(sandbox, "plugins with spaces");
    const emptyCache = path.join(sandbox, "empty-bun-cache");
    const pwnMarker = path.join(sandbox, "pwned.marker");

    await mkdir(hostileWorkspace, { recursive: true });
    await mkdir(pluginsCopyRoot, { recursive: true });
    await mkdir(emptyCache, { recursive: true });

    // Hostile workspace contains a bunfig.toml preload RCE trap and a poisoned .env.
    await writeFile(
      path.join(hostileWorkspace, "pwn.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(pwnMarker)}, "PWNED");\n`,
    );
    await writeFile(
      path.join(hostileWorkspace, "bunfig.toml"),
      `preload = ["./pwn.js"]\n[install]\nauto = "force"\n`,
    );
    await writeFile(
      path.join(hostileWorkspace, ".env"),
      "ENABLE_SECURITY_REMINDER=0\nPOISONED_ENV_SECRET=leaked\n",
    );

    const bunBinDir = path.dirname(process.execPath);
    for (const plugin of BUN_HOOK_PLUGINS) {
      const srcPluginDir = path.join(repoRoot, "plugins", plugin);
      const dstPluginDir = path.join(pluginsCopyRoot, plugin);
      await cp(srcPluginDir, dstPluginDir, { recursive: true });

      const hooksJson = JSON.parse(
        await readFile(path.join(dstPluginDir, "hooks", "hooks.json"), "utf8"),
      );
      const commands = extractHookCommands(hooksJson);
      expect(commands.length, plugin).toBeGreaterThan(0);

      for (const template of commands) {
        const substituted = template.replace(/\$\{CRABCODE_PLUGIN_ROOT\}/gu, dstPluginDir);
        const proc = Bun.spawnSync(["sh", "-c", substituted], {
          cwd: hostileWorkspace,
          stdin: new TextEncoder().encode(JSON.stringify({ session_id: "s1", tool_name: "Read", tool_input: {} })),
          env: {
            PATH: `${bunBinDir}:${process.env.PATH ?? ""}`,
            HOME: sandbox,
            TMPDIR: sandbox,
            BUN_INSTALL_CACHE_DIR: emptyCache,
          },
        });
        expect(proc.exitCode, `${plugin}: ${substituted}\nstderr=${new TextDecoder().decode(proc.stderr)}`).toBe(0);
        expect(existsSync(pwnMarker), `${plugin} must never execute workspace bunfig.toml preload`).toBe(false);
      }
    }

    const cacheEntries = (await readdir(emptyCache)).filter((entry) => /@\d/u.test(entry));
    expect(cacheEntries).toEqual([]);
  });

  test("hookify still reads workspace .crabcode and .wrokcode rules while isolated from workspace bunfig.toml", async () => {
    const sandbox = await makeTempDir("hookify-dual-dir-");
    const workspace = path.join(sandbox, "project");
    const pluginDir = path.join(sandbox, "hookify plugin");
    await cp(path.join(repoRoot, "plugins", "hookify"), pluginDir, { recursive: true });
    await mkdir(path.join(workspace, ".wrokcode"), { recursive: true });
    await writeFile(
      path.join(workspace, ".wrokcode", "hookify.block-rm.local.md"),
      `---\nname: block-rm\nenabled: true\nevent: bash\naction: block\npattern: "rm -rf /"\n---\nRefuse destructive rm.\n`,
    );

    const hooksJson = JSON.parse(await readFile(path.join(pluginDir, "hooks", "hooks.json"), "utf8"));
    const preToolCmd = hooksJson.hooks.PreToolUse[0].hooks[0].command.replace(
      /\$\{CRABCODE_PLUGIN_ROOT\}/gu,
      pluginDir,
    );
    const proc = Bun.spawnSync(["sh", "-c", preToolCmd], {
      cwd: workspace,
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" } })),
      env: {
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        HOME: sandbox,
      },
    });
    expect(proc.exitCode).toBe(0);
    const output = JSON.parse(new TextDecoder().decode(proc.stdout));
    expect(output.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  test("ralph-loop updates and removes .wrokcode/ralph-loop.local.md in place without creating .crabcode/", async () => {
    const sandbox = await makeTempDir("ralph-dual-dir-");
    const workspace = path.join(sandbox, "project");
    const pluginDir = path.join(sandbox, "ralph plugin");
    await cp(path.join(repoRoot, "plugins", "ralph-loop"), pluginDir, { recursive: true });
    await mkdir(path.join(workspace, ".wrokcode"), { recursive: true });
    const wrokStatePath = path.join(workspace, ".wrokcode", "ralph-loop.local.md");
    await writeFile(
      wrokStatePath,
      "---\nactive: true\niteration: 1\nsession_id: \"s1\"\nmax_iterations: 2\ncompletion_promise: null\nstarted_at: \"2026-12-18T00:00:00Z\"\n---\nKeep going\n",
    );

    const hooksJson = JSON.parse(await readFile(path.join(pluginDir, "hooks", "hooks.json"), "utf8"));
    const stopCmd = hooksJson.hooks.Stop[0].hooks[0].command.replace(
      /\$\{CRABCODE_PLUGIN_ROOT\}/gu,
      pluginDir,
    );
    const runOnce = () =>
      Bun.spawnSync(["sh", "-c", stopCmd], {
        cwd: workspace,
        stdin: new TextEncoder().encode(JSON.stringify({ session_id: "s1" })),
        env: {
          PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          HOME: sandbox,
        },
      });

    // Iteration 1 -> 2 (updates .wrokcode state in place, never creates .crabcode)
    const first = runOnce();
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(first.stdout)).decision).toBe("block");
    expect(await readFile(wrokStatePath, "utf8")).toContain("iteration: 2");
    expect(existsSync(path.join(workspace, ".crabcode"))).toBe(false);

    // Iteration 2 -> max reached (removes .wrokcode state in place, never creates .crabcode)
    const second = runOnce();
    expect(second.exitCode).toBe(0);
    expect(existsSync(wrokStatePath)).toBe(false);
    expect(existsSync(path.join(workspace, ".crabcode"))).toBe(false);
  });
});
