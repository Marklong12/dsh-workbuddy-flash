/**
 * Plugin configuration: defaults, normalization and validation helpers.
 * No external dependencies so the plugin works in any DSH profile without
 * pulling extra packages into the profile closure.
 */

export const PLUGIN_NAME = 'dsh-workbuddy-flash'
export const PLUGIN_VERSION = '0.1.0'

export const DEFAULT_CONFIG = Object.freeze({
  /** Bind address. Keep loopback unless you front it with TLS / auth. */
  host: '127.0.0.1',
  /** Listen port. Use 0 for an ephemeral port (the actual port is logged). */
  port: 8787,
  /** Downstream API key. When empty the proxy is unauthenticated (loopback only). */
  apiKey: '',
  /** Model returned by /v1/models and used when the client omits `model`. */
  model: 'deepseek-v4.1-flash',
  /** Alias -> upstream model id. */
  modelAliases: {
    'deepseek-flash': 'deepseek-v4.1-flash',
    'deepseek-flash-latest': 'deepseek-v4.1-flash',
    'flash': 'deepseek-v4.1-flash',
  },
  /** Extra model ids advertised by /v1/models (pass-through to upstream). */
  extraModels: [],
  /** Force the upstream base URL (default: derived from credential domain). */
  upstreamEndpoint: '',
  /** Static bearer token. When empty, credentials are read from WorkBuddy/CodeBuddy login files. */
  accessToken: '',
  /** Static refresh token (optional, only used with `accessToken`). */
  refreshToken: '',
  /** Static credential domain, e.g. www.workbuddy.cn / copilot.tencent.com / www.codebuddy.ai. */
  domain: '',
  /** Explicit .info credential file or directory. Default: auto-scan the platform auth directory. */
  credentialFile: '',
  /** Additional credential directories to scan. */
  credentialDirs: [],
  /** Pick this account uid when several credential files exist. */
  accountUid: '',
  /** Refresh an expired access token in memory (never writes the credential file). */
  autoRefresh: true,
  /** Refresh this many ms before `expiresAt`. */
  refreshMarginMs: 120_000,
  /** Abort an upstream chat request after this many ms. */
  requestTimeoutMs: 600_000,
  /** Max accepted request body size in bytes. */
  maxBodyBytes: 50 * 1024 * 1024,
  /** CORS `Access-Control-Allow-Origin` value. Empty disables CORS headers. */
  cors: '',
  /** Log every proxied request (never logs tokens or prompt content). */
  verbose: false,
  /** Identity headers sent upstream. Update if WorkBuddy rejects an old client version. */
  client: {
    cliVersion: '2.191.1',
    workbuddyVersion: '5.13.1',
  },
})

const ALIAS_KEYS = ['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'flash']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveInt(value, fallback, { allowZero = false } = {}) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < 0 || (!allowZero && i === 0)) return fallback
  return i
}

function normalizeOrigin(value) {
  const s = String(value ?? '').trim()
  if (!s) return ''
  if (s === '*') return '*'
  try {
    return new URL(s).origin
  } catch {
    return ''
  }
}

/** Normalize user-supplied config (patch layer / standalone JSON) into a complete config object. */
export function normalizeConfig(raw) {
  const input = isPlainObject(raw) ? raw : {}
  const cfg = { ...DEFAULT_CONFIG, ...input }

  cfg.host = String(cfg.host || DEFAULT_CONFIG.host).trim() || DEFAULT_CONFIG.host
  cfg.port = positiveInt(cfg.port, DEFAULT_CONFIG.port, { allowZero: true })
  if (cfg.port > 65535) cfg.port = DEFAULT_CONFIG.port
  cfg.apiKey = String(cfg.apiKey ?? '').trim()
  cfg.model = String(cfg.model || DEFAULT_CONFIG.model).trim()
  cfg.extraModels = Array.isArray(cfg.extraModels)
    ? cfg.extraModels.map((m) => String(m || '').trim()).filter(Boolean)
    : []
  cfg.modelAliases = isPlainObject(cfg.modelAliases)
    ? { ...cfg.modelAliases }
    : { ...DEFAULT_CONFIG.modelAliases }
  for (const key of ALIAS_KEYS) {
    if (cfg.modelAliases[key] === undefined) cfg.modelAliases[key] = cfg.model
  }
  cfg.upstreamEndpoint = String(cfg.upstreamEndpoint || '').trim().replace(/\/+$/, '')
  if (cfg.upstreamEndpoint && !/^https?:\/\//i.test(cfg.upstreamEndpoint)) {
    throw new Error(`invalid upstreamEndpoint: ${cfg.upstreamEndpoint}`)
  }
  cfg.accessToken = String(cfg.accessToken || process.env.WORKBUDDY_ACCESS_TOKEN || '').trim()
  cfg.refreshToken = String(cfg.refreshToken || process.env.WORKBUDDY_REFRESH_TOKEN || '').trim()
  cfg.domain = String(cfg.domain || process.env.WORKBUDDY_DOMAIN || '').trim()
  cfg.credentialFile = String(cfg.credentialFile || '').trim()
  cfg.credentialDirs = Array.isArray(cfg.credentialDirs)
    ? cfg.credentialDirs.map((d) => String(d || '').trim()).filter(Boolean)
    : []
  cfg.accountUid = String(cfg.accountUid || process.env.WORKBUDDY_UID || '').trim()
  cfg.autoRefresh = cfg.autoRefresh !== false
  cfg.refreshMarginMs = positiveInt(cfg.refreshMarginMs, DEFAULT_CONFIG.refreshMarginMs, { allowZero: true })
  cfg.requestTimeoutMs = positiveInt(cfg.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs)
  cfg.maxBodyBytes = positiveInt(cfg.maxBodyBytes, DEFAULT_CONFIG.maxBodyBytes)
  cfg.cors = normalizeOrigin(cfg.cors)
  cfg.verbose = cfg.verbose === true
  cfg.client = {
    ...DEFAULT_CONFIG.client,
    ...(isPlainObject(cfg.client) ? cfg.client : {}),
  }
  cfg.client.cliVersion = String(cfg.client.cliVersion || DEFAULT_CONFIG.client.cliVersion)
  cfg.client.workbuddyVersion = String(cfg.client.workbuddyVersion || DEFAULT_CONFIG.client.workbuddyVersion)
  return cfg
}

/** Resolve a client-requested model name to the upstream model id. */
export function resolveUpstreamModel(cfg, requested) {
  const name = String(requested || '').trim()
  if (!name) return cfg.model
  if (cfg.modelAliases[name]) return String(cfg.modelAliases[name])
  return name
}
