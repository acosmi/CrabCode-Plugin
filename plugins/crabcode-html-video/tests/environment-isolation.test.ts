import { describe, expect, test } from 'bun:test'
import {
  SIDECAR_ENVIRONMENT_MARKER,
  isAllowedSidecarEnvironmentName,
  sanitizeSidecarEnvironment,
  unexpectedCredentialEnvironmentNames,
  unexpectedSidecarEnvironmentNames,
} from '../src/environmentIsolation.ts'

describe('sidecar environment isolation', () => {
  test('rebuilds the environment from the allowlist and keeps only exact worker tokens', () => {
    const environment: Record<string, string | undefined> = {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      LC_MESSAGES: 'zh_CN.UTF-8',
      CRABCODE_PLUGIN_ROOT: '/plugin',
      CRABCODE_PLUGIN_UPSTREAM_CRED: 'opaque-secret',
      OPAQUE_VALUE: 'opaque-secret',
      CRABCODE_HTML_VIDEO_RENDER_MODE: 'remote',
      HTML_VIDEO_WORKER_TOKEN: 'worker-secret',
      VENDOR_API_KEY: 'vendor-secret',
      MODEL_PROVIDER_API_KEY: 'model-secret',
      AWS_ACCESS_KEY_ID: 'cloud-secret',
      AWS_SECRET_ACCESS_KEY: 'cloud-secret',
      CRABCODE_PLUGIN_VENDOR_API_KEY: 'must-not-bypass-prefix',
      CRABCODE_PLUGIN_MODEL_VENDOR_KEY: 'must-not-bypass-prefix',
      CRABCODE_PLUGIN_SESSION_TOKEN: 'must-not-bypass-prefix',
      NODE_OPTIONS: '--require=/tmp/host-code.js',
      HTTPS_PROXY: 'https://user:password@example.invalid',
      [SIDECAR_ENVIRONMENT_MARKER]: 'spoofed',
    }

    sanitizeSidecarEnvironment(environment)

    expect(environment).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      LC_MESSAGES: 'zh_CN.UTF-8',
      CRABCODE_PLUGIN_ROOT: '/plugin',
      CRABCODE_HTML_VIDEO_RENDER_MODE: 'remote',
      HTML_VIDEO_WORKER_TOKEN: 'worker-secret',
      [SIDECAR_ENVIRONMENT_MARKER]: '1',
    })
    expect(unexpectedCredentialEnvironmentNames(environment)).toEqual([])
    expect(unexpectedSidecarEnvironmentNames(environment)).toEqual([])
  })

  test('credential exceptions are exact names, never arbitrary prefixes', () => {
    expect(isAllowedSidecarEnvironmentName('CRABCODE_HTML_VIDEO_PRODUCER_TOKEN')).toBe(true)
    expect(isAllowedSidecarEnvironmentName('HTML_VIDEO_WORKER_TOKEN')).toBe(true)
    expect(isAllowedSidecarEnvironmentName('HYPERFRAMES_BROWSER_PATH')).toBe(true)
    expect(isAllowedSidecarEnvironmentName('HYPERFRAMES_VENDOR_API_KEY')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('CRABCODE_PLUGIN_MODEL_VENDOR_API_KEY')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('CRABCODE_PLUGIN_MODEL_VENDOR_KEY')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('CRABCODE_PLUGIN_UPSTREAM_CRED')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('OPAQUE_VALUE')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('SOME_OTHER_WORKER_TOKEN')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('WROKCODE_HTML_VIDEO_PRODUCER_TOKEN')).toBe(true)
    expect(isAllowedSidecarEnvironmentName('WROKCODE_HTML_VIDEO_WORKER_TOKEN')).toBe(true)
    expect(isAllowedSidecarEnvironmentName('WROKCODE_API_KEY')).toBe(false)
    expect(isAllowedSidecarEnvironmentName('WROKCODE_SECRET_TOKEN')).toBe(false)
  })

  test('preserves credential-free proxy vars, Windows mixed-case runtime vars, and WROKCODE_* config vars (F8/F13/F15)', () => {
    const environment: Record<string, string | undefined> = {
      Path: 'C:\\Windows\\System32',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LocalAppData: 'C:\\Users\\demo\\AppData\\Local',
      http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://proxy.corp.example:8080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      no_proxy: 'localhost,127.0.0.1',
      CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER: '1',
      WROKCODE_PLUGIN_ROOT: '/wrok/plugin',
      WROKCODE_PLUGIN_DATA: '/wrok/data',
      WROKCODE_HTML_VIDEO_PRODUCER_URL: 'https://render.example.com:8443',
      WROKCODE_HTML_VIDEO_PRODUCER_TOKEN: 'wrok-worker-secret',
      WROKCODE_API_KEY: 'must-be-stripped',
      HTTP_PROXY: 'http://user:pass@proxy.corp.example:8080',
    }

    sanitizeSidecarEnvironment(environment)

    expect(environment).toEqual({
      Path: 'C:\\Windows\\System32',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LocalAppData: 'C:\\Users\\demo\\AppData\\Local',
      http_proxy: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://proxy.corp.example:8080',
      ALL_PROXY: 'socks5://127.0.0.1:1080',
      no_proxy: 'localhost,127.0.0.1',
      CRABCODE_HTML_VIDEO_ALLOW_PRIVATE_PRODUCER: '1',
      WROKCODE_PLUGIN_ROOT: '/wrok/plugin',
      WROKCODE_PLUGIN_DATA: '/wrok/data',
      WROKCODE_HTML_VIDEO_PRODUCER_URL: 'https://render.example.com:8443',
      WROKCODE_HTML_VIDEO_PRODUCER_TOKEN: 'wrok-worker-secret',
      [SIDECAR_ENVIRONMENT_MARKER]: '1',
    })
    expect(unexpectedCredentialEnvironmentNames(environment)).toEqual([])
    expect(unexpectedSidecarEnvironmentNames(environment)).toEqual([])
  })
})
