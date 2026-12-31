/**
 * Credential discovery, upstream identity headers and in-memory OAuth refresh.
 *
 * WorkBuddy / CodeBuddy desktop and CLI clients store their login as JSON
 * `*.info` files under the platform data directory:
 *   Linux   ~/.local/share/CodeBuddyExtension/Data/Public/auth
 *   macOS   ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth
 *   Windows %LOCALAPPDATA%/CodeBuddyExtension/Data/Public/auth
 * Each file looks like:
 *   { "account": { "uid": "...", "enterpriseId": "..." },
 *     "auth": { "accessToken": "...", "refreshToken": "...", "domain": "www.workbuddy.cn", "expiresAt": 1790000000000 } }
 *
 * This module only reads those files. A refreshed token is kept in process
 * memory and never written back, so the desktop client's own login state is
 * not touched.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ProxyError } from './errors.js'

export const ENDPOINTS = Object.freeze({
  'cn-cli': 'https://copilot.tencent.com',
  'cn-work': 'https://www.workbuddy.cn',
  'intl-cli': 'https://www.codebuddy.ai',
  'intl-work': 'https://www.workbuddy.ai',
})

export const DOMAIN_PROFILES = Object.freeze({
  'www.codebuddy.cn': 'cn-cli',
  'copilot.tencent.com': 'cn-cli',
  'www.workbuddy.cn': 'cn-work',
  'www.codebuddy.ai': 'intl-cli',
  'www.workbuddy.ai': 'intl-work',
})

export const REFRESH_PATH = '/v2/plugin/auth/token/refresh'

/** Platform default auth directory used by WorkBuddy / CodeBuddy. */
export function platformAuthDir() {
  const home = homedir()
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }
  const xdg = process.env.XDG_DATA_HOME || join(home, '.local', 'share')
  return join(xdg, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
}

