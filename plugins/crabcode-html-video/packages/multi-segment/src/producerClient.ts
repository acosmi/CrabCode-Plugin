import { lookup } from 'node:dns/promises'
import { createWriteStream, mkdirSync, openSync, rmSync, statSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024

export type ProducerDnsResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>

let dnsResolverOverride: ProducerDnsResolver | null = null

export function setProducerDnsResolverForTest(resolver: ProducerDnsResolver | null): void {
  dnsResolverOverride = resolver
}

// Permanently blocked ranges: cloud metadata / link-local / unspecified /
// documentation / multicast / IPv6 tunnelling (Teredo, 6to4, NAT64). These are
// NEVER allowed even when CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER=1.
const permanentlyForbiddenV4 = new BlockList()
for (const [base, prefix] of [
  ['0.0.0.0', 8],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  permanentlyForbiddenV4.addSubnet(base, prefix, 'ipv4')
}

const loopbackV4 = new BlockList()
loopbackV4.addSubnet('127.0.0.0', 8, 'ipv4')

const privateV4 = new BlockList()
for (const [base, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  privateV4.addSubnet(base, prefix, 'ipv4')
}

const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

const privateV6 = new BlockList()
privateV6.addSubnet('fc00::', 7, 'ipv6')

const permanentlyForbiddenV6 = new BlockList()
for (const [base, prefix] of [
  ['::', 128],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['64:ff9b::', 96],
  ['100::', 64],
] as const) {
  permanentlyForbiddenV6.addSubnet(base, prefix, 'ipv6')
}

function normalizedHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/g, '')
}

export function unwrapIpv4MappedIp(raw: string): string {
  const lower = raw.toLowerCase().replace(/^\[|\]$/g, '')
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16)
    const lo = Number.parseInt(hex[2]!, 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return lower
}

export type ProducerIpClass = 'public' | 'loopback' | 'private' | 'forbidden'

export function classifyProducerIp(rawIp: string): ProducerIpClass {
  const unwrapped = unwrapIpv4MappedIp(rawIp)
  const family = isIP(unwrapped)
  if (family === 4) {
    if (permanentlyForbiddenV4.check(unwrapped, 'ipv4')) return 'forbidden'
    if (loopbackV4.check(unwrapped, 'ipv4')) return 'loopback'
    if (privateV4.check(unwrapped, 'ipv4')) return 'private'
    return 'public'
  }
  if (family === 6) {
    if (unwrapped === '::1') return 'loopback'
    if (permanentlyForbiddenV6.check(unwrapped, 'ipv6')) return 'forbidden'
    if (privateV6.check(unwrapped, 'ipv6')) return 'private'
    if (globalV6.check(unwrapped, 'ipv6')) return 'public'
    return 'forbidden'
  }
  return 'forbidden'
}

function allowPrivateProducer(): boolean {
  return (
    process.env.CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER === '1' ||
    process.env.WROKCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER === '1'
  )
}

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost') return true
  return isIP(hostname) !== 0 && classifyProducerIp(hostname) === 'loopback'
}

export function validateProducerBaseUrl(input: string): string {
  const url = new URL(input)
  const hostname = normalizedHostname(url)
  if (!hostname) throw new Error('producer URL must contain a hostname')
  const loopback = isLoopbackHost(hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('remote producer must use https; http is allowed only for loopback')
  }
  if (url.username || url.password) throw new Error('producer URL must not contain credentials')
  if (url.search || url.hash) throw new Error('producer URL must not contain query or fragment data')

  if (isIP(hostname) !== 0) {
    const ipClass = classifyProducerIp(hostname)
    if (ipClass === 'forbidden') {
      throw new Error(`producer address ${hostname} is in a permanently forbidden IP range`)
    }
    if (ipClass === 'private' && !allowPrivateProducer()) {
      throw new Error(
        `private/CGNAT producer address ${hostname} requires CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER=1`,
      )
    }
  }
  return url.href.replace(/\/$/, '')
}

type PinnedTarget = {
  url: URL
  hostname: string
  address: string
  family: 4 | 6
}

