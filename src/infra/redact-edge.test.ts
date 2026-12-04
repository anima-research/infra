import { describe, it, expect } from 'vitest'
import { redactConfig, redactString, redactValue, isSecretKey, REDACTED } from './redact.js'

describe('redact — recursive edge cases & auth headers', () => {
  it('redacts Authorization Bearer/Basic/Token headers and bare Bearer tokens', () => {
    const header = 'Authorization: Bearer my-relay-secret-token'
    const outHeader = redactString(header)
    expect(outHeader).not.toContain('my-relay-secret-token')
    expect(outHeader).toContain('Authorization: Bearer ')

    const basic = 'Authorization: Basic dXNlcjpzZWNyZXRwYXNz'
    expect(redactString(basic)).not.toContain('dXNlcjpzZWNyZXRwYXNz')

    const bare = 'Bearer dev-bot-secret-999'
    expect(redactString(bare)).not.toContain('dev-bot-secret-999')
    expect(redactString(bare)).toContain(REDACTED)
  })

  it('redacts credentials embedded in connection URLs while keeping ordinary URLs intact', () => {
    const pg = 'postgres://soma_admin:superSecretPass123@db.internal:5432/soma'
    const out = redactString(pg)
    expect(out).not.toContain('superSecretPass123')
    expect(out).toBe(`postgres://soma_admin:${REDACTED}@db.internal:5432/soma`)

    expect(redactString('http://localhost:3100/api/v1')).toBe('http://localhost:3100/api/v1')
    expect(redactString('ws://localhost:8800/bot')).toBe('ws://localhost:8800/bot')
  })

  it('redacts non-prefixed short secrets quoted in multi-line YAML parse errors', () => {
    const yamlErr =
      'Map keys must be unique at line 12, column 3:\n\n' +
      '  api_token: dev-bot-token-42\n' +
      '  ^\n'
    const out = redactString(yamlErr)
    expect(out).not.toContain('dev-bot-token-42')
    expect(out).toContain('Map keys must be unique at line 12')
    expect(out).toContain(REDACTED)
  })

  it('does not false-positive on multi-line system prompts mentioning basic or token', () => {
    const prompt = [
      'You are a helpful research assistant.',
      'The basic principle is clarity and precision.',
      'This token represents the end of a turn.',
    ].join('\n')
    expect(redactString(prompt)).toBe(prompt)
  })

  it('recursively scrubs deeply nested objects, arrays, and fails closed past MAX_DEPTH', () => {
    const nested = {
      name: 'research-bot',
      max_tokens: 4096,
      soma: { enabled: true, url: 'http://localhost:3100', token: 'a'.repeat(64) },
      mcp_servers: [
        {
          name: 'remote',
          args: [
            '--header',
            'Authorization: Bearer relay-live-secret-01',
            '--db',
            'postgres://app:hunter2secret@10.0.0.5/prod',
          ],
          env: {
            CUSTOM_API_KEY: 'custom-unprefixed-secret',
            SAFE_FLAG: 'true',
          },
        },
      ],
    }

    const out = redactConfig(nested)
    const serialized = JSON.stringify(out)

    expect(out.soma).toBe(REDACTED)
    expect(serialized).not.toContain('a'.repeat(32))
    expect(serialized).not.toContain('relay-live-secret-01')
    expect(serialized).not.toContain('hunter2secret')
    expect(serialized).not.toContain('custom-unprefixed-secret')
    expect(serialized).toContain('research-bot')
    expect(serialized).toContain('4096')
    expect(serialized).toContain('SAFE_FLAG')

    // Exceed MAX_DEPTH (32) -> fails closed with REDACTED rather than overflowing stack.
    let deep: Record<string, unknown> = { leaf: 'visible' }
    for (let i = 0; i < 40; i++) {
      deep = { child: deep }
    }
    const redactedDeep = redactConfig(deep)
    let cursor: unknown = redactedDeep
    for (let i = 0; i < 32; i++) {
      cursor = (cursor as Record<string, unknown>).child
    }
    expect(cursor).toBe(REDACTED)
  })

  it('redacts exotic non-config values (functions, symbols) and handles cyclic references', () => {
    const cyclic: Record<string, unknown> = { ok: 1, fn: () => 'secret' }
    cyclic.self = cyclic
    const out = redactValue(cyclic) as Record<string, unknown>
    expect(out.ok).toBe(1)
    expect(out.fn).toBe(REDACTED)
    expect(out.self).toBe('[circular]')
    expect(isSecretKey('authorized_roles')).toBe(false)
    expect(isSecretKey('client_secret')).toBe(true)
  })
})
