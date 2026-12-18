/**
 * Distribution gate for the self-contained MCP sidecar (audit §7.6/§8.2, F1/F4/F7/F19).
 *
 * 1. Freshness: rebuild dist/server.js into a temp dir with the exact
 *    package.json build command and compare (line-ending normalized) against the
 *    checked-out dist/server.js, surfacing expected vs actual Bun version on drift.
 * 2. Artifact hygiene: scan dist/server.js with the repo brandGuard (when run
 *    inside the monorepo) and built-in secret/credential detectors.
 * 3. Cold start: stage ONLY dist/server.js + bunfig.toml in an empty directory
 *    with an isolated empty BUN_INSTALL_CACHE_DIR and complete a real MCP
 *    initialize -> tools/list (39 tools + annotations) -> mediaops.capabilities
 *    -> mediaops.doctor (DEPENDENCY_NOT_READY) round trip within the startup
 *    budget, asserting zero package installs, zero non-JSON stdout, and zero
 *    writes outside MEDIAOPS_DATA_DIR.
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const EXPECTED_TOOL_COUNT = 39
const STARTUP_BUDGET_MS = Number(process.env.MEDIAOPS_SMOKE_TIMEOUT_MS ?? 10_000)

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors: string[] = []

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const results: string[] = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return results
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...await listFilesRecursive(full))
    } else {
      results.push(full)
    }
  }
  return results
}

async function readPackageMetadata(): Promise<{ scripts?: Record<string, string>; packageManager?: string }> {
  return JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
    packageManager?: string
  }
}

async function buildToTemp(pkg: { scripts?: Record<string, string> }): Promise<string> {
  const buildScript = pkg.scripts?.build
  if (!buildScript || !buildScript.includes('--outdir dist')) {
    throw new Error('package.json build script must bundle with `--outdir dist` so this check can rebuild it verbatim.')
  }
  const outDir = await mkdtemp(join(tmpdir(), 'mediaops-dist-check-'))
  const command = buildScript.replace('--outdir dist', `--outdir ${outDir}`)
  const proc = Bun.spawn([process.execPath, ...command.split(' ').slice(1)], {
    cwd: pluginRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`rebuild failed (${exitCode}): ${await new Response(proc.stderr).text()}`)
  }
  return outDir
}

async function checkFreshness(tempOut: string, expectedPackageManager?: string): Promise<void> {
  const committed = normalize(await readFile(join(pluginRoot, 'dist', 'server.js'), 'utf8'))
  const rebuilt = normalize(await readFile(join(tempOut, 'server.js'), 'utf8'))
  if (committed !== rebuilt) {
    const versionHint = expectedPackageManager
      ? ` (expected ${expectedPackageManager}, running bun@${Bun.version})`
      : ` (running bun@${Bun.version})`
    errors.push(
      `dist/server.js is stale${versionHint}: rebuild output differs from the committed bundle. Run \`bun run build\` with ${expectedPackageManager ?? 'the pinned Bun version'} and commit dist/server.js.`,
    )
  }
  const extras = (await readdir(tempOut)).filter((entry) => entry !== 'server.js')
  if (extras.length) {
    errors.push(`build emitted unexpected extra artifacts not covered by the distribution contract: ${extras.join(', ')}`)
  }
}

async function checkBundleHygiene(): Promise<void> {
  const distPath = join(pluginRoot, 'dist', 'server.js')
  const text = await readFile(distPath, 'utf8')
  const secretPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: 'PEM private key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
    { label: 'GitHub PAT', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  ]
  for (const { label, regex } of secretPatterns) {
    if (regex.test(text)) {
      errors.push(`dist/server.js contains a potential leaked credential (${label}).`)
    }
  }

  const brandGuardPath = resolve(pluginRoot, '..', '..', 'src', 'policy', 'brandGuard.ts')
  if (existsSync(brandGuardPath)) {
    const brandGuard = await import(pathToFileURL(brandGuardPath).href) as {
      scanPath?: (targetPath: string) => Promise<Array<{ file: string; line: number; term: string }>>
    }
    if (typeof brandGuard.scanPath === 'function') {
      const hits = await brandGuard.scanPath(distPath)
      for (const hit of hits) {
        errors.push(`dist/server.js failed brand guard at line ${hit.line}: forbidden term "${hit.term}".`)
      }
    }
  }
}

function parseEnvelopeText(result: unknown): Record<string, any> | undefined {
  const content = (result as { content?: unknown }).content
  const text = Array.isArray(content)
    ? (content as Array<{ type?: string; text?: string }>).find((item) => item.type === 'text')?.text
    : undefined
  return text ? JSON.parse(text) as Record<string, any> : undefined
}

async function coldStartSmoke(tempOut: string): Promise<{ startupMs: number; toolCount: number; cacheFiles: number }> {
  const stage = await mkdtemp(join(tmpdir(), 'mediaops-cold-start-'))
  const isolatedCache = await mkdtemp(join(tmpdir(), 'mediaops-bun-cache-'))
  const isolatedHome = await mkdtemp(join(tmpdir(), 'mediaops-home-'))
  const dataDir = join(stage, 'mediaops-data')
  try {
    await mkdir(join(stage, 'dist'))
    await cp(join(tempOut, 'server.js'), join(stage, 'dist', 'server.js'))
    const bunfigPath = join(pluginRoot, 'bunfig.toml')
    if (!existsSync(bunfigPath)) {
      errors.push('bunfig.toml is missing at plugin root; required alongside --no-install.')
    } else {
      await cp(bunfigPath, join(stage, 'bunfig.toml'))
    }
    const beforeEntries = new Set(await readdir(stage))

    const startedAt = performance.now()
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-install', '--no-env-file', '--cwd', stage, join(stage, 'dist', 'server.js')],
      cwd: stage,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: isolatedHome,
        BUN_INSTALL_CACHE_DIR: isolatedCache,
        MEDIAOPS_DATA_DIR: dataDir,
      },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'mediaops-distribution-check', version: '1.0.0' })
    const stderrChunks: string[] = []
    const protocolErrors: string[] = []
    transport.stderr?.on('data', (chunk: Buffer) => { stderrChunks.push(chunk.toString()) })
    transport.onerror = (error) => {
      protocolErrors.push(error instanceof Error ? error.message : String(error))
    }
    try {
      await client.connect(transport).catch((error) => {
        const detail = stderrChunks.join('').trim()
        throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? ` | server stderr: ${detail.slice(0, 800)}` : ''}`)
      })
      const tools = await client.listTools()
      const startupMs = performance.now() - startedAt
      if (tools.tools.length !== EXPECTED_TOOL_COUNT) {
        errors.push(`cold start exposed ${tools.tools.length} tools; the distribution contract expects ${EXPECTED_TOOL_COUNT}.`)
      }
      for (const tool of tools.tools) {
        const ann = tool.annotations as Record<string, unknown> | undefined
        if (
          !ann
          || typeof ann.readOnlyHint !== 'boolean'
          || typeof ann.destructiveHint !== 'boolean'
          || typeof ann.idempotentHint !== 'boolean'
          || typeof ann.openWorldHint !== 'boolean'
        ) {
          errors.push(`tool ${tool.name} is missing complete boolean MCP annotations.`)
        }
      }

      const capability = parseEnvelopeText(await client.callTool({ name: 'mediaops.capabilities', arguments: {} }))
      if (!capability?.success) {
        errors.push('mediaops.capabilities did not return a successful envelope during cold start.')
      }

      const doctor = parseEnvelopeText(await client.callTool({ name: 'mediaops.doctor', arguments: {} }))
      if (!doctor?.success) {
        errors.push('mediaops.doctor did not return a successful envelope during cold start.')
      } else {
        const fullMode = String(doctor.data?.qaReadiness?.fullMode ?? '')
        if (!fullMode.startsWith('DEPENDENCY_NOT_READY')) {
          errors.push(`cold-start mediaops.doctor must report DEPENDENCY_NOT_READY without QA packages, got: ${fullMode}`)
        }
        const deps = doctor.data?.qaReadiness?.dependencies ?? {}
        for (const pkgName of ['@playwright/test', '@axe-core/playwright', 'vnu-jar']) {
          if (deps[pkgName]?.installed !== false) {
            errors.push(`cold-start mediaops.doctor falsely reported ${pkgName} installed without node_modules.`)
          }
        }
        if (deps.chromium?.versionMatched !== false) {
          errors.push('cold-start mediaops.doctor falsely reported Chromium ready without Playwright.')
        }
      }

      if (startupMs > STARTUP_BUDGET_MS) {
        errors.push(`cold start took ${Math.round(startupMs)}ms; the required-local startup budget is ${STARTUP_BUDGET_MS}ms.`)
      }
      if (protocolErrors.length) {
        errors.push(`cold start emitted non-JSON stdout or transport protocol errors: ${protocolErrors.join(' | ')}`)
      }

      const afterEntries = (await readdir(stage)).filter((entry) => !beforeEntries.has(entry) && entry !== 'mediaops-data')
      if (afterEntries.length) {
        errors.push(`cold start wrote outside MEDIAOPS_DATA_DIR (install side effects are forbidden): ${afterEntries.join(', ')}`)
      }
      if (afterEntries.includes('node_modules') || beforeEntries.has('node_modules')) {
        errors.push('cold start must not create or require node_modules.')
      }
      const cacheFiles = await listFilesRecursive(isolatedCache)
      if (cacheFiles.length > 0) {
        errors.push(`cold start fetched ${cacheFiles.length} file(s) into BUN_INSTALL_CACHE_DIR (auto-install is forbidden): ${cacheFiles.slice(0, 5).join(', ')}`)
      }
      return { startupMs, toolCount: tools.tools.length, cacheFiles: cacheFiles.length }
    } finally {
      await client.close().catch(() => undefined)
    }
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined)
    await rm(isolatedCache, { recursive: true, force: true }).catch(() => undefined)
    await rm(isolatedHome, { recursive: true, force: true }).catch(() => undefined)
  }
}

const pkg = await readPackageMetadata()
const tempOut = await buildToTemp(pkg)
let smoke: { startupMs: number; toolCount: number; cacheFiles: number } | null = null
try {
  await checkFreshness(tempOut, pkg.packageManager)
  await checkBundleHygiene()
  smoke = await coldStartSmoke(tempOut)
} catch (error) {
  errors.push(`cold start failed: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  await rm(tempOut, { recursive: true, force: true }).catch(() => undefined)
}

const status = errors.length ? 'failed' : 'passed'
console.log(JSON.stringify({
  schemaVersion: 'mediaops-distribution-check@2',
  status,
  bunVersion: Bun.version,
  expectedPackageManager: pkg.packageManager ?? null,
  toolCount: smoke?.toolCount ?? null,
  startupMs: smoke ? Math.round(smoke.startupMs) : null,
  startupBudgetMs: STARTUP_BUDGET_MS,
  cacheFilesFetched: smoke?.cacheFiles ?? null,
  errors,
}, null, 2))
if (status === 'failed') process.exitCode = 1