function toHost(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** Decode JWT payload without verifying it; used only as a routing hint. */
export function jwtClaims(token) {
  if (typeof token !== 'string' || token.split('.').length !== 3) return {}
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

/** Decide which product profile a credential belongs to. */
export function profileForCredential(domain, accessToken) {
  const claims = jwtClaims(accessToken)
  const hosts = [toHost(domain), toHost(claims.iss)].filter(Boolean)
  const profiles = new Set(hosts.map((h) => DOMAIN_PROFILES[h]).filter(Boolean))
  if (profiles.size === 1) return [...profiles][0]
  if (profiles.size > 1) {
    throw new ProxyError(500, 'credential_conflict', `Conflicting credential sites in domain/JWT issuer: ${hosts.join(', ')}`)
  }
  return 'cn-cli'
}

export function domainForCredential(domain, accessToken) {
  const claims = jwtClaims(accessToken)
  return toHost(domain) || toHost(claims.iss) || 'www.codebuddy.cn'
}

export function endpointForCredential(domain, accessToken, override = '') {
  if (override) return override.replace(/\/+$/, '')
  return ENDPOINTS[profileForCredential(domain, accessToken)]
}

function normalizeExpiresAt(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
}

function jwtExpiresAt(token) {
  const exp = Number(jwtClaims(token).exp)
  return Number.isFinite(exp) && exp > 0 ? Math.round(exp * 1000) : 0
}

/** Parse the JSON content of a WorkBuddy / CodeBuddy `.info` credential file. */
export function parseCredentialData(data) {
  if (!data || typeof data !== 'object') return null
  const auth = data.auth && typeof data.auth === 'object' ? data.auth : data
  const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken.trim() : ''
  if (!accessToken) return null
  const account = data.account && typeof data.account === 'object' ? data.account : {}
  const claims = jwtClaims(accessToken)
  const domain = domainForCredential(auth.domain || claims.iss, accessToken)
  const enterpriseId = String(account.enterpriseId || account.enterprise_id || '').trim()
  const uuid = String(account.uid || account.uin || claims.uid || claims.uin || '').trim()
  return {
    accessToken,
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
    expiresAt: normalizeExpiresAt(auth.expiresAt || auth.expires_at) || jwtExpiresAt(accessToken),
    domain,
    uid: uuid,
    enterpriseId,
    accountType: String(account.type || '').trim(),
    idSource: String(account.idSource || account.id_source || claims.id_source || '').trim(),
    authMethod: String(auth.method || claims.token_source || '').trim(),
  }
}

function readCredentialFile(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  try {
    return parseCredentialData(JSON.parse(raw))
  } catch {
    return null
  }
}

function listInfoFiles(dir) {
  try {
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.info'))
      .sort()
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

function fileSignature(files) {
  return files
    .map((file) => {
      try {
        const st = statSync(file)
        return `${file}:${st.mtimeMs}:${st.size}`
      } catch {
        return `${file}:missing`
      }
    })
    .join('|')
}

/** Build the upstream request headers for a credential, mirroring the official clients. */
export function buildUpstreamHeaders(credential, cfg, { conversationId = '' } = {}) {
  const profile = profileForCredential(credential.domain, credential.accessToken)
  const endpoint = cfg.upstreamEndpoint || ENDPOINTS[profile]
  const isCli = profile.endsWith('-cli')
  const isEnterprise = Boolean(credential.enterpriseId) || ['ultimate', 'exclusive'].includes(credential.accountType.toLowerCase())
  const cliVersion = cfg.client.cliVersion
  const wbVersion = cfg.client.workbuddyVersion

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    'X-User-Id': String(credential.uid || ''),
    'X-Enterprise-Id': credential.enterpriseId || '',
    'X-Tenant-Id': credential.enterpriseId || '',
    'X-Domain': credential.domain,
    'X-Product': 'SaaS',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Private-Data': isCli ? (profile === 'cn-cli' && isEnterprise ? 'true' : 'false') : 'true',
    'X-CodeBuddy-Request': '1',
    'x-stainless-arch': 'x64',
    'x-stainless-lang': 'js',
    'x-stainless-os': process.platform === 'darwin' ? 'MacOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
    'x-stainless-package-version': isCli ? '7.39.0' : '6.25.0',
    'x-stainless-retry-count': '0',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': process.version,
  }

  if (isCli) {
    headers['User-Agent'] = `CLI/${cliVersion} CodeBuddy/${cliVersion}`
    headers['X-IDE-Type'] = 'CLI'
    headers['X-IDE-Name'] = 'CLI'
    headers['X-IDE-Version'] = cliVersion
    headers['X-Agent-Runtime'] = 'other'
  } else {
    headers['User-Agent'] = `WorkBuddy/${wbVersion} WorkBuddy/${wbVersion} CLI/${cliVersion}`
    headers['X-IDE-Type'] = 'WorkBuddy'
    headers['X-IDE-Name'] = 'WorkBuddy'
    headers['X-IDE-Version'] = wbVersion
    if (profile === 'intl-work') headers['X-Agent-Runtime'] = 'local-agent'
  }

  if (credential.idSource) headers['X-Id-Source'] = credential.idSource
  if (credential.authMethod) headers['X-Auth-Method'] = credential.authMethod
  if (credential.uid && (credential.enterpriseId || credential.idSource || credential.authMethod)) {
    const userinfo = { uin: String(credential.uid) }
    if (credential.enterpriseId) userinfo.owner_uin = credential.enterpriseId
    if (credential.idSource) userinfo.id_source = credential.idSource
    if (credential.authMethod) userinfo.token_source = credential.authMethod
    headers['X-Userinfo'] = Buffer.from(JSON.stringify(userinfo), 'utf8').toString('base64')
  }

  if (conversationId) headers['X-Conversation-ID'] = conversationId

  return { headers, profile, endpoint }
}

function computeExpiresAt(data, previous = 0) {
  const now = Date.now()
  let expiresAt = normalizeExpiresAt(data.expiresAt ?? data.expires_at)
  if (!expiresAt) {
    const expiresIn = Number(data.expiresIn ?? data.expires_in)
    if (Number.isFinite(expiresIn) && expiresIn > 0) expiresAt = now + Math.round(expiresIn * 1000)
  }
  if (!expiresAt && previous) expiresAt = previous
  return expiresAt || 0
}

/**
 * Resolves the active WorkBuddy credential for each request.
 * Reloads the `.info` file when it changes on disk, and refreshes an expired
 * access token in memory when a refresh token is available.
 */
export class CredentialManager {
  constructor(cfg, log = () => {}) {
    this.cfg = cfg
    this.log = log
    this._cached = null
    this._signature = ''
    this._refreshPromise = null
    this._refreshed = null
  }

  _candidateFiles() {
    const { credentialFile, credentialDirs } = this.cfg
    const files = []
    if (credentialFile) {
      const abs = resolve(credentialFile)
      try {
        const st = statSync(abs)
        if (st.isDirectory()) files.push(...listInfoFiles(abs))
        else if (/\.info$/i.test(abs)) files.push(abs)
      } catch {
        /* missing explicit file is reported later as missing credential */
      }
    }
    for (const dir of credentialDirs) files.push(...listInfoFiles(resolve(dir)))
    files.push(...listInfoFiles(platformAuthDir()))
    return [...new Set(files)]
  }

  _loadFromDisk() {
    if (this.cfg.accessToken) {
      const accessToken = this.cfg.accessToken
      const domain = domainForCredential(this.cfg.domain, accessToken)
      return {
        accessToken,
        refreshToken: this.cfg.refreshToken,
        expiresAt: jwtExpiresAt(accessToken),
        domain,
        uid: this.cfg.accountUid,
        enterpriseId: '',
        accountType: '',
        idSource: '',
        authMethod: '',
        source: 'config',
      }
    }
    const files = this._candidateFiles()
    const signature = fileSignature(files)
    if (signature === this._signature && this._cached) return this._cached
    this._signature = signature
    this._cached = null
    this._refreshed = null
    const parsed = []
    for (const file of files) {
      const cred = readCredentialFile(file)
      if (cred) parsed.push({ ...cred, source: file })
    }
    if (parsed.length === 0) return null
    const chosen = (this.cfg.accountUid && parsed.find((c) => c.uid === this.cfg.accountUid)) || parsed[0]
    this._cached = chosen
    this.log(`credential loaded from ${chosen.source} (domain=${chosen.domain}, uid=${chosen.uid || 'unknown'})`)
    return chosen
  }

  _current() {
    const disk = this._loadFromDisk()
    if (!disk) return null
    if (this._refreshed && this._signature === this._refreshed.signature) {
      return { ...disk, ...this._refreshed.patch }
    }
    return disk
  }

  _needsRefresh(cred) {
    if (!cred.expiresAt || !cred.refreshToken || !this.cfg.autoRefresh) return false
    return Date.now() >= cred.expiresAt - this.cfg.refreshMarginMs
  }

  async _refresh(cred) {
    const { headers, endpoint } = buildUpstreamHeaders(cred, this.cfg)
    const profile = profileForCredential(cred.domain, cred.accessToken)
    headers['X-Refresh-Token'] = cred.refreshToken
    headers['X-Auth-Refresh-Source'] = 'plugin'
    if (profile === 'cn-work') {
      headers.Accept = 'application/json, text/plain, */*'
      headers['X-Request-ID'] = randomUUID().replace(/-/g, '')
      delete headers['X-CodeBuddy-Request']
    }
    const url = `${endpoint}${REFRESH_PATH}`
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`token refresh returned non-JSON (HTTP ${res.status})`)
    }
    const payload = data?.data
    if (!res.ok || data?.code !== 0 || !payload || typeof payload.accessToken !== 'string' || !payload.accessToken) {
      const msg = data?.msg || data?.message || `HTTP ${res.status}`
      throw new Error(`token refresh rejected: ${msg}`)
    }
    const patch = {
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken || cred.refreshToken,
      expiresAt: computeExpiresAt(payload, cred.expiresAt),
    }
    this._refreshed = { signature: this._signature, patch }
    this.log(`access token refreshed in memory (expires ${patch.expiresAt ? new Date(patch.expiresAt).toISOString() : 'unknown'})`)
    return patch
  }

  /** Return the current credential, refreshing it first when needed. */
  async get() {
    const cred = this._current()
    if (!cred) {
      throw new ProxyError(
        503,
        'workbuddy_credential_missing',
        'No WorkBuddy / CodeBuddy credential found. Log in with the WorkBuddy desktop app or CodeBuddy CLI first, ' +
          `or set config.accessToken. Looked for *.info under ${platformAuthDir()}` +
          (this.cfg.credentialFile ? ` and ${this.cfg.credentialFile}` : '') +
          '.',
      )
    }
    if (!this._needsRefresh(cred)) return cred
    if (!this._refreshPromise) {
      this._refreshPromise = this._refresh(cred)
        .catch((err) => {
          this.log(err.message)
          return null
        })
        .finally(() => {
          this._refreshPromise = null
        })
    }
    await this._refreshPromise
    return this._current() || cred
  }

  /** Non-secret credential status for /health. */
  async status() {
    try {
      const cred = await this.get()
      return {
        available: true,
        source: cred.source === 'config' ? 'config' : 'file',
        domain: cred.domain,
        profile: profileForCredential(cred.domain, cred.accessToken),
        uid: cred.uid || null,
        expiresAt: cred.expiresAt || null,
        expired: Boolean(cred.expiresAt && Date.now() >= cred.expiresAt),
        refreshable: Boolean(cred.refreshToken),
      }
    } catch (err) {
      return { available: false, reason: err instanceof Error ? err.message : String(err) }
    }
  }
}
