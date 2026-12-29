import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAuthCache, resolvePaths, saveAuthCache } from './ledger.mjs';

const PKG_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;
const AUTH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const VALID_HOSTNAME_RE = /^[A-Za-z0-9.-]+(?::\d+)?$/;
const invalidated401EnvTokens = new Set();

function isExecutable(filePath, platform = process.platform) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveGhBinary(env = process.env, platform = process.platform) {
  if (env.STARBACK_GH_BIN) {
    if (env.STARBACK_GH_BIN === 'none') return null;
    return isExecutable(env.STARBACK_GH_BIN, platform) ? env.STARBACK_GH_BIN : null;
  }

  const exeNames = platform === 'win32' ? ['gh.exe', 'gh.cmd'] : ['gh'];
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const exeName of exeNames) {
      const candidate = path.join(dir, exeName);
      if (isExecutable(candidate, platform)) return candidate;
    }
  }

  const homeDir =
    platform === 'win32'
      ? env.USERPROFILE || os.homedir()
      : env.HOME || env.USERPROFILE || os.homedir();

  const fallbacks =
    platform === 'win32'
      ? [
          path.join(homeDir, '.local', 'bin', 'gh.exe'),
          env.ProgramFiles ? path.join(env.ProgramFiles, 'GitHub CLI', 'gh.exe') : null,
          'C:\\Program Files\\GitHub CLI\\gh.exe'
        ].filter(Boolean)
      : [
          path.join(homeDir, '.local', 'bin', 'gh'),
          '/opt/homebrew/bin/gh',
          '/usr/local/bin/gh',
          '/usr/bin/gh'
        ];

  for (const candidate of fallbacks) {
    if (isExecutable(candidate, platform)) return candidate;
  }
  return null;
}

export function resolveGithubHostname(env = process.env) {
  const raw = String(env.STARBACK_GITHUB_HOSTNAME || 'github.com').trim() || 'github.com';
  if (!VALID_HOSTNAME_RE.test(raw)) {
    return 'github.com';
  }
  return raw;
}

export function classifyFailureDetail(text) {
  const lower = String(text || '').toLowerCase();

  // 1. Non-existent repository / 404
  if (
    lower.includes('http 404') ||
    lower.includes('"status": "404"') ||
    lower.includes('"status":"404"') ||
    lower.includes('not found (http 404)') ||
    /\b404\s+not\s+found\b/.test(lower)
  ) {
    return { kind: 'not_found', authHint: null };
  }

  // 2. Primary or secondary rate limit / abuse detection (must precede HTTP 403 check!)
  if (
    lower.includes('http 429') ||
    lower.includes('rate limit') ||
    lower.includes('secondary rate limit') ||
    lower.includes('abuse detection') ||
    lower.includes('too many requests')
  ) {
    return { kind: 'rate_limited', authHint: null };
  }

  // 3. True HTTP 403 permission/scope denial (must precede "authentication" substring check
  // because GitHub 403 JSON includes documentation_url "...#authentication"!)
  if (
    lower.includes('http 403') ||
    lower.includes('"status": "403"') ||
    lower.includes('"status":"403"') ||
    lower.includes('resource not accessible') ||
    lower.includes('forbidden (http 403)')
  ) {
    return { kind: 'forbidden', authHint: null };
  }

  // 4. Unauthenticated gh CLI vs invalid/expired credentials (401)
  if (
    lower.includes('gh auth login') ||
    lower.includes('not logged into any github hosts') ||
    lower.includes('no oauth token')
  ) {
    return { kind: 'unavailable', authHint: 'not_logged_in' };
  }

  if (
    lower.includes('http 401') ||
    lower.includes('"status": "401"') ||
    lower.includes('"status":"401"') ||
    lower.includes('bad credentials') ||
    lower.includes('requires authentication') ||
    lower.includes('authentication')
  ) {
    return { kind: 'unavailable', authHint: 'bad_credentials' };
  }

  return { kind: 'unavailable', authHint: null };
}

export function classifyFailureText(text) {
  return classifyFailureDetail(text).kind;
}

function spawnGhProcess(ghBin, ghArgs, env) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(ghBin)) {
    const comspec = env.ComSpec || process.env.ComSpec || 'cmd.exe';
    const quoted = [ghBin, ...ghArgs]
      .map((arg) => `"${String(arg).replaceAll('"', '""')}"`)
      .join(' ');
    return spawnSync(comspec, ['/d', '/s', '/c', `"${quoted}"`], {
      encoding: 'utf8',
      env,
      timeout: 15000,
      windowsVerbatimArguments: true
    });
  }

  return spawnSync(ghBin, ghArgs, {
    encoding: 'utf8',
    env,
    timeout: 15000
  });
}