async function resolvePinnedProducerTarget(rawUrl: string): Promise<PinnedTarget> {
  const url = new URL(rawUrl)
  const hostname = normalizedHostname(url)
  if (!hostname) throw new Error('producer URL must contain a hostname')
  const loopbackHost = isLoopbackHost(hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHost)) {
    throw new Error('remote producer must use https; http is allowed only for loopback')
  }
  if (url.username || url.password) throw new Error('producer URL must not contain credentials')

  const allowPrivate = allowPrivateProducer()
  if (isIP(hostname) !== 0) {
    const unwrapped = unwrapIpv4MappedIp(hostname)
    const ipClass = classifyProducerIp(unwrapped)
    if (ipClass === 'forbidden') {
      throw new Error(`producer address ${hostname} is in a permanently forbidden IP range`)
    }
    if (ipClass === 'private' && !allowPrivate) {
      throw new Error(
        `private/CGNAT producer address ${hostname} requires CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER=1`,
      )
    }
    const family = isIP(unwrapped) as 4 | 6
    return { url, hostname, address: unwrapped, family }
  }

  const resolved = dnsResolverOverride
    ? await dnsResolverOverride(hostname)
    : await lookup(hostname, { all: true, verbatim: true })
  if (!resolved.length) {
    throw new Error(`producer hostname ${hostname} did not resolve to any IP address`)
  }

  const vetted: Array<{ address: string; family: 4 | 6 }> = []
  for (const record of resolved) {
    const unwrapped = unwrapIpv4MappedIp(record.address)
    const ipClass = classifyProducerIp(unwrapped)
    if (ipClass === 'forbidden') {
      throw new Error(`producer hostname ${hostname} resolved to forbidden IP ${record.address}`)
    }
    if (ipClass === 'loopback' && hostname !== 'localhost') {
      throw new Error(`non-loopback producer hostname ${hostname} resolved to loopback IP ${record.address}`)
    }
    if (ipClass === 'private' && !allowPrivate) {
      throw new Error(
        `producer hostname ${hostname} resolved to private/CGNAT IP ${record.address}; set CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER=1 to opt in`,
      )
    }
    const family = isIP(unwrapped)
    if (family === 4 || family === 6) vetted.push({ address: unwrapped, family })
  }

  vetted.sort((a, b) => a.family - b.family || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
  const selected = vetted[0]
  if (!selected) throw new Error(`producer hostname ${hostname} yielded no usable IPv4/IPv6 address`)
  return { url, hostname, address: selected.address, family: selected.family }
}

function pinnedRequest(args: {
  target: PinnedTarget
  method: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolveResponse, rejectResponse) => {
    if (args.signal?.aborted) {
      rejectResponse(args.signal.reason ?? new Error('request aborted'))
      return
    }
    const isHttps = args.target.url.protocol === 'https:'
    const port = args.target.url.port
      ? Number(args.target.url.port)
      : isHttps
        ? 443
        : 80
    const headers: Record<string, string> = {
      ...(args.headers ?? {}),
      host: args.target.url.host,
    }
    if (args.body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(args.body, 'utf8'))
    }

    const reqOptions = {
      protocol: args.target.url.protocol,
      hostname: args.target.address,
      family: args.target.family,
      port,
      path: `${args.target.url.pathname}${args.target.url.search}`,
      method: args.method,
      headers,
      ...(isHttps && isIP(args.target.hostname) === 0 ? { servername: args.target.hostname } : {}),
    }

    const req = isHttps ? httpsRequest(reqOptions) : httpRequest(reqOptions)
    let settled = false
    const onAbort = () => {
      const reason = args.signal?.reason instanceof Error ? args.signal.reason : new Error('request aborted')
      req.destroy(reason)
      finishReject(reason)
    }
    const cleanup = () => {
      args.signal?.removeEventListener('abort', onAbort)
    }
    const finishResolve = (res: IncomingMessage) => {
      if (settled) return
      settled = true
      cleanup()
      resolveResponse(res)
    }
    const finishReject = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      rejectResponse(err)
    }

    args.signal?.addEventListener('abort', onAbort, { once: true })
    req.once('error', finishReject)
    req.once('response', (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) {
        res.resume()
        finishReject(new Error(`producer redirects are not allowed (HTTP ${status})`))
        return
      }
      finishResolve(res)
    })
    if (args.body !== undefined) req.write(args.body, 'utf8')
    req.end()
  })
}

function readBoundedIncomingText(
  response: IncomingMessage,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolveText, rejectText) => {
    if (signal?.aborted) {
      response.destroy()
      rejectText(signal.reason ?? new Error('request aborted'))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error('request aborted')
      response.destroy(err)
      finishReject(err)
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const finishResolve = (text: string) => {
      if (settled) return
      settled = true
      cleanup()
      resolveText(text)
    }
    const finishReject = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      rejectText(err)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    response.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        const err = new Error(`producer response exceeds ${maxBytes} bytes`)
        response.destroy(err)
        finishReject(err)
        return
      }
      chunks.push(buf)
    })
    response.once('error', finishReject)
    response.once('end', () => finishResolve(Buffer.concat(chunks).toString('utf8')))
  })
}

