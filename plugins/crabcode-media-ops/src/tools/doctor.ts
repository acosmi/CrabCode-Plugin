import { ok, type Envelope } from '../envelope.ts'
import { PLATFORMS } from '../platforms/registry.ts'
import { buildSources, describeSourceRegions } from '../sources/index.ts'
import { CHINESE_HOT_SOURCES_UNCONFIGURED_NOTE } from './capabilities.ts'
import { resolveDataDir, ensureDir } from '../storage.ts'
import { VERSION } from '../domain.ts'
import { describePrincipal, isSecondHumanGate, principalHasRole, serviceActorCovers, toolRolePolicies, type TrustedPrincipal } from '../identity.ts'
import { existsSync } from 'node:fs'
import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  probeChromiumRuntime,
  probeJavaRuntime,
  resolveQaDependency,
  type ResolvedQaDependency,
} from '../qa/delivery-qa.ts'

export const name = 'mediaops.doctor'
export const description =
  'Read-only diagnostics: runtime/distribution info, data directory writability, identity readiness, heavy delivery-QA dependency probes, per-stage callability with blocking stop codes, and per-platform credential readiness. Reports honestly; nothing is faked.'

export const inputSchema = {}

type PackageProbeView = {
  installed: boolean
  version: string | null
  requiredVersion: string
  versionMatched: boolean
  source: string | null
  detail?: string
}

function summarizePackageProbe(dep: ResolvedQaDependency): PackageProbeView {
  return {
    installed: dep.installed,
    version: dep.version,
    requiredVersion: dep.expectedVersion,
    versionMatched: dep.versionMatched,
    source: dep.source,
    ...(dep.detail ? { detail: dep.detail } : {}),
  }
}

