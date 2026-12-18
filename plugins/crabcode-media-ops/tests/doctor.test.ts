import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  REQUIRED_AXE_VERSION,
  REQUIRED_CHROMIUM_VERSION,
  REQUIRED_PLAYWRIGHT_VERSION,
  REQUIRED_VNU_VERSION,
  javaMajor,
  resolveQaDependency,
} from '../src/qa/delivery-qa.ts'
import { handler as doctorHandler } from '../src/tools/doctor.ts'

const tempDirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

async function createMockQaRoot(options: {
  rootDir: string
  includeRootPackageJson?: boolean
  playwrightVersion?: string
  axeVersion?: string
  vnuVersion?: string
  chromiumExecutable?: string
}): Promise<void> {
  if (options.includeRootPackageJson) {
    await writeFile(join(options.rootDir, 'package.json'), JSON.stringify({ name: 'qa-runtime' }), 'utf8')
  }
  const pwDir = join(options.rootDir, 'node_modules', '@playwright', 'test')
  await mkdir(pwDir, { recursive: true })
  await writeFile(join(pwDir, 'package.json'), JSON.stringify({
    name: '@playwright/test',
    version: options.playwrightVersion ?? REQUIRED_PLAYWRIGHT_VERSION,
    main: 'index.mjs',
  }), 'utf8')
  await writeFile(
    join(pwDir, 'index.mjs'),
    `export const chromium = { executablePath: () => ${JSON.stringify(options.chromiumExecutable ?? '/nonexistent/chromium')} };\n`,
    'utf8',
  )

  const axeDir = join(options.rootDir, 'node_modules', '@axe-core', 'playwright')
  await mkdir(axeDir, { recursive: true })
  await writeFile(join(axeDir, 'package.json'), JSON.stringify({
    name: '@axe-core/playwright',
    version: options.axeVersion ?? REQUIRED_AXE_VERSION,
    main: 'index.mjs',
  }), 'utf8')
  await writeFile(join(axeDir, 'index.mjs'), 'export default class MockAxe {}\n', 'utf8')

  const vnuDir = join(options.rootDir, 'node_modules', 'vnu-jar')
  await mkdir(join(vnuDir, 'build', 'dist'), { recursive: true })
  await writeFile(join(vnuDir, 'package.json'), JSON.stringify({
    name: 'vnu-jar',
    version: options.vnuVersion ?? REQUIRED_VNU_VERSION,
  }), 'utf8')
  await writeFile(join(vnuDir, 'build', 'dist', 'vnu.jar'), 'fake-jar-bytes', 'utf8')
}

