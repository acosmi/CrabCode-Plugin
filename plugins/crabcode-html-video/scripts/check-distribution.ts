import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const root = join(import.meta.dir, '..')
const textExtensions = new Set(['.ts', '.js', '.json', '.md'])

// Build names from fragments so this first-party guard does not itself add a
// prohibited brand literal. Word boundaries avoid false positives in codec or
// ordinary library identifiers.
const prohibitedTermParts = [
  ['op', 'en', 'ai'],
  ['anth', 'ropic'],
  ['c', 'la', 'ude'],
  ['co', 'dex'],
  ['son', 'net'],
  ['hai', 'ku'],
  ['chat', 'gpt'],
  ['gem', 'ini'],
  ['deep', 'seek'],
  ['q', 'wen'],
] as const
const prohibitedTerms = prohibitedTermParts.map((parts) => parts.join(''))

const files = [
  ...collectFirstPartyFiles(root),
  join(root, 'dist', 'bootstrap.js'),
  join(root, 'dist', 'server.js'),
  join(root, 'dist', 'hyperframe.runtime.iife.js'),
  join(root, 'dist', 'hyperframe.manifest.json'),
]

const violations: string[] = []
const credentialRules = [
  ['private-key-header', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['aws-access-key', /(?:A3T[A-Z0-9]|AKIA|ASIA)[A-Z0-9]{16}/],
  ['github-token', /gh[pousr]_[A-Za-z0-9]{30,}/],
  ['model-api-style-key', /sk-[A-Za-z0-9_-]{20,}/],
  ['slack-token', /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ['google-api-key', /AIza[0-9A-Za-z_-]{30,}/],
] as const
for (const file of new Set(files)) {
  const text = readFileSync(file, 'utf8')
  for (const term of prohibitedTerms) {
    const match = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i').exec(text)
    if (match) violations.push(`${relative(root, file)}:${match.index + 1}:${term}`)
  }
  for (const [rule, pattern] of credentialRules) {
    if (pattern.test(text)) violations.push(`${relative(root, file)}:[${rule}]`)
  }
}

if (violations.length > 0) {
  throw new Error(
    `brand or credential-shaped literals found in first-party or executable distribution files:\n${violations.join('\n')}`,
  )
}

console.log(`distribution brand/credential scan passed (${new Set(files).size} files)`)

// Execute a clean copy containing ONLY dist/ + bunfig.toml with an isolated
// empty BUN_INSTALL_CACHE_DIR and complete real MCP JSON-RPC calls (F1/F3/F4).
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
const probeRoot = mkdtempSync(join(tmpdir(), 'crabcode-html-video-dist-'))
const isolatedCache = mkdtempSync(join(tmpdir(), 'crabcode-html-video-cache-'))
const isolatedHome = mkdtempSync(join(tmpdir(), 'crabcode-html-video-home-'))

try {
  const probeDist = join(probeRoot, 'dist')
  cpSync(join(root, 'dist'), probeDist, { recursive: true })
  const bunfigPath = join(root, 'bunfig.toml')
  if (!existsSync(bunfigPath)) {
    throw new Error('bunfig.toml is missing at plugin root; required alongside --no-install')
  }
  cpSync(bunfigPath, join(probeRoot, 'bunfig.toml'))

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-install', '--no-env-file', '--cwd', probeRoot, join(probeDist, 'bootstrap.js')],
    cwd: probeRoot,
    env: {
      HOME: isolatedHome,
      PATH: process.env.PATH ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      BUN_INSTALL_CACHE_DIR: isolatedCache,
      CRABCODE_PLUGIN_ROOT: probeRoot,
      CRABCODE_PLUGIN_DATA: join(probeRoot, 'data'),
    },
    stderr: 'pipe',
  })

  const protocolErrors: string[] = []
  const stderrChunks: string[] = []
  transport.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString()))
  transport.onerror = (error) => {
    protocolErrors.push(error instanceof Error ? error.message : String(error))
  }

  const client = new Client({ name: 'html-video-distribution-check', version: '1.0.0' })
  try {
    await client.connect(transport)
    if (client.getServerVersion()?.version !== pkg.version) {
      throw new Error(
        `MCP server version mismatch: expected ${pkg.version}, got ${client.getServerVersion()?.version}`,
      )
    }

    const listed = await client.listTools()
    if (listed.tools.length !== 5) {
      throw new Error(`expected 5 MCP tools, got ${listed.tools.length}`)
    }
    const byName = new Map(listed.tools.map((tool) => [tool.name, tool]))
    for (const tool of listed.tools) {
      const ann = tool.annotations as Record<string, unknown> | undefined
      if (
        !ann ||
        typeof ann.readOnlyHint !== 'boolean' ||
        typeof ann.destructiveHint !== 'boolean' ||
        typeof ann.idempotentHint !== 'boolean' ||
        typeof ann.openWorldHint !== 'boolean'
      ) {
        throw new Error(`tool ${tool.name} is missing complete boolean MCP annotations`)
      }
    }
    const previewAnn = byName.get('previewFrame')?.annotations
    if (previewAnn?.destructiveHint !== false || previewAnn?.openWorldHint !== false) {
      throw new Error(
        `previewFrame annotations must have destructiveHint=false and openWorldHint=false, got ${JSON.stringify(previewAnn)}`,
      )
    }

    const lintRes = await client.callTool({
      name: 'lintFrame',
      arguments: { html: '<div style="width:100px;height:100px">ok</div>' },
    })
    if (lintRes.isError || !(lintRes.structuredContent as { success?: boolean } | undefined)?.success) {
      throw new Error(`cold-start lintFrame failed: ${JSON.stringify(lintRes)}`)
    }

    const doctorRes = await client.callTool({ name: 'doctor', arguments: {} })
    const doctorPayload = doctorRes.structuredContent as {
      data?: Record<string, any>
      error?: { details?: Record<string, any> }
    }
    const details = doctorPayload?.data ?? doctorPayload?.error?.details
    if (!details?.environmentIsolation?.sanitized) {
      throw new Error('cold-start doctor did not report sanitized environment isolation')
    }
    if (details.ffmpeg?.ok === true && !isAbsolute(String(details.ffmpeg.path ?? ''))) {
      throw new Error(`cold-start doctor reported non-absolute ffmpeg path: ${details.ffmpeg.path}`)
    }

    if (protocolErrors.length > 0) {
      throw new Error(`non-JSON stdout or protocol errors during cold start: ${protocolErrors.join(' | ')}`)
    }
    if (existsSync(join(probeRoot, 'node_modules'))) {
      throw new Error('cold start created node_modules')
    }
    const fetched = listFilesRecursive(isolatedCache)
    if (fetched.length > 0) {
      throw new Error(
        `cold start fetched ${fetched.length} file(s) into BUN_INSTALL_CACHE_DIR (auto-install forbidden): ${fetched.slice(0, 5).join(', ')}`,
      )
    }
    if (!stderrChunks.join('').includes('html-video: MCP server ready')) {
      throw new Error('standalone distribution bootstrap did not emit readiness log on stderr')
    }
  } finally {
    await client.close().catch(() => {})
  }
} finally {
  rmSync(probeRoot, { recursive: true, force: true })
  rmSync(isolatedCache, { recursive: true, force: true })
  rmSync(isolatedHome, { recursive: true, force: true })
}

console.log('standalone distribution MCP round-trip passed (0 cache fetches, 0 non-JSON stdout)')

function listFilesRecursive(directory: string): string[] {
  const results: string[] = []
  if (!existsSync(directory)) return results
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) results.push(...listFilesRecursive(full))
    else results.push(full)
  }
  return results
}

function collectFirstPartyFiles(directory: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.data'].includes(entry.name)) continue
    if (entry.name === 'docs') continue // legal attribution is not executable branding
    const path = join(directory, entry.name)
    if (entry.isDirectory()) results.push(...collectFirstPartyFiles(path))
    else if (entry.isFile() && textExtensions.has(extname(entry.name))) results.push(path)
  }
  return results
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
