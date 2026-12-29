import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isExecutable(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveGhBinary(env = process.env) {
  if (env.STARBACK_GH_BIN) {
    if (env.STARBACK_GH_BIN === 'none') return null;
    return isExecutable(env.STARBACK_GH_BIN) ? env.STARBACK_GH_BIN : null;
  }

  const exeName = process.platform === 'win32' ? 'gh.exe' : 'gh';
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutable(candidate)) return candidate;
  }

  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const fallbacks = [
    path.join(homeDir, '.local', 'bin', exeName),
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
    '/usr/bin/gh'
  ];
  for (const candidate of fallbacks) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function classifyFailureText(text) {
  const lower = (text || '').toLowerCase();
  if (
    lower.includes('http 404') ||
    lower.includes('"status": "404"') ||
    lower.includes('"status":"404"') ||
    lower.includes('not found (http 404)') ||
    /\b404\s+not\s+found\b/.test(lower)
  ) {
    return 'not_found';
  }
  if (
    lower.includes('gh auth login') ||
    lower.includes('not logged into any github hosts') ||
    lower.includes('authentication') ||
    lower.includes('bad credentials') ||
    lower.includes('http 401')
  ) {
    return 'unavailable';
  }
  if (lower.includes('http 403') || lower.includes('resource not accessible')) {
    return 'forbidden';
  }
  return 'unavailable';
}

function callViaGh(ghBin, method, endpoint, env) {
  const res = spawnSync(
    ghBin,
    [
      'api',
      '-X',
      method,
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28',
      endpoint
    ],
    {
      encoding: 'utf8',
      env,
      timeout: 15000
    }
  );

  if (res.error) {
    return {
      ok: false,
      kind: 'unavailable',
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
  const kind = classifyFailureText(detail);
  return {
    ok: false,
    kind,
    message: detail || `gh exited with status ${res.status}`
  };
}

async function callViaToken(token, method, endpoint, env) {
  const baseUrl = (env.STARBACK_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const url = `${baseUrl}${endpoint}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'starback-cli/0.1.0',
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
      message: `HTTP 404: ${endpoint} not found`
    };
  }
  if (response.status === 401) {
    return {
      ok: false,
      kind: 'unavailable',
      message: 'HTTP 401: Invalid or expired GITHUB_TOKEN'
    };
  }
  if (response.status === 403) {
    return {
      ok: false,
      kind: 'forbidden',
      message: `HTTP 403: Token lacks permission to star repositories (${bodyText.slice(0, 160)})`
    };
  }
  return {
    ok: false,
    kind: 'unavailable',
    message: `HTTP ${response.status}: ${bodyText.slice(0, 160)}`
  };
}

async function requestGitHub(method, endpoint, env = process.env) {
  const ghBin = resolveGhBinary(env);
  const token =
    env.STARBACK_DISABLE_TOKEN_FALLBACK === '1'
      ? null
      : env.GITHUB_TOKEN || env.GH_TOKEN || null;

  if (ghBin) {
    const ghResult = callViaGh(ghBin, method, endpoint, env);
    if (ghResult.ok || ghResult.kind === 'not_found' || ghResult.kind === 'forbidden') {
      return ghResult;
    }
    if (token) {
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
    message: 'Neither authenticated "gh" CLI nor GITHUB_TOKEN was found.'
  };
}

export async function starRepository(fullName, env = process.env) {
  return requestGitHub('PUT', `/user/starred/${fullName}`, env);
}

export async function unstarRepository(fullName, env = process.env) {
  return requestGitHub('DELETE', `/user/starred/${fullName}`, env);
}

export async function getAuthenticatedUser(env = process.env) {
  const res = await requestGitHub('GET', '/user', env);
  if (!res.ok) {
    return { ok: false, login: null, via: null, message: res.message };
  }
  try {
    const data = JSON.parse(res.stdout);
    if (data && typeof data.login === 'string' && data.login.trim()) {
      return { ok: true, login: data.login.trim(), via: res.via };
    }
  } catch {
    // Fall through
  }
  return { ok: false, login: null, via: res.via, message: 'Failed to parse /user response.' };
}
