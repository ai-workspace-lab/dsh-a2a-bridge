import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isLoopbackHost, redactSecrets, scrubEnv } from '../lib/security.mjs'

describe('security.mjs — isLoopbackHost', () => {
  it('accepts standard loopback hostnames and addresses', () => {
    for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost', 'LOCALHOST']) {
      assert.equal(isLoopbackHost(host), true, `expected loopback for ${host}`)
    }
  })

  it('rejects non-loopback addresses and empty values', () => {
    for (const host of ['0.0.0.0', '192.168.1.10', '10.0.0.5', '::', 'example.com', '', null, undefined]) {
      assert.equal(isLoopbackHost(host), false, `expected non-loopback for ${String(host)}`)
    }
  })
})

describe('security.mjs — scrubEnv', () => {
  it('preserves safe runtime variables and strips sensitive credentials', () => {
    const mockBaseEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp/test-home',
      USER: 'testuser',
      SHELL: '/bin/zsh',
      LANG: 'en_US.UTF-8',
      TMPDIR: '/tmp',
      VAULT_TOKEN: 'hvs.' + 'fakevaulttoken12345',
      VAULT_SECRET_ID: 'fake-secret-id-12345',
      GITHUB_TOKEN: 'ghp_' + 'fakegithubtoken1234567890',
      GH_TOKEN: 'gho_' + 'fakeghtoken1234567890',
      QMD_PG_URL: 'postgres://qmd_user:' + 'supersecret@127.0.0.1:15432/qmd',
      A2A_BRIDGE_TOKEN: 'fake-a2a-bridge-token',
      BRIDGE_BACKEND_TOKEN: 'fake-backend-token',
      QMD_HTTP_TOKEN: 'fake-qmd-http-token',
      AWS_SECRET_ACCESS_KEY: 'fake-aws-secret-key',
      AWS_SESSION_TOKEN: 'fake-aws-session-token',
      CLOUDFLARE_API_TOKEN: 'fake-cf-token',
      GITEA_TOKEN: 'fake-gitea-token',
      GITLAB_TOKEN: 'fake-gitlab-token',
      ANTIGRAVITY_CSRF_TOKEN: 'fake-csrf-token',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'fake-sidecar-token',
    }

    const scrubbed = scrubEnv(mockBaseEnv)

    assert.equal(scrubbed.PATH, mockBaseEnv.PATH)
    assert.equal(scrubbed.HOME, mockBaseEnv.HOME)
    assert.equal(scrubbed.LANG, mockBaseEnv.LANG)
    assert.equal(scrubbed.TMPDIR, mockBaseEnv.TMPDIR)

    const mustStrip = [
      'VAULT_TOKEN',
      'VAULT_SECRET_ID',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'QMD_PG_URL',
      'A2A_BRIDGE_TOKEN',
      'BRIDGE_BACKEND_TOKEN',
      'QMD_HTTP_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'CLOUDFLARE_API_TOKEN',
      'GITEA_TOKEN',
      'GITLAB_TOKEN',
      'ANTIGRAVITY_CSRF_TOKEN',
      'ANTIGRAVITY_SIDECAR_UI_TOKEN',
    ]
    for (const key of mustStrip) {
      assert.equal(key in scrubbed, false, `expected ${key} to be stripped`)
    }
  })

  it('merges safe extraEnv while still blocking denylisted secrets', () => {
    const scrubbed = scrubEnv(
      { PATH: '/usr/bin', HOME: '/tmp/home', VAULT_TOKEN: 'secret' },
      { NO_COLOR: '1', GITHUB_TOKEN: 'ghp_' + 'shouldnotpass123456' },
    )
    assert.equal(scrubbed.PATH, '/usr/bin')
    assert.equal(scrubbed.NO_COLOR, '1')
    assert.equal('VAULT_TOKEN' in scrubbed, false)
    assert.equal('GITHUB_TOKEN' in scrubbed, false)
  })
})

describe('security.mjs — redactSecrets', () => {
  it('masks Bearer tokens, PostgreSQL DSNs, GitHub/OpenAI/Google tokens, and query secrets', () => {
    const bearerSecret = 'eyJhbGciOiJIUzI1NiJ9.syntheticPayload123456.signature789'
    const pgPass = 'SuperSecretPgPass99'
    const ghOauth = 'gho_' + '1234567890abcdef1234567890abcdef1234'
    const ghPat = 'ghp_' + 'abcdef1234567890abcdef1234567890abcd'
    const skKey = 'sk-' + 'proj1234567890abcdefghijklmnopqrstuvwxyz'
    const gApiKey = 'AIza' + 'SySyntheticKey1234567890abcdefghijk'
    const querySecret = 'my_secret_query_tok_98765'

    const input = [
      `Authorization: Bearer ${bearerSecret}`,
      `db=postgres://dbuser:${pgPass}@127.0.0.1:15432/qmd`,
      `alt=postgresql://admin:${pgPass}@db.internal:5432/app`,
      `gh=${ghOauth} pat=${ghPat}`,
      `openai=${skKey}`,
      `google=${gApiKey}`,
      `url=https://example.local/api?token=${querySecret}&password=${pgPass}`,
    ].join('\n')

    const redacted = redactSecrets(input)

    assert.equal(typeof redacted, 'string')
    assert.equal(redacted.includes(bearerSecret), false, 'Bearer token must be redacted')
    assert.equal(redacted.includes(pgPass), false, 'PostgreSQL password must be redacted')
    assert.equal(redacted.includes(ghOauth), false, 'gho_ token must be redacted')
    assert.equal(redacted.includes(ghPat), false, 'ghp_ token must be redacted')
    assert.equal(redacted.includes(skKey), false, 'sk- token must be redacted')
    assert.equal(redacted.includes(gApiKey), false, 'AIza token must be redacted')
    assert.equal(redacted.includes(querySecret), false, 'query token must be redacted')
  })

  it('preserves clean non-secret text intact', () => {
    const clean = 'Task completed on branch feature/phase1 in 420ms with exitCode=0.'
    assert.equal(redactSecrets(clean), clean)
  })
})
