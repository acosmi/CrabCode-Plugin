import {
  accessSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { EXTERNAL_BINARY_PROBE_TIMEOUT_MS } from './probeTimeout.ts'

// Keep this aligned with puppeteer-core's PUPPETEER_REVISIONS in the frozen
// @hyperframes/producer dependency graph.
export const PINNED_CHROME_VERSION = '150.0.7871.24'
const OFFICIAL_CHROME_BASE_URL = 'https://storage.googleapis.com/chrome-for-testing-public'

/**
 * Authentic SHA-256 + exact byteLength digests verified directly from Google
 * Chrome-for-Testing 150.0.7871.24 official archives (audit F17 / R3).
 * Downloads from any mirror (including npmmirror) or upstream CDN MUST match
 * these exact digests before extraction; platforms without a pinned digest
 * (e.g. linux-arm64) fail closed.
 */
export const PINNED_CHROME_ARCHIVE_DIGESTS: Readonly<
  Record<string, { sha256: string; byteLength: number }>
> = Object.freeze({
  'mac-arm64': {
    sha256: 'dc0c41987be926773db9e12e65210b04fac46def7c2eda4c4eb175a0c4691e6a',
    byteLength: 98934987,
  },
  'mac-x64': {
    sha256: '76c6814ac2ed02ce831e826e39144a95d8ead1c97b3369ab4d062cada5f1aff0',
    byteLength: 104114344,
  },
  linux64: {
    sha256: '6f9dacf393d99c3115a88a7bdde99167a92c9856cbd1c2187ca76cd471d5a2da',
    byteLength: 120420722,
  },
  win64: {
    sha256: 'c53643fe643db901377d967d33f7a6b42b2b565b674db1e95bbe505c2a41fa27',
    byteLength: 120450496,
  },
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const PINNED_CHROME_VERSION_REGEX = new RegExp(
  `(?:^|[^\\d.])${escapeRegExp(PINNED_CHROME_VERSION)}(?:$|[^\\d.])`,
)

export interface BrowserProbeResult {
  ok: boolean
  versionLine: string | null
  error?: string
}

export interface BrowserResolveResult {
  path: string | null
  source: 'env' | 'cache' | 'system' | 'missing'
  message: string
  /**
   * The successful `--version` probe that qualified `path`, or null when no
   * browser was resolved. Resolution never returns a binary it has not probed,
   * so callers that need the version line must read it from here instead of
   * spawning the browser a second time.
   */
  probe: BrowserProbeResult | null
}

interface ProbedBinary {
  path: string
  probe: BrowserProbeResult
}

/** Accept a candidate only if it identifies itself as Chrome/Chromium, keeping the probe. */
function probeCandidate(path: string, requiredVersion?: string): ProbedBinary | null {
  const probe = probeBrowserExecutable(path)
  if (!probe.ok) return null
  if (requiredVersion) {
    const versionRegex =
      requiredVersion === PINNED_CHROME_VERSION
        ? PINNED_CHROME_VERSION_REGEX
        : new RegExp(`(?:^|[^\\d.])${escapeRegExp(requiredVersion)}(?:$|[^\\d.])`)
    if (!probe.versionLine || !versionRegex.test(probe.versionLine)) return null
  }
  return { path, probe }
}

/** Reject arbitrary executable files masquerading as a configured browser. */
export function probeBrowserExecutable(path: string): BrowserProbeResult {
  if (!isExecutableFile(path)) return { ok: false, versionLine: null, error: 'not an executable file' }
  try {
    const result = spawnSync(path, ['--version'], {
      encoding: 'utf8',
      timeout: EXTERNAL_BINARY_PROBE_TIMEOUT_MS,
    })
    const versionLine = `${result.stdout || ''}\n${result.stderr || ''}`
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? null
    const looksLikeChromium = Boolean(versionLine && /(?:chrome|chromium)/i.test(versionLine))
    return {
      ok: result.status === 0 && looksLikeChromium,
      versionLine,
      ...(result.status === 0 && looksLikeChromium
        ? {}
        : { error: 'version probe did not identify Chrome/Chromium' }),
    }
  } catch (error) {
    return { ok: false, versionLine: null, error: error instanceof Error ? error.message : String(error) }
  }
}

export const CHROME_NAMES = [
  'chrome-headless-shell',
  'chrome-headless-shell.exe',
  'headless_shell',
  'headless_shell.exe',
  'chrome',
  'chrome.exe',
  'chromium',
  'chromium.exe',
  'chromium-browser',
  'google-chrome',
  'Google Chrome',
] as const

function envCaseInsensitive(env: Record<string, string | undefined>, name: string): string | undefined {
  if (env[name]) return env[name]
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value) return value
  }
  return undefined
}

export function systemBrowserCandidates(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): { pathNames: string[]; absolutePaths: string[] } {
  if (platform === 'win32') {
    const absolutePaths: string[] = []
    const programFiles = envCaseInsensitive(env, 'ProgramFiles')
    const programFilesX86 = envCaseInsensitive(env, 'ProgramFiles(x86)')
    const localAppData = envCaseInsensitive(env, 'LOCALAPPDATA')
    for (const root of [programFiles, programFilesX86, localAppData]) {
      if (!root) continue
      absolutePaths.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      absolutePaths.push(join(root, 'Chromium', 'Application', 'chrome.exe'))
    }
    return {
      pathNames: ['chrome-headless-shell', 'chrome', 'chromium'],
      absolutePaths,
    }
  }
  return {
    pathNames: ['chromium', 'chromium-browser', 'google-chrome'],
    absolutePaths: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  }
}

/**
 * Resolve browser binary for hyperframes producer/engine.
 * Prefer HYPERFRAMES_BROWSER_PATH / PRODUCER_HEADLESS_SHELL_PATH.
 */
export function resolveBrowserPath(cacheDir?: string): BrowserResolveResult {
  const env =
    process.env.HYPERFRAMES_BROWSER_PATH ||
    process.env.PRODUCER_HEADLESS_SHELL_PATH ||
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    process.env.CHROME_PATH
  const fromEnv = env ? probeCandidate(env) : null
  if (fromEnv) {
    return { ...fromEnv, source: 'env', message: `Using browser from env: ${fromEnv.path}` }
  }

  const pluginDataDir = process.env.CRABCODE_PLUGIN_DATA || process.env.WROKCODE_PLUGIN_DATA
  const roots = [
    cacheDir,
    pluginDataDir ? join(pluginDataDir, 'browsers') : null,
  ].filter(Boolean) as string[]

  for (const root of roots) {
    const found = findBinary(root, CHROME_NAMES, PINNED_CHROME_VERSION)
    if (found) {
      return { ...found, source: 'cache', message: `Found browser in cache: ${found.path}` }
    }
  }

  // System chromium / Chrome (linux worker, macOS app bundle, or Windows install roots)
  const candidates = systemBrowserCandidates(process.platform, process.env)
  for (const name of candidates.pathNames) {
    const executable = findExecutableOnPath(name)
    if (executable) {
      return { ...executable, source: 'system', message: `Using system browser: ${executable.path}` }
    }
  }
  for (const absolutePath of candidates.absolutePaths) {
    const executable = probeCandidate(absolutePath)
    if (executable) {
      return { ...executable, source: 'system', message: `Using system browser: ${executable.path}` }
    }
  }

  return {
    path: null,
    source: 'missing',
    message:
      'No browser found. Run doctor to download chrome-headless-shell (npmmirror mirror supported), or set HYPERFRAMES_BROWSER_PATH.',
    probe: null,
  }
}

export function findBinary(
  root: string,
  names: readonly string[],
  requiredVersion?: string,
): ProbedBinary | null {
  if (!existsSync(root)) return null
  const wantedLower = new Set(names.map((name) => name.toLowerCase()))
  const pending = [root]
  let visited = 0
  while (pending.length && visited < 20_000) {
    const current = pending.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited += 1
      const candidate = join(current, entry.name)
      if (
        entry.isFile() &&
        wantedLower.has(entry.name.toLowerCase()) &&
        (!requiredVersion || candidate.includes(requiredVersion))
      ) {
        const probed = probeCandidate(candidate, requiredVersion)
        if (probed) return probed
      }
      if (entry.isDirectory()) pending.push(candidate)
    }
  }
  return null
}

