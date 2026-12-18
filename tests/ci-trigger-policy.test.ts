import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')

function topLevelTriggerLines(workflow: string): string[] {
  const lines = workflow.replace(/\r\n?/g, '\n').split('\n')
  const start = lines.indexOf('on:')
  expect(start).toBeGreaterThanOrEqual(0)

  const triggerLines: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line !== '' && !line.startsWith(' ') && !line.startsWith('\t')) break
    if (line.trim() !== '' && !line.trimStart().startsWith('#')) {
      triggerLines.push(line.trim())
    }
  }
  return triggerLines
}

describe('manual CI trigger policy', () => {
  test('keeps repository CI API-dispatched and free of automatic events', () => {
    const workflow = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
    expect(topLevelTriggerLines(workflow)).toEqual(['workflow_dispatch: {}'])
    expect(workflow).toContain(
      'POST /repos/acosmi/CrabCode-Plugin/actions/workflows/ci.yml/dispatches',
    )
  })

  test('keeps the mirror audit compatible with manually dispatched CI runs', () => {
    const workflow = readFileSync(
      join(root, '.github', 'workflows', 'notify-mirror.yml'),
      'utf8',
    )
    expect(workflow).toContain('actions/workflows/ci.yml/runs?branch=main&per_page=100')
    expect(workflow).not.toContain('actions/workflows/ci.yml/runs?branch=main&event=push')
    expect(workflow).toContain('${{ github.repository }}')
    expect(workflow).toContain('vars.MIRROR_BASE')
    expect(workflow).toContain('vars.MIRROR_PLUGIN_SUBDIR')
  })

  test('keeps publish-to-cn-mirror gated on green main CI, deterministic zip, idempotency, and dual-repo safety (F13/F14)', () => {
    const publish = readFileSync(
      join(root, '.github', 'workflows', 'publish-to-cn-mirror.yml'),
      'utf8',
    )
    expect(topLevelTriggerLines(publish)).toEqual(['workflow_dispatch: {}'])
    expect(publish).toContain('actions: read')
    expect(publish).toContain('actions/workflows/ci.yml/runs?branch=main&per_page=100')
    expect(publish).toContain('SOURCE_DATE_EPOCH')
    expect(publish).toContain('zip -X -y -@')
    expect(publish).toContain('skip_zip_upload')
    expect(publish).toContain('vars.MIRROR_PLUGIN_SUBDIR')
    expect(publish).toContain('marketplace.json.sha256')
  })

  test('pins Python 3.9 CI jobs to ubuntu-24.04 and covers crablaw-cn, active plugins, and dist brand scans (CI-01/F9/F11/F19)', () => {
    const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
    expect(ci).toContain('ubuntu-24.04')
    expect(ci).toContain('crablaw-plugin:')
    expect(ci).toContain('active-plugins:')
    expect(ci).not.toContain('html-video-plugin:')
    expect(ci).not.toContain('plugins/crabcode-html-video')
    expect(ci).toContain('plugins/crabcode-media-ops/dist/server.js')
    expect(ci).toContain('plugins/crabcode-setup/dist/cli.js')
    expect(ci).toContain('plugins/crabcode-office-suite/dist/cli.js')
  })
})
