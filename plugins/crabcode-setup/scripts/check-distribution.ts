/**
 * Distribution gate for the prebuilt self-contained crabcode-setup CLI (F18 / R5).
 *
 * 1. Freshness: rebuilds ../../src/cli.ts into a temp dir and asserts exact
 *    line-ending-normalized equality with committed dist/cli.js.
 * 2. Brand guard: runs src/policy/brandGuard.ts directly against dist/cli.js.
 * 3. Cold start: copies ONLY dist/cli.js into an empty temp directory (no
 *    node_modules, no package.json, no sources) and executes it against a sample
 *    project via `node` and `bun --no-install --no-env-file`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pluginRoot, '..', '..')
const distCli = join(pluginRoot, 'dist', 'cli.js')
const errors: string[] = []

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

const tempOut = await mkdtemp(join(tmpdir(), 'crabcode-setup-dist-build-'))
const stage = await mkdtemp(join(tmpdir(), 'crabcode-setup-cold-stage-'))
const sampleProject = await mkdtemp(join(tmpdir(), 'crabcode-setup-sample-'))

try {
  const pkg = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8')) as {
    packageManager?: string
  }
  const buildProc = spawnSync(
    process.execPath,
    [
      'build',
      resolve(repoRoot, 'src', 'cli.ts'),
      '--outdir',
      tempOut,
      '--target',
      'node',
      '--format',
      'esm',
      '--banner',
      '#!/usr/bin/env node',
    ],
    { cwd: pluginRoot, encoding: 'utf8' },
  )
  if (buildProc.status !== 0) {
    throw new Error(`rebuild failed (${buildProc.status}): ${buildProc.stderr}`)
  }

  if (!existsSync(distCli)) {
    errors.push('dist/cli.js is missing; run `bun run build` in plugins/crabcode-setup.')
  } else {
    const committed = normalize(await readFile(distCli, 'utf8'))
    const rebuilt = normalize(await readFile(join(tempOut, 'cli.js'), 'utf8'))
    if (committed !== rebuilt) {
      errors.push(
        `dist/cli.js is stale (expected ${pkg.packageManager ?? 'bun@1.3.11'}, running bun@${Bun.version}). Run \`bun run build\` in plugins/crabcode-setup.`,
      )
    }
  }

  const brandGuardPath = resolve(repoRoot, 'src', 'policy', 'brandGuard.ts')
  if (existsSync(brandGuardPath) && existsSync(distCli)) {
    const brandGuard = await import(pathToFileURL(brandGuardPath).href) as {
      scanPath: (targetPath: string) => Promise<Array<{ line: number; term: string }>>
    }
    const hits = await brandGuard.scanPath(distCli)
    for (const hit of hits) {
      errors.push(`dist/cli.js failed brand guard at line ${hit.line}: forbidden term "${hit.term}"`)
    }
  }

  // Cold-start stage containing ONLY dist/cli.js.
  await mkdir(join(stage, 'dist'), { recursive: true })
  await cp(join(tempOut, 'cli.js'), join(stage, 'dist', 'cli.js'))
  await writeFile(
    join(sampleProject, 'package.json'),
    JSON.stringify({ name: 'sample', dependencies: { react: '19.0.0' }, devDependencies: { typescript: '5.9.3' } }),
    'utf8',
  )

  const runners: Array<{ label: string; cmd: string; args: string[] }> = [
    { label: 'bun', cmd: process.execPath, args: ['--no-install', '--no-env-file', join(stage, 'dist', 'cli.js'), '--cwd', sampleProject, '--format', 'json'] },
  ]
  const nodeBin = Bun.which('node')
  if (nodeBin) {
    runners.unshift({
      label: 'node',
      cmd: nodeBin,
      args: [join(stage, 'dist', 'cli.js'), '--cwd', sampleProject, '--format', 'json'],
    })
  }

  for (const runner of runners) {
    const run = spawnSync(runner.cmd, runner.args, {
      cwd: stage,
      env: { PATH: process.env.PATH ?? '', HOME: stage },
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (run.status !== 0) {
      errors.push(`cold-start ${runner.label} execution failed (${run.status}): ${run.stderr}`)
      continue
    }
    try {
      const parsed = JSON.parse(run.stdout) as { profile?: { languages?: string[] }; recommendations?: unknown[] }
      if (!Array.isArray(parsed.recommendations) || parsed.recommendations.length === 0) {
        errors.push(`cold-start ${runner.label} returned empty recommendations`)
      }
    } catch (error) {
      errors.push(`cold-start ${runner.label} did not emit valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
} finally {
  await rm(tempOut, { recursive: true, force: true }).catch(() => {})
  await rm(stage, { recursive: true, force: true }).catch(() => {})
  await rm(sampleProject, { recursive: true, force: true }).catch(() => {})
}

if (errors.length > 0) {
  process.stderr.write(errors.map((e) => `ERROR ${e}`).join('\n') + '\n')
  process.exit(1)
}
console.log('crabcode-setup check:distribution passed (freshness + brand guard + dist-only cold start)')