function findExecutableOnPath(name: string): ProbedBinary | null {
  const rawPath = envCaseInsensitive(process.env, 'PATH') || ''
  for (const root of rawPath.split(delimiter)) {
    if (!root) continue
    const targetName =
      process.platform === 'win32' && !name.toLowerCase().endsWith('.exe') ? `${name}.exe` : name
    const probed = probeCandidate(join(root, targetName))
    if (probed) return probed
  }
  return null
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface EnsureBrowserOptions {
  /** Cache directory for downloads. */
  cacheDir: string
  /**
   * Mirror base for chrome-for-testing.
   * Empty string uses official Google Chrome-for-Testing CDN.
   */
  mirrorBase?: string
  /** Platform: mac/linux/win. Auto-detect if omitted. */
  platform?: 'mac-arm64' | 'mac-x64' | 'linux64' | 'linux-arm64' | 'win64'
  log?: (msg: string) => void
  /** Internal test hook for verifying integrity enforcement with local fixtures. */
  expectedDigestOverride?: { sha256: string; byteLength: number }
  /** Skip checking existing env/cache/system browsers and run the verified download path. */
  forceDownload?: boolean
}

function validateDownloadBaseUrl(rawBaseUrl: string): string {
  const parsed = new URL(rawBaseUrl)
  const loopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error(`browser download mirror must use https (got ${parsed.protocol})`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('browser download mirror URL must not contain credentials')
  }
  return parsed.href.replace(/\/+$/, '')
}

export async function downloadAndVerifyArchive(args: {
  url: string
  destPath: string
  expectedSha256: string
  expectedByteLength: number
  log?: (msg: string) => void
}): Promise<void> {
  const res = await fetch(args.url, { redirect: 'follow' })
  if (!res.ok || !res.body) {
    throw new Error(`archive download failed HTTP ${res.status} for ${args.url}`)
  }
  const declared = Number(res.headers.get('content-length') || 0)
  if (Number.isFinite(declared) && declared > 0 && declared !== args.expectedByteLength) {
    throw new Error(
      `archive byte length mismatch before download: expected ${args.expectedByteLength}, server declared ${declared}`,
    )
  }

  const hash = createHash('sha256')
  const fileStream = createWriteStream(args.destPath, { flags: 'wx', mode: 0o600 })
  const reader = res.body.getReader()
  let received = 0
  let lastPercent = -1

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > args.expectedByteLength) {
        throw new Error(
          `archive download exceeded pinned size (${received} > ${args.expectedByteLength} bytes)`,
        )
      }
      hash.update(value)
      if (!fileStream.write(value)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          fileStream.once('drain', resolveDrain)
          fileStream.once('error', rejectDrain)
        })
      }
      if (args.log && args.expectedByteLength > 0) {
        const pct = Math.floor((received / args.expectedByteLength) * 100)
        if (pct !== lastPercent && pct % 10 === 0) {
          lastPercent = pct
          args.log(`download ${pct}%`)
        }
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      fileStream.once('error', rejectEnd)
      fileStream.end(() => resolveEnd())
    })
  } catch (error) {
    fileStream.destroy()
    rmSync(args.destPath, { force: true })
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }

  const actualSha256 = hash.digest('hex')
  if (received !== args.expectedByteLength || actualSha256 !== args.expectedSha256.toLowerCase()) {
    rmSync(args.destPath, { force: true })
    throw new Error(
      `archive integrity check failed (expected sha256=${args.expectedSha256} bytes=${args.expectedByteLength}, got sha256=${actualSha256} bytes=${received})`,
    )
  }
}