export interface ProducerRenderOptions {
  /** Producer base URL, e.g. http://127.0.0.1:7788 */
  baseUrl: string
  /** Full HTML document (composition-ready). */
  html: string
  /** Destination mp4 path. */
  outputPath: string
  /** Optional fps override. */
  fps?: number
  id: string
  width: number
  height: number
  durationSec: number
  /** Worker-side safe basename; defaults to the destination basename. */
  outputName?: string
  /** Request timeout ms. Default 10 minutes. */
  timeoutMs?: number
  /** Extra headers (auth for internal worker). */
  headers?: Record<string, string>
  /** Abort an in-flight request/download. */
  signal?: AbortSignal
}

export interface ProducerRenderResult {
  outputPath: string
  durationSec?: number
  fileSize: number
  raw: unknown
}

export interface ProducerProbeResult {
  ok: boolean
  authRequired: boolean | null
  authVerified: boolean | null
  service: string | null
  version: string | null
  healthStatus: number | null
  readyStatus: number | null
}

/**
 * Render a single HTML composition via producer HTTP POST /render using a
 * single DNS-vetted pinned IP connection (no redirects, no DNS rebinding).
 */
export async function renderViaProducerHttp(opts: ProducerRenderOptions): Promise<ProducerRenderResult> {
  const base = validateProducerBaseUrl(opts.baseUrl)
  const timeoutMs = opts.timeoutMs ?? 600_000
  const controller = new AbortController()
  const abortFromCaller = () => controller.abort(opts.signal?.reason ?? new Error('render cancelled by caller'))
  if (opts.signal?.aborted) abortFromCaller()
  else opts.signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`producer request timed out after ${timeoutMs}ms`)), timeoutMs)

  try {
    const renderTarget = await resolvePinnedProducerTarget(`${base}/render`)
    const body: Record<string, unknown> = {
      html: opts.html,
      id: opts.id,
      width: opts.width,
      height: opts.height,
      durationSec: opts.durationSec,
    }
    if (opts.fps) body.fps = opts.fps
    if (opts.outputName) body.outputName = opts.outputName

    const res = await pinnedRequest({
      target: renderTarget,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    const status = res.statusCode ?? 0
    if (status < 200 || status >= 300) {
      const text = await readBoundedIncomingText(res, 64 * 1024, controller.signal).catch(() => '')
      throw new Error(
        `producer /render failed HTTP ${status}: ${redactSecrets(text, opts.headers).slice(0, 500)}`,
      )
    }

    const json = JSON.parse(await readBoundedIncomingText(res, MAX_RESPONSE_BYTES, controller.signal)) as {
      outputPath?: string
      downloadUrl?: string
      token?: string
      duration?: number
      durationSec?: number
      fileSize?: number
      error?: string
    }

    if (json.error) throw new Error(`producer error: ${json.error}`)

    mkdirSync(dirname(opts.outputPath), { recursive: true })

    // Remote output paths are never trusted, even for loopback. Publish only a
    // file downloaded by a same-origin opaque token/URL into our chosen path,
    // pinning the already-vetted target IP to prevent DNS rebinding between
    // POST /render and GET /outputs/*.
    if (json.token || json.downloadUrl) {
      if (json.token && !/^[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/i.test(json.token)) {
        throw new Error('producer returned an invalid output token')
      }
      const raw = json.token ? `/outputs/${encodeURIComponent(json.token)}` : json.downloadUrl!
      const url = new URL(raw, base + '/')
      if (url.origin !== new URL(base).origin) throw new Error('producer returned a cross-origin download URL')
      const downloadTarget: PinnedTarget = {
        url,
        hostname: renderTarget.hostname,
        address: renderTarget.address,
        family: renderTarget.family,
      }
      await downloadToFile(downloadTarget, opts.outputPath, opts.headers, controller.signal)
    } else {
      throw new Error('producer response missing a same-origin download token or URL')
    }

    const st = statSync(opts.outputPath)
    return {
      outputPath: opts.outputPath,
      durationSec: json.durationSec ?? json.duration,
      fileSize: st.size,
      raw: json,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', abortFromCaller)
  }
}

async function downloadToFile(
  target: PinnedTarget,
  dest: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  const res = await pinnedRequest({ target, method: 'GET', headers, signal })
  const status = res.statusCode ?? 0
  if (status < 200 || status >= 300) {
    res.resume()
    throw new Error(`download failed HTTP ${status} for ${target.url.href}`)
  }
  const declared = Number(res.headers['content-length'] || 0)
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    res.destroy()
    throw new Error(`download exceeds ${MAX_DOWNLOAD_BYTES} byte limit`)
  }
  mkdirSync(dirname(dest), { recursive: true })
  let received = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length
      if (received > MAX_DOWNLOAD_BYTES) callback(new Error(`download exceeds ${MAX_DOWNLOAD_BYTES} byte limit`))
      else callback(null, chunk)
    },
  })
  const fd = openSync(dest, 'wx', 0o600)
  const onAbort = () => {
    const err = signal?.reason instanceof Error ? signal.reason : new Error('download aborted')
    res.destroy(err)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await pipeline(res, limiter, createWriteStream(dest, { fd, autoClose: true }))
  } catch (error) {
    rmSync(dest, { force: true })
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Health check against producer server using a single pinned IP target.
 */
export async function probeProducer(
  baseUrl: string,
  timeoutMs = 5000,
  headers?: Record<string, string>,
): Promise<ProducerProbeResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`producer probe timed out after ${timeoutMs}ms`)), timeoutMs)
  try {
    const base = validateProducerBaseUrl(baseUrl)
    const healthTarget = await resolvePinnedProducerTarget(`${base}/health`)
    const healthResponse = await pinnedRequest({
      target: healthTarget,
      method: 'GET',
      signal: controller.signal,
    })
    const healthStatus = healthResponse.statusCode ?? 0
    const health = JSON.parse(await readBoundedIncomingText(healthResponse, 64 * 1024, controller.signal)) as {
      service?: unknown
      version?: unknown
      authRequired?: unknown
    }
    const service = typeof health.service === 'string' ? health.service : null
    const version = typeof health.version === 'string' ? health.version : null
    const authRequired = typeof health.authRequired === 'boolean' ? health.authRequired : null
    const healthOk =
      healthStatus >= 200 &&
      healthStatus < 300 &&
      service === 'crabcode-html-video-worker' &&
      Boolean(version) &&
      authRequired !== null

    const readyTarget: PinnedTarget = {
      url: new URL(`${base}/ready`),
      hostname: healthTarget.hostname,
      address: healthTarget.address,
      family: healthTarget.family,
    }
    const readyResponse = await pinnedRequest({
      target: readyTarget,
      method: 'GET',
      signal: controller.signal,
    })
    const readyStatus = readyResponse.statusCode ?? 0
    const ready = JSON.parse(await readBoundedIncomingText(readyResponse, 64 * 1024, controller.signal)) as {
      ok?: unknown
    }
    const readyOk = readyStatus >= 200 && readyStatus < 300 && ready.ok === true

    let authVerified: boolean | null = null
    if (authRequired) {
      const authTarget: PinnedTarget = {
        url: new URL(`${base}/outputs/__crabcode_auth_probe__.mp4`),
        hostname: healthTarget.hostname,
        address: healthTarget.address,
        family: healthTarget.family,
      }
      const authResponse = await pinnedRequest({
        target: authTarget,
        method: 'GET',
        headers,
        signal: controller.signal,
      })
      const authStatus = authResponse.statusCode ?? 0
      const bodyDrained = await readBoundedIncomingText(authResponse, 16 * 1024, controller.signal)
        .then(() => true)
        .catch(() => false)
      authVerified = authStatus === 404 && bodyDrained
    }
    return {
      ok: healthOk && readyOk && (authRequired !== true || authVerified === true),
      authRequired,
      authVerified,
      service,
      version,
      healthStatus,
      readyStatus,
    }
  } catch {
    return {
      ok: false,
      authRequired: null,
      authVerified: null,
      service: null,
      version: null,
      healthStatus: null,
      readyStatus: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function producerHealth(
  baseUrl: string,
  timeoutMs = 5000,
  headers?: Record<string, string>,
): Promise<boolean> {
  return (await probeProducer(baseUrl, timeoutMs, headers)).ok
}

function redactSecrets(text: string, headers?: Record<string, string>): string {
  let redacted = text.replace(/(authorization|x-render-token)\s*[:=]\s*[^\s"']+/gi, '$1=<redacted>')
  for (const value of Object.values(headers || {})) {
    const secret = value.replace(/^Bearer\s+/i, '')
    if (secret.length >= 4) redacted = redacted.split(secret).join('<redacted>')
  }
  return redacted
}

export function defaultWorkDir(base?: string): string {
  return join(base || process.cwd(), '.crabcode-html-video-work')
}