export async function handler(_args: Record<string, never> = {}, principal?: TrustedPrincipal): Promise<Envelope> {
  const warnings: string[] = []
  const { dir, usedFallback } = resolveDataDir()

  let dataDirWritable = false
  try {
    await ensureDir(dir)
    const probe = join(dir, '.mediaops-write-probe')
    await writeFile(probe, 'ok', 'utf8')
    await unlink(probe)
    dataDirWritable = true
  } catch (e) {
    warnings.push(`data dir not writable: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (usedFallback) {
    warnings.push('MEDIAOPS_DATA_DIR not set; using a temporary fallback directory (non-durable).')
  }

  const entryPath = fileURLToPath(import.meta.url)
  const runningFromDistribution = /[\\/]dist[\\/]server\.js$/.test(entryPath)
  // Dev entry sits at src/tools/doctor.ts (plugin root is ../../..); the bundle
  // entry IS dist/server.js itself.
  const distributionPresent = runningFromDistribution || existsSync(join(entryPath, '..', '..', '..', 'dist', 'server.js'))

  const [playwright, axe, vnu, java] = await Promise.all([
    resolveQaDependency('@playwright/test'),
    resolveQaDependency('@axe-core/playwright'),
    resolveQaDependency('vnu-jar'),
    probeJavaRuntime(),
  ])
  const chromium = await probeChromiumRuntime(playwright)

  for (const rejection of new Set([...playwright.rejectedRoots, ...axe.rejectedRoots, ...vnu.rejectedRoots])) {
    warnings.push(rejection)
  }

  const missingOrDrifted: string[] = []
  if (!playwright.installed || !playwright.versionMatched) {
    missingOrDrifted.push(`@playwright/test@${playwright.expectedVersion}`)
  }
  if (!axe.installed || !axe.versionMatched) {
    missingOrDrifted.push(`@axe-core/playwright@${axe.expectedVersion}`)
  }
  if (!vnu.installed || !vnu.versionMatched) {
    missingOrDrifted.push(`vnu-jar@${vnu.expectedVersion}`)
  }
  if (!java.installed || !java.versionMatched) {
    missingOrDrifted.push(`Java>=${java.requiredMajor}`)
  }
  if (!chromium.installed || !chromium.versionMatched) {
    missingOrDrifted.push(`Chromium@${chromium.requiredVersion}`)
  }

  const fullQaReady = missingOrDrifted.length === 0
  const qaReadiness = {
    staticMode: 'always available (MEDIAOPS_QA_MODE=static): byte/security checks with static evidence',
    fullMode: fullQaReady
      ? 'ready: Nu + Playwright/Chromium + axe automated QA can run'
      : `DEPENDENCY_NOT_READY: missing or version-mismatched heavy QA dependencies (${missingOrDrifted.join(', ')})`,
    dependencies: {
      '@playwright/test': summarizePackageProbe(playwright),
      '@axe-core/playwright': summarizePackageProbe(axe),
      'vnu-jar': summarizePackageProbe(vnu),
      java,
      chromium,
    },
  }

  const identity = describePrincipal(principal ?? null)
  const stages = toolRolePolicies().map(({ tool, role }) => {
    const serviceCovered = identity.mode === 'local_editorial' && serviceActorCovers(tool)
    const secondHuman = identity.mode === 'local_editorial' && isSecondHumanGate(tool)
    const heavyQa = tool === 'mediaops.delivery.verify'
    let readiness: 'callable' | 'callable_static_qa' | 'service_actor' | 'pending_second_human' | 'blocked'
    let blockedBy: string | undefined
    let hint: string | undefined
    if (!identity.authenticated) {
      readiness = 'blocked'
      blockedBy = 'AUTHENTICATION_REQUIRED'
      hint = 'Configure MCP OAuth (team-governed) or MEDIAOPS_IDENTITY_MODE=host-principal/local-editorial with MEDIAOPS_TRUSTED_PRINCIPAL_* env.'
    } else if (serviceCovered) {
      readiness = 'service_actor'
      hint = 'Deterministic machine operation: executes as mediaops-server:service with service_account assurance.'
    } else if (secondHuman) {
      readiness = 'pending_second_human'
      blockedBy = 'ROLE_SEPARATION_REQUIRED'
      hint = 'local-editorial keeps this gate pending until a second real principal (team-governed) decides; do not impersonate one.'
    } else if (principal && !principalHasRole(principal, role)) {
      readiness = 'blocked'
      blockedBy = 'ROLE_REQUIRED'
      hint = `Grant role ${role} to the trusted principal.`
    } else if (heavyQa && !fullQaReady) {
      readiness = 'callable_static_qa'
      hint = 'Full browser/validator QA is DEPENDENCY_NOT_READY; static-mode evidence remains available.'
    } else {
      readiness = 'callable'
    }
    return { tool, role, readiness, ...(blockedBy ? { blockedBy } : {}), ...(hint ? { hint } : {}) }
  })

  // Source coverage is a configuration probe, not a QA dependency and not a
  // tool-stage gate, so it gets its own list rather than being folded into one
  // of those and quietly changing what they mean. "Not configured" is reported,
  // never treated as a failure: having no Chinese source is a legitimate state.
  const registry = buildSources()
  const regions = describeSourceRegions(registry.sources)
  warnings.push(...registry.warnings)
  const sourceProbes = [
    {
      id: 'chinese-hot-sources',
      status: regions.cnConfigured ? ('configured' as const) : ('not-configured' as const),
      sources: regions.cn,
      detail: regions.cnConfigured
        ? `已配置：${regions.cn.join(', ')}`
        : CHINESE_HOT_SOURCES_UNCONFIGURED_NOTE,
    },
    {
      id: 'global-hot-sources',
      status: regions.global.length ? ('configured' as const) : ('not-configured' as const),
      sources: regions.global,
      detail: regions.global.length ? `已配置：${regions.global.join(', ')}` : '没有任何全球来源被注册。',
    },
  ]

  const platforms = PLATFORMS.map((p) => ({
    id: p.id,
    displayName: p.displayName,
    requiredCredentials: p.requiredCredentials,
    // Gate A ships zero user credentials by design.
    credentialReadiness: 'not-configured (requires Gate B credentials)' as const,
    apiPublishGate: p.apiPublishGate,
  }))

  return ok(
    {
      runtime: {
        serverVersion: VERSION,
        bunVersion: typeof Bun !== 'undefined' ? Bun.version : 'unknown',
        platform: process.platform,
        entryPath,
        runningFromDistribution,
        distributionPresent,
      },
      dataDir: {
        path: dir,
        usedFallback,
        writable: dataDirWritable,
      },
      identity,
      qaReadiness,
      sourceProbes,
      stages,
      platforms,
      summary: 'Gate A: deterministic I/O only. No platform credentials configured; real publish APIs are disabled.',
    },
    warnings,
  )
}