async function startVerifiedArchiveServer(
  expectedRoute: string,
  archivePath: string,
  byteLength: number,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createHttpServer((req, res) => {
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if ((req.method !== 'GET' && req.method !== 'HEAD') || reqPath !== expectedRoute) {
      res.writeHead(404).end('Not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': String(byteLength),
      'Cache-Control': 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(archivePath)
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
    stream.pipe(res)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('failed to bind ephemeral loopback server for verified browser archive')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

/**
 * Ensure the Hyperframes-pinned chrome-headless-shell binary exists.
 * Downloads the exact pinned archive, verifies SHA-256 + byteLength against
 * PINNED_CHROME_ARCHIVE_DIGESTS, and only then feeds the verified archive via
 * an ephemeral 127.0.0.1 loopback server to @puppeteer/browsers install().
 */
export async function ensureBrowser(opts: EnsureBrowserOptions): Promise<BrowserResolveResult> {
  if (!opts.forceDownload) {
    const existing = resolveBrowserPath(opts.cacheDir)
    if (existing.path) return existing
  }

  mkdirSync(opts.cacheDir, { recursive: true })
  const log = opts.log ?? ((m: string) => process.stderr.write(`[browser] ${m}\n`))

  const platform = opts.platform ?? detectPlatform()
  const expectedDigest = opts.expectedDigestOverride ?? PINNED_CHROME_ARCHIVE_DIGESTS[platform]
  if (!expectedDigest) {
    return {
      path: null,
      source: 'missing',
      message: `Browser install refused: no pinned SHA-256 digest exists for chrome-headless-shell ${PINNED_CHROME_VERSION} on ${platform}. Install Chromium manually and set HYPERFRAMES_BROWSER_PATH.`,
      probe: null,
    }
  }

  const rawMirror =
    opts.mirrorBase ??
    process.env.CRABCODE_CHROME_MIRROR ??
    process.env.WROKCODE_CHROME_MIRROR ??
    ''
  const sourceBase = validateDownloadBaseUrl(rawMirror || OFFICIAL_CHROME_BASE_URL)
  const archiveRelPath = `${PINNED_CHROME_VERSION}/${platform}/chrome-headless-shell-${platform}.zip`
  const archiveUrl = `${sourceBase}/${archiveRelPath}`

  log(`Downloading & verifying chrome-headless-shell ${PINNED_CHROME_VERSION} for ${platform} (source=${rawMirror || 'official'})…`)

  const tempDir = mkdtempSync(join(tmpdir(), 'crabcode-browser-verify-'))
  const archivePath = join(tempDir, `chrome-headless-shell-${platform}.zip`)
  let loopback: { baseUrl: string; close: () => Promise<void> } | null = null

  try {
    await downloadAndVerifyArchive({
      url: archiveUrl,
      destPath: archivePath,
      expectedSha256: expectedDigest.sha256,
      expectedByteLength: expectedDigest.byteLength,
      log,
    })

    loopback = await startVerifiedArchiveServer(
      `/${archiveRelPath}`,
      archivePath,
      expectedDigest.byteLength,
    )

    const { Browser, BrowserPlatform, install } = await import('@puppeteer/browsers')
    const platformMap: Record<
      NonNullable<EnsureBrowserOptions['platform']>,
      (typeof BrowserPlatform)[keyof typeof BrowserPlatform]
    > = {
      'mac-arm64': BrowserPlatform.MAC_ARM,
      'mac-x64': BrowserPlatform.MAC,
      linux64: BrowserPlatform.LINUX,
      'linux-arm64': BrowserPlatform.LINUX_ARM,
      win64: BrowserPlatform.WIN64,
    }
    const installed = await install({
      browser: Browser.CHROMEHEADLESSSHELL,
      buildId: PINNED_CHROME_VERSION,
      cacheDir: opts.cacheDir,
      platform: platformMap[platform],
      baseUrl: loopback.baseUrl,
    })
    const probed = installed.executablePath
      ? probeCandidate(installed.executablePath, PINNED_CHROME_VERSION)
      : null
    if (probed) {
      process.env.HYPERFRAMES_BROWSER_PATH = probed.path
      process.env.PRODUCER_HEADLESS_SHELL_PATH = probed.path
      return { ...probed, source: 'cache', message: `Installed verified browser: ${probed.path}` }
    }
  } catch (error) {
    return {
      path: null,
      source: 'missing',
      message: `Browser install failed: ${error instanceof Error ? error.message : String(error)}. Set HYPERFRAMES_BROWSER_PATH or install chromium manually.`,
      probe: null,
    }
  } finally {
    await loopback?.close().catch(() => {})
    rmSync(tempDir, { recursive: true, force: true })
  }

  const after = resolveBrowserPath(opts.cacheDir)
  if (after.path) {
    process.env.HYPERFRAMES_BROWSER_PATH = after.path
    process.env.PRODUCER_HEADLESS_SHELL_PATH = after.path
    return { ...after, message: `Installed verified browser: ${after.path}` }
  }

  return {
    path: null,
    source: 'missing',
    message: 'Browser install reported success but verified binary not found in cache.',
    probe: null,
  }
}

function detectPlatform(): NonNullable<EnsureBrowserOptions['platform']> {
  const p = process.platform
  const a = process.arch
  if (p === 'darwin' && a === 'arm64') return 'mac-arm64'
  if (p === 'darwin' && a === 'x64') return 'mac-x64'
  if (p === 'linux' && a === 'arm64') return 'linux-arm64'
  if (p === 'linux' && a === 'x64') return 'linux64'
  if (p === 'win32' && (a === 'x64' || a === 'arm64')) return 'win64'
  throw new Error(`unsupported browser platform: ${p}/${a}`)
}