async function writeMockExecutable(dir: string, name: string, body: string): Promise<string> {
  const filePath = join(dir, name)
  await writeFile(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  await chmod(filePath, 0o700)
  return filePath
}

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key]
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('mediaops.doctor heavy-QA dependency diagnostics (F10)', () => {
  test('javaMajor parses modern and legacy Java version strings accurately', () => {
    expect(javaMajor('openjdk version "21.0.5" 2024-10-15')).toBe(21)
    expect(javaMajor('openjdk version "17.0.12"')).toBe(17)
    expect(javaMajor('openjdk version "11.0.22"')).toBe(11)
    expect(javaMajor('java version "1.8.0_401"')).toBe(8)
    expect(javaMajor('garbage')).toBeNull()
  })

  test('reports ready when all 3 exact packages, Java >= 17, and exact Chromium match (even without qa-runtime/package.json)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mediaops-doctor-ready-'))
    tempDirs.push(dir)
    const qaRoot = join(dir, 'qa-runtime')
    await mkdir(qaRoot, { recursive: true, mode: 0o700 })
    await chmod(qaRoot, 0o700)

    const mockJava = await writeMockExecutable(dir, 'mock-java.sh', 'echo \'openjdk version "21.0.5" 2024-10-15\' >&2')
    const mockChromium = await writeMockExecutable(dir, 'mock-chromium.sh', `echo "Chromium ${REQUIRED_CHROMIUM_VERSION}"`)

    await createMockQaRoot({
      rootDir: qaRoot,
      includeRootPackageJson: false,
      chromiumExecutable: mockChromium,
    })

    setEnv('MEDIAOPS_DATA_DIR', dir)
    setEnv('MEDIAOPS_QA_RUNTIME_DIR', qaRoot)
    setEnv('MEDIAOPS_QA_JAVA', mockJava)
    setEnv('MEDIAOPS_QA_CHROMIUM_EXECUTABLE', undefined)

    const result = await doctorHandler()
    expect(result.success).toBe(true)
    const qa = (result.data as any).qaReadiness
    expect(qa.fullMode).toStartWith('ready:')
    expect(qa.dependencies['@playwright/test'].versionMatched).toBe(true)
    expect(qa.dependencies['@axe-core/playwright'].versionMatched).toBe(true)
    expect(qa.dependencies['vnu-jar'].versionMatched).toBe(true)
    expect(qa.dependencies.java.versionMatched).toBe(true)
    expect(qa.dependencies.java.major).toBe(21)
    expect(qa.dependencies.chromium.versionMatched).toBe(true)
  })

  test('flags DEPENDENCY_NOT_READY on package version mismatch, Java < 17, or missing/drifted Chromium', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mediaops-doctor-mismatch-'))
    tempDirs.push(dir)
    const qaRoot = join(dir, 'qa-runtime')
    await mkdir(qaRoot, { recursive: true, mode: 0o700 })
    await chmod(qaRoot, 0o700)

    const mockJava11 = await writeMockExecutable(dir, 'mock-java11.sh', 'echo \'openjdk version "11.0.22"\' >&2')
    const mockBadChromium = await writeMockExecutable(dir, 'mock-bad-chromium.sh', 'echo "Chromium 148.0.0.1"')

    await createMockQaRoot({
      rootDir: qaRoot,
      playwrightVersion: '1.60.0',
      axeVersion: REQUIRED_AXE_VERSION,
      vnuVersion: '25.0.0',
      chromiumExecutable: mockBadChromium,
    })

    setEnv('MEDIAOPS_DATA_DIR', dir)
    setEnv('MEDIAOPS_QA_RUNTIME_DIR', qaRoot)
    setEnv('MEDIAOPS_QA_JAVA', mockJava11)
    setEnv('MEDIAOPS_QA_CHROMIUM_EXECUTABLE', mockBadChromium)

    const result = await doctorHandler()
    const qa = (result.data as any).qaReadiness
    expect(qa.fullMode).toStartWith('DEPENDENCY_NOT_READY:')
    expect(qa.dependencies['@playwright/test'].versionMatched).toBe(false)
    expect(qa.dependencies['vnu-jar'].versionMatched).toBe(false)
    expect(qa.dependencies.java.versionMatched).toBe(false)
    expect(qa.dependencies.java.major).toBe(11)
    expect(qa.dependencies.chromium.versionMatched).toBe(false)
  })

  test('rejects symlink and group/world-writable external QA runtime roots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mediaops-doctor-sec-'))
    tempDirs.push(dir)
    const realTarget = join(dir, 'real-runtime')
    const linkRoot = join(dir, 'symlink-runtime')
    await mkdir(realTarget, { recursive: true, mode: 0o700 })
    await chmod(realTarget, 0o700)
    await createMockQaRoot({ rootDir: realTarget })
    await symlink(realTarget, linkRoot)

    setEnv('MEDIAOPS_DATA_DIR', dir)
    setEnv('MEDIAOPS_QA_RUNTIME_DIR', linkRoot)
    const symlinkRes = await resolveQaDependency('@playwright/test')
    expect(symlinkRes.installed).toBe(false)
    expect(symlinkRes.rejectedRoots.some((msg) => msg.includes('symlink'))).toBe(true)

    if (process.platform !== 'win32') {
      const writableRoot = join(dir, 'writable-runtime')
      await mkdir(writableRoot, { recursive: true })
      await createMockQaRoot({ rootDir: writableRoot })
      await chmod(writableRoot, 0o777)
      setEnv('MEDIAOPS_QA_RUNTIME_DIR', writableRoot)
      const writableRes = await resolveQaDependency('@playwright/test')
      expect(writableRes.installed).toBe(false)
      expect(writableRes.rejectedRoots.some((msg) => msg.includes('writable'))).toBe(true)
    }
  })

  test('never loads qa-runtime from /tmp fallback when MEDIAOPS_DATA_DIR is unset', async () => {
    setEnv('MEDIAOPS_DATA_DIR', undefined)
    setEnv('MEDIAOPS_QA_RUNTIME_DIR', undefined)
    const dep = await resolveQaDependency('@playwright/test')
    expect(dep.source).not.toBe('data-dir:qa-runtime')
  })
})

describe('MCP tool annotations contract (F5)', () => {
  test('all 39 tools declare accurate boolean annotations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mediaops-annotations-'))
    tempDirs.push(dir)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-install', '--no-env-file', resolve('src/server.ts')],
      cwd: resolve('.'),
      env: { PATH: process.env.PATH ?? '', MEDIAOPS_DATA_DIR: dir },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'annotations-test', version: '1.0.0' })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.length).toBe(39)
      const byName = new Map(tools.map((tool) => [tool.name, tool.annotations as Record<string, boolean> | undefined]))
      for (const tool of tools) {
        const ann = tool.annotations as Record<string, unknown> | undefined
        expect(ann, tool.name).toBeDefined()
        expect(typeof ann?.readOnlyHint, `${tool.name}.readOnlyHint`).toBe('boolean')
        expect(typeof ann?.destructiveHint, `${tool.name}.destructiveHint`).toBe('boolean')
        expect(typeof ann?.idempotentHint, `${tool.name}.idempotentHint`).toBe('boolean')
        expect(typeof ann?.openWorldHint, `${tool.name}.openWorldHint`).toBe('boolean')
      }
      expect(byName.get('mediaops.capabilities')).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(byName.get('mediaops.preview.create')).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(byName.get('mediaops.trends.search')).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })
      expect(byName.get('mediaops.trends.cluster')).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(byName.get('mediaops.research.capture')).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
      expect(byName.get('mediaops.style.form.template')).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(byName.get('mediaops.content.save')).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false })
    } finally {
      await client.close()
    }
  })
})