function callViaGh(ghBin, method, endpoint, env) {
  const hostname = resolveGithubHostname(env);
  const ghArgs = [
    'api',
    '--hostname',
    hostname,
    '-X',
    method,
    '-H',
    'Accept: application/vnd.github+json',
    '-H',
    'X-GitHub-Api-Version: 2022-11-28',
    endpoint
  ];

  const res = spawnGhProcess(ghBin, ghArgs, env);

  if (res.error) {
    return {
      ok: false,
      kind: 'unavailable',
      authHint: null,
      message: res.error.message
    };
  }

  if (res.status === 0) {
    return {
      ok: true,
      via: 'gh',
      stdout: res.stdout || ''
    };
  }

  const detail = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
  const { kind, authHint } = classifyFailureDetail(detail);
  return {
    ok: false,
    kind,
    authHint,
    message: detail || `gh exited with status ${res.status}`
  };
}

async function callViaToken(token, method, endpoint, env) {
  const baseUrl = (env.STARBACK_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const url = `${baseUrl}${endpoint}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': `starback-cli/${PKG_VERSION}`,
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (method === 'PUT') {
    headers['Content-Length'] = '0';
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    return {
      ok: false,
      kind: 'unavailable',
      authHint: null,
      message: err.message
    };
  }

  const bodyText = await response.text();
  if (response.ok) {
    return {
      ok: true,
      via: 'token',
      stdout: bodyText
    };
  }
  if (response.status === 404) {
    return {
      ok: false,
      kind: 'not_found',
      authHint: null,
      message: `HTTP 404: ${endpoint} not found`
    };
  }
  if (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' ||
        /rate limit|secondary rate limit|abuse detection/i.test(bodyText)))
  ) {
    return {
      ok: false,
      kind: 'rate_limited',
      authHint: null,
      message: `HTTP ${response.status}: GitHub API rate limit exceeded (${bodyText.slice(0, 160)})`
    };
  }
  if (response.status === 401) {
    return {
      ok: false,
      kind: 'unavailable',
      authHint: 'bad_credentials',
      message: 'HTTP 401: Invalid or expired GITHUB_TOKEN'
    };
  }
  if (response.status === 403) {
    return {
      ok: false,
      kind: 'forbidden',
      authHint: null,
      message: `HTTP 403: Token lacks permission for ${endpoint} (${bodyText.slice(0, 160)})`
    };
  }
  return {
    ok: false,
    kind: 'unavailable',
    authHint: null,
    message: `HTTP ${response.status}: ${bodyText.slice(0, 160)}`
  };
}

async function requestGitHub(method, endpoint, env = process.env) {
  const ghBin = resolveGhBinary(env);
  const rawEnvToken = env.GITHUB_TOKEN || env.GH_TOKEN || null;
  const tokenFallbackEnabled = env.STARBACK_DISABLE_TOKEN_FALLBACK !== '1';
  const token = tokenFallbackEnabled ? rawEnvToken : null;

  // When a custom GitHub API base URL is explicitly configured with a token,
  // route directly via fetch so custom/mock endpoints are respected even if `gh` is installed.
  if (env.STARBACK_GITHUB_API_URL && token) {
    return callViaToken(token, method, endpoint, env);
  }

  if (ghBin) {
    // Strip ambient GITHUB_TOKEN / GH_TOKEN when token fallback is explicitly disabled
    // or when that exact token already failed 401 while native `gh` keyring succeeded in this run.
    const bypassKnown401Token =
      Boolean(rawEnvToken) && invalidated401EnvTokens.has(rawEnvToken);
    let ghEnv = env;
    if ((!tokenFallbackEnabled || bypassKnown401Token) && rawEnvToken) {
      ghEnv = { ...env };
      delete ghEnv.GITHUB_TOKEN;
      delete ghEnv.GH_TOKEN;
    }

    const ghResult = callViaGh(ghBin, method, endpoint, ghEnv);
    if (
      ghResult.ok ||
      ghResult.kind === 'not_found' ||
      ghResult.kind === 'rate_limited'
    ) {
      return ghResult;
    }

    // If an exported GITHUB_TOKEN / GH_TOKEN in the environment is expired (401)
    // or lacks starring scope (403), strip it and retry once with native `gh` keyring.
    if (
      tokenFallbackEnabled &&
      rawEnvToken &&
      !bypassKnown401Token &&
      (ghResult.kind === 'forbidden' || ghResult.authHint === 'bad_credentials')
    ) {
      const strippedEnv = { ...env };
      delete strippedEnv.GITHUB_TOKEN;
      delete strippedEnv.GH_TOKEN;
      const retryResult = callViaGh(ghBin, method, endpoint, strippedEnv);
      if (
        retryResult.ok ||
        retryResult.kind === 'not_found' ||
        retryResult.kind === 'rate_limited'
      ) {
        if (ghResult.authHint === 'bad_credentials') {
          invalidated401EnvTokens.add(rawEnvToken);
        }
        return retryResult;
      }
      if (ghResult.kind === 'forbidden' && retryResult.authHint === 'not_logged_in') {
        return ghResult;
      }
      return retryResult;
    }

    if (ghResult.kind === 'forbidden') {
      return ghResult;
    }

    if (token && ghResult.authHint !== 'bad_credentials') {
      return callViaToken(token, method, endpoint, env);
    }
    return ghResult;
  }

  if (token) {
    return callViaToken(token, method, endpoint, env);
  }

  return {
    ok: false,
    kind: 'unavailable',
    authHint: 'not_logged_in',
    message: 'Neither authenticated "gh" CLI nor GITHUB_TOKEN was found.'
  };
}

export async function inspectRepository(fullName, env = process.env) {
  const res = await requestGitHub('GET', `/repos/${fullName}`, env);
  if (!res.ok) {
    return {
      ok: false,
      kind: res.kind,
      message: res.message
    };
  }

  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    return {
      ok: false,
      kind: 'unavailable',
      message: 'Failed to parse repository metadata from GitHub API.'
    };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      kind: 'unavailable',
      message: 'Unexpected repository metadata payload from GitHub API.'
    };
  }

  const isPrivate =
    data.private !== false ||
    (typeof data.visibility === 'string' && data.visibility !== 'public');
  const canonicalFullName =
    typeof data.full_name === 'string' && data.full_name.includes('/')
      ? data.full_name.trim()
      : fullName;

  return {
    ok: true,
    via: res.via,
    fullName: canonicalFullName,
    isPrivate,
    visibility: typeof data.visibility === 'string' ? data.visibility : isPrivate ? 'private' : 'public'
  };
}

export async function isRepositoryStarred(fullName, env = process.env) {
  const res = await requestGitHub('GET', `/user/starred/${fullName}`, env);
  if (res.ok) {
    return { ok: true, starred: true, via: res.via };
  }
  if (res.kind === 'not_found') {
    return { ok: true, starred: false };
  }
  return {
    ok: false,
    kind: res.kind,
    message: res.message
  };
}

export async function starRepository(fullName, env = process.env) {
  return requestGitHub('PUT', `/user/starred/${fullName}`, env);
}

export async function unstarRepository(fullName, env = process.env) {
  return requestGitHub('DELETE', `/user/starred/${fullName}`, env);
}

function statSignature(filePath) {
  if (!filePath) return 'none';
  try {
    const st = fs.statSync(filePath);
    return `${filePath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${filePath}:missing`;
  }
}

function resolveGhHostsFile(env, systemHome, platform = process.platform) {
  if (env.GH_CONFIG_DIR) {
    return path.join(env.GH_CONFIG_DIR, 'hosts.yml');
  }
  if (platform === 'win32' && env.APPDATA) {
    return path.join(env.APPDATA, 'GitHub CLI', 'hosts.yml');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(systemHome, '.config');
  return path.join(xdgConfig, 'gh', 'hosts.yml');
}

export function computeAuthFingerprint(env = process.env) {
  const paths = resolvePaths(env);
  const ghBin = resolveGhBinary(env);
  const ghSig = ghBin ? statSignature(ghBin) : 'none';
  const hostsFile = resolveGhHostsFile(env, paths.systemHome);
  const hostsSig = statSignature(hostsFile);
  const token =
    env.STARBACK_DISABLE_TOKEN_FALLBACK === '1'
      ? ''
      : env.GITHUB_TOKEN || env.GH_TOKEN || '';
  const hostname = resolveGithubHostname(env);
  const apiUrl = env.STARBACK_GITHUB_API_URL || '';

  return crypto
    .createHash('sha256')
    .update(`${ghSig}|${hostsSig}|${hostname}|${apiUrl}|${token}`)
    .digest('hex')
    .slice(0, 16);
}

export async function getAuthenticatedUser(
  env = process.env,
  { refresh = false, persistCache = true } = {}
) {
  const paths = resolvePaths(env);
  const fingerprint = computeAuthFingerprint(env);

  if (!refresh) {
    const cached = loadAuthCache(paths.starbackHome);
    if (
      cached &&
      cached.fingerprint === fingerprint &&
      typeof cached.login === 'string' &&
      cached.login &&
      Number.isFinite(cached.cachedAt) &&
      Date.now() - cached.cachedAt < AUTH_CACHE_TTL_MS
    ) {
      return { ok: true, login: cached.login, via: cached.via || 'cache' };
    }
  }

  const res = await requestGitHub('GET', '/user', env);
  if (!res.ok) {
    return { ok: false, login: null, via: null, message: res.message };
  }
  try {
    const data = JSON.parse(res.stdout);
    if (data && typeof data.login === 'string' && data.login.trim()) {
      const login = data.login.trim();
      if (persistCache) {
        try {
          saveAuthCache(paths.starbackHome, {
            login,
            via: res.via,
            fingerprint,
            cachedAt: Date.now()
          });
        } catch {
          // Non-fatal if home directory is read-only
        }
      }
      return { ok: true, login, via: res.via };
    }
  } catch {
    // Fall through
  }
  return { ok: false, login: null, via: res.via, message: 'Failed to parse /user response.' };
}
