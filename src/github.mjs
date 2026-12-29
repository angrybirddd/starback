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

function getEnvVar(env, key, platform = process.platform) {
  if (!env) return undefined;
  if (env[key] !== undefined) return env[key];
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && v !== undefined) return v;
    }
  }
  return undefined;
}

function cloneEnvWithoutGithubTokens(env, platform = process.platform) {
  const copy = { ...env };
  if (platform === 'win32') {
    for (const k of Object.keys(copy)) {
      const upper = k.toUpperCase();
      if (upper === 'GITHUB_TOKEN' || upper === 'GH_TOKEN') {
        delete copy[k];
      }
    }
  } else {
    delete copy.GITHUB_TOKEN;
    delete copy.GH_TOKEN;
  }
  return copy;
}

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
  const p = platform === 'win32' ? path.win32 : path.posix;
  const starbackGhBin = getEnvVar(env, 'STARBACK_GH_BIN', platform);
  if (starbackGhBin) {
    if (starbackGhBin === 'none') return null;
    return isExecutable(starbackGhBin, platform) ? starbackGhBin : null;
  }

  const exeNames = platform === 'win32' ? ['gh.exe', 'gh.cmd', 'gh.bat'] : ['gh'];
  const rawPath = getEnvVar(env, 'PATH', platform) || '';
  const pathDirs = String(rawPath)
    .split(p.delimiter)
    .map((dir) => (platform === 'win32' ? dir.trim().replace(/^"+|"+$/g, '') : dir))
    .filter(Boolean);
  for (const dir of pathDirs) {
    for (const exeName of exeNames) {
      const candidate = p.join(dir, exeName);
      if (isExecutable(candidate, platform)) return candidate;
    }
  }

  const userProfile = getEnvVar(env, 'USERPROFILE', platform);
  const home = getEnvVar(env, 'HOME', platform);
  const programFiles = getEnvVar(env, 'ProgramFiles', platform);
  const fallbackHome =
    platform === process.platform
      ? os.homedir()
      : platform === 'win32'
        ? 'C:\\Users\\Default'
        : '/home/default';

  const homeDir =
    platform === 'win32'
      ? userProfile || fallbackHome
      : home || userProfile || fallbackHome;

  const fallbacks =
    platform === 'win32'
      ? [
          p.join(homeDir, '.local', 'bin', 'gh.exe'),
          programFiles ? p.join(programFiles, 'GitHub CLI', 'gh.exe') : null,
          'C:\\Program Files\\GitHub CLI\\gh.exe'
        ].filter(Boolean)
      : [
          p.join(homeDir, '.local', 'bin', 'gh'),
          '/opt/homebrew/bin/gh',
          '/usr/local/bin/gh',
          '/usr/bin/gh'
        ];

  for (const candidate of fallbacks) {
    if (isExecutable(candidate, platform)) return candidate;
  }
  return null;
}

export function resolveGithubHostname(env = process.env, platform = process.platform) {
  const rawHost = getEnvVar(env, 'STARBACK_GITHUB_HOSTNAME', platform);
  const raw = String(rawHost || 'github.com').trim() || 'github.com';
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
    const comspec =
      getEnvVar(env, 'ComSpec', 'win32') || process.env.ComSpec || 'cmd.exe';
    const quoted = [ghBin, ...ghArgs]
      .map((arg) => `"${String(arg).replaceAll('"', '""')}"`)
      .join(' ');
    return spawnSync(comspec, ['/d', '/v:off', '/s', '/c', `"${quoted}"`], {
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
  const configuredApiUrl = getEnvVar(env, 'STARBACK_GITHUB_API_URL');
  const baseUrl = String(configuredApiUrl || 'https://api.github.com').replace(/\/+$/, '');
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
  const rawEnvToken =
    getEnvVar(env, 'GITHUB_TOKEN') || getEnvVar(env, 'GH_TOKEN') || null;
  const tokenFallbackEnabled =
    getEnvVar(env, 'STARBACK_DISABLE_TOKEN_FALLBACK') !== '1';
  const token = tokenFallbackEnabled ? rawEnvToken : null;

  // When a custom GitHub API base URL is explicitly configured with a token,
  // route directly via fetch so custom/mock endpoints are respected even if `gh` is installed.
  if (getEnvVar(env, 'STARBACK_GITHUB_API_URL') && token) {
    return callViaToken(token, method, endpoint, env);
  }

  if (ghBin) {
    // Strip ambient GITHUB_TOKEN / GH_TOKEN when token fallback is explicitly disabled
    // or when that exact token already failed 401 while native `gh` keyring succeeded in this run.
    const bypassKnown401Token =
      Boolean(rawEnvToken) && invalidated401EnvTokens.has(rawEnvToken);
    let ghEnv = env;
    if ((!tokenFallbackEnabled || bypassKnown401Token) && rawEnvToken) {
      ghEnv = cloneEnvWithoutGithubTokens(env);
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
      const strippedEnv = cloneEnvWithoutGithubTokens(env);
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
  const p = platform === 'win32' ? path.win32 : path.posix;
  const ghConfigDir = getEnvVar(env, 'GH_CONFIG_DIR', platform);
  if (ghConfigDir) {
    return p.join(ghConfigDir, 'hosts.yml');
  }
  const appData = getEnvVar(env, 'APPDATA', platform);
  if (platform === 'win32' && appData) {
    return p.join(appData, 'GitHub CLI', 'hosts.yml');
  }
  const xdgConfig =
    getEnvVar(env, 'XDG_CONFIG_HOME', platform) || p.join(systemHome, '.config');
  return p.join(xdgConfig, 'gh', 'hosts.yml');
}

export function computeAuthFingerprint(env = process.env, platform = process.platform) {
  const paths = resolvePaths(env, platform);
  const ghBin = resolveGhBinary(env, platform);
  const ghSig = ghBin ? statSignature(ghBin) : 'none';
  const hostsFile = resolveGhHostsFile(env, paths.systemHome, platform);
  const hostsSig = statSignature(hostsFile);
  const token =
    getEnvVar(env, 'STARBACK_DISABLE_TOKEN_FALLBACK', platform) === '1'
      ? ''
      : getEnvVar(env, 'GITHUB_TOKEN', platform) ||
        getEnvVar(env, 'GH_TOKEN', platform) ||
        '';
  const hostname = resolveGithubHostname(env, platform);
  const apiUrl = getEnvVar(env, 'STARBACK_GITHUB_API_URL', platform) || '';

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
