import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  generateToneAudio,
  muxAudio,
  probeDurationSec,
  resetFfmpegCacheForTest,
  resolveFfmpegPath,
  resolveFfmpegPathDetailed,
  resolveFfprobePath,
  runFfmpeg,
} from './ffmpeg.ts'
import { EXTERNAL_BINARY_PROBE_TIMEOUT_MS } from './probeTimeout.ts'

const ffmpegAvailable =
  spawnSync(resolveFfmpegPath(), ['-version'], { timeout: EXTERNAL_BINARY_PROBE_TIMEOUT_MS }).status === 0
// Skipping is how this file loses coverage, and a skipped test never turns the
// job red. On CI a missing ffmpeg is a broken image rather than an environment
// difference worth tolerating, so say so loudly instead of covering less in
// silence. Locally (no CI) the skip stands.
if (process.env.CI && !ffmpegAvailable) {
  throw new Error(
    'CI requires a runnable ffmpeg: a failed probe here means lost coverage, not a benign environment difference',
  )
}
const mediaTest = ffmpegAvailable ? test : test.skip

describe('audio mux duration contract', () => {
  mediaTest('keeps video as the duration source for short, long, and absent audio', async () => {
    const root = mkdtempSync(join(tmpdir(), 'crab-audio-contract-'))
    try {
      const video = join(root, 'video.mp4')
      const generated = await runFfmpeg([
        '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=10:d=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video,
      ], { timeoutMs: 30_000 })
      expect(generated.code).toBe(0)
      const videoDuration = await probeDurationSec(video)

      const cases: Array<{ name: string; audio: string | null; duration?: number }> = [
        { name: 'none', audio: null },
        { name: 'short', audio: join(root, 'short.m4a'), duration: 0.25 },
        { name: 'long', audio: join(root, 'long.m4a'), duration: 2 },
      ]
      for (const item of cases) {
        if (item.audio) await generateToneAudio(item.audio, item.duration!)
        const output = join(root, `${item.name}.mp4`)
        await muxAudio(video, item.audio, output)
        expect(Math.abs((await probeDurationSec(output)) - videoDuration)).toBeLessThanOrEqual(0.25)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})

const posixTest = test.skipIf(process.platform === 'win32')

describe('absolute PATH ffmpeg/ffprobe resolution (F2)', () => {
  posixTest('resolves PATH ffmpeg and ffprobe to absolute paths and never writes bare names', () => {
    const root = mkdtempSync(join(tmpdir(), 'crab-ffmpeg-abs-'))
    const envKeys = [
      'HYPERFRAMES_FFMPEG_PATH',
      'CRABCODE_FFMPEG_PATH',
      'WROKCODE_FFMPEG_PATH',
      'FFMPEG_PATH',
      'HYPERFRAMES_FFPROBE_PATH',
      'CRABCODE_FFPROBE_PATH',
      'WROKCODE_FFPROBE_PATH',
      'FFPROBE_PATH',
      'PATH',
    ]
    const saved = envKeys.map((key) => [key, process.env[key]] as const)
    try {
      const fakeFfmpeg = join(root, 'ffmpeg')
      const fakeFfprobe = join(root, 'ffprobe')
      writeFileSync(fakeFfmpeg, '#!/bin/sh\necho "ffmpeg version 7.0-test"\n', { mode: 0o755 })
      writeFileSync(fakeFfprobe, '#!/bin/sh\necho "ffprobe version 7.0-test"\n', { mode: 0o755 })
      chmodSync(fakeFfmpeg, 0o755)
      chmodSync(fakeFfprobe, 0o755)

      for (const key of envKeys) delete process.env[key]
      process.env.HYPERFRAMES_FFMPEG_PATH = fakeFfmpeg
      process.env.PATH = root
      resetFfmpegCacheForTest()

      const detailed = resolveFfmpegPathDetailed()
      expect(detailed.probe?.ok).toBe(true)
      expect(isAbsolute(detailed.path)).toBe(true)
      expect(detailed.path).toBe(fakeFfmpeg)

      // Subsequent resolution after writing HYPERFRAMES_FFMPEG_PATH still hits cache with absolute path
      process.env.HYPERFRAMES_FFMPEG_PATH = detailed.path
      const second = resolveFfmpegPathDetailed()
      expect(second.path).toBe(fakeFfmpeg)
      expect(isAbsolute(second.path)).toBe(true)

      const ffprobePath = resolveFfprobePath()
      expect(isAbsolute(ffprobePath)).toBe(true)
      expect(ffprobePath).toBe(fakeFfprobe)
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      resetFfmpegCacheForTest()
      rmSync(root, { recursive: true, force: true })
    }
  })

  posixTest('resolved ffmpeg from PATH without ffmpeg-static is never a bare command name', () => {
    const detailed = resolveFfmpegPathDetailed()
    if (detailed.probe?.ok) {
      expect(isAbsolute(detailed.path)).toBe(true)
    }
  })
})
