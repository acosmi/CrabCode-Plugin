/**
 * Offline vendored-package integrity and drift gate for packages/VENDOR-SOURCE.json (F17 / R3).
 *
 * Default mode (CI, 100% offline):
 *   Verifies that every file under `sourcePaths` matches the exact file list and
 *   SHA-256 digests recorded in `packages/VENDOR-SOURCE.json`, failing on any
 *   unrecorded file addition, deletion, or silent edit.
 *
 * Optional flags:
 *   --update            Refresh `vendoredFiles` digests in packages/VENDOR-SOURCE.json
 *                       after an intentional reviewed sync or local patch.
 *   --upstream <dir>    Compare vendored files against a local checkout of the
 *                       canonical upstream repository (e.g. acosmi/cloud-agent)
 *                       and print verbatim vs locally patched files.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

interface VendorSourceManifest {
  schemaVersion: number
  sourceRepository: string
  sourceSubpath?: string
  legacySourceRepository?: string
  sourceCommit: string
  sourcePaths: string[]
  syncDirection: string
  policy: string
  pluginLocalPatches: string[]
  vendoredFiles: Record<string, string>
}

const pluginRoot = resolve(import.meta.dir, '..')
const manifestPath = join(pluginRoot, 'packages', 'VENDOR-SOURCE.json')

function collectFiles(dir: string): string[] {
  const results: string[] = []
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.DS_Store' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...collectFiles(full))
    else if (entry.isFile()) results.push(full)
  }
  return results
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function computeVendoredManifest(sourcePaths: string[]): Record<string, string> {
  const pairs: Array<[string, string]> = []
  for (const relRoot of sourcePaths) {
    const absRoot = join(pluginRoot, relRoot)
    for (const file of collectFiles(absRoot)) {
      const rel = relative(pluginRoot, file).replace(/\\/g, '/')
      pairs.push([rel, sha256File(file)])
    }
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return Object.fromEntries(pairs)
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as VendorSourceManifest
const args = process.argv.slice(2)
const updateMode = args.includes('--update')
const upstreamIdx = args.indexOf('--upstream')
const upstreamDir = upstreamIdx >= 0 ? args[upstreamIdx + 1] : undefined

if (!Array.isArray(manifest.sourcePaths) || manifest.sourcePaths.length === 0) {
  throw new Error('VENDOR-SOURCE.json must declare non-empty sourcePaths')
}
if (!manifest.sourceRepository || !/^[0-9a-f]{40}$/i.test(manifest.sourceCommit)) {
  throw new Error('VENDOR-SOURCE.json must declare sourceRepository and a 40-char sourceCommit SHA')
}

const actualFiles = computeVendoredManifest(manifest.sourcePaths)

if (updateMode) {
  manifest.vendoredFiles = actualFiles
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(
    `verify-vendor-source: updated ${Object.keys(actualFiles).length} vendored file digests in packages/VENDOR-SOURCE.json`,
  )
  process.exit(0)
}

const expectedFiles = manifest.vendoredFiles ?? {}
const errors: string[] = []
const expectedKeys = Object.keys(expectedFiles).sort()
const actualKeys = Object.keys(actualFiles).sort()

for (const key of actualKeys) {
  if (!(key in expectedFiles)) {
    errors.push(`unrecorded vendored file: ${key}`)
  } else if (expectedFiles[key] !== actualFiles[key]) {
    errors.push(`unrecorded drift in ${key} (expected ${expectedFiles[key]}, got ${actualFiles[key]})`)
  }
}
for (const key of expectedKeys) {
  if (!(key in actualFiles)) {
    errors.push(`missing vendored file recorded in manifest: ${key}`)
  }
}

if (errors.length > 0) {
  process.stderr.write(
    `verify-vendor-source FAILED (${errors.length} issue(s)):\n${errors.map((e) => `  - ${e}`).join('\n')}\nRun \`bun scripts/verify-vendor-source.ts --update\` only after recording reviewed local patches.\n`,
  )
  process.exit(1)
}

if (upstreamDir) {
  const upstreamBase = manifest.sourceSubpath
    ? join(resolve(upstreamDir), manifest.sourceSubpath)
    : resolve(upstreamDir)
  let identical = 0
  const diverged: string[] = []
  const pluginOnly: string[] = []
  for (const [rel, hash] of Object.entries(actualFiles)) {
    const candidate = join(upstreamBase, rel)
    if (!existsSync(candidate)) {
      pluginOnly.push(rel)
    } else if (sha256File(candidate) === hash) {
      identical += 1
    } else {
      diverged.push(rel)
    }
  }
  console.log(
    `verify-vendor-source (upstream diff against ${upstreamBase}): ${identical} verbatim, ${diverged.length} locally patched, ${pluginOnly.length} plugin-only`,
  )
  if (diverged.length > 0) console.log(`  patched: ${diverged.join(', ')}`)
  if (pluginOnly.length > 0) console.log(`  plugin-only: ${pluginOnly.join(', ')}`)
}

console.log(
  `verify-vendor-source: ${actualKeys.length} vendored files match packages/VENDOR-SOURCE.json (${manifest.sourceRepository}@${manifest.sourceCommit.slice(0, 12)})`,
)
