import { execFileSync } from 'node:child_process';
import path from 'node:path';

const RESERVED_GITHUB_OWNERS = new Set([
  'about',
  'account',
  'advisories',
  'apps',
  'codespaces',
  'collections',
  'contact',
  'copilot',
  'customer-stories',
  'dashboard',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'gists',
  'import',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'password_reset',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
  'wiki'
]);

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export class StarbackInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StarbackInputError';
  }
}

function cleanInput(raw) {
  if (typeof raw !== 'string') {
    throw new StarbackInputError('Repository target must be a non-empty string.');
  }
  const trimmed = raw.trim().replace(/^[<"'`]+|[>"'`]+$/g, '').trim();
  if (!trimmed) {
    throw new StarbackInputError('Repository target cannot be empty.');
  }
  return trimmed;
}

function extractOwnerAndName(input) {
  // 1. gh:owner/repo shorthand
  if (input.startsWith('gh:')) {
    return splitSegments(input.slice(3), input);
  }

  // 2. git@github.com:owner/repo(.git)
  const sshColonMatch = input.match(/^git@([^:]+):(.+)$/i);
  if (sshColonMatch) {
    const host = sshColonMatch[1].toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') {
      throw new StarbackInputError(`Only GitHub repositories are supported (got host "${host}").`);
    }
    return splitSegments(sshColonMatch[2], input);
  }

  // 3. Full URL with protocol (https://, http://, ssh://, git://, git+https://)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    const normalizedUrl = input.replace(/^git\+/i, '');
    let parsed;
    try {
      parsed = new URL(normalizedUrl);
    } catch {
      throw new StarbackInputError(`Invalid repository URL: "${input}".`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'gist.github.com') {
      throw new StarbackInputError('GitHub Gists cannot be starred via the repository Star API.');
    }
    if (host === 'raw.githubusercontent.com') {
      return splitSegments(parsed.pathname, input);
    }
    if (host === 'api.github.com') {
      const cleanApiPath = parsed.pathname.replace(/^\/+/, '');
      if (cleanApiPath.startsWith('repos/')) {
        return splitSegments(cleanApiPath.slice('repos/'.length), input);
      }
      throw new StarbackInputError(`Unsupported GitHub API URL (expected /repos/<owner>/<repo>): "${input}".`);
    }
    if (host !== 'github.com' && host !== 'www.github.com') {
      throw new StarbackInputError(`Only GitHub repositories are supported (got host "${host}").`);
    }
    return splitSegments(parsed.pathname, input);
  }

  // 4. Host-prefixed without protocol: github.com/owner/repo/...
  if (/^(?:www\.)?github\.com\//i.test(input)) {
    const withoutHost = input.replace(/^(?:www\.)?github\.com\//i, '');
    return splitSegments(withoutHost, input);
  }
  if (/^gist\.github\.com\//i.test(input)) {
    throw new StarbackInputError('GitHub Gists cannot be starred via the repository Star API.');
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(input)) {
    const host = input.split('/')[0];
    throw new StarbackInputError(`Only GitHub repositories are supported (got host "${host}").`);
  }

  // 5. Plain owner/repo
  const segments = input.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '').split('/');
  if (segments.length !== 2) {
    throw new StarbackInputError(
      `Expected "<owner>/<repo>" or a GitHub URL, got "${input}".`
    );
  }
  return { owner: segments[0], rawName: segments[1] };
}

function splitSegments(pathname, originalInput) {
  const cleanPath = pathname.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  const parts = cleanPath.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new StarbackInputError(
      `Could not extract "<owner>/<repo>" from "${originalInput}".`
    );
  }
  return { owner: parts[0], rawName: parts[1] };
}

export function parseRepoTarget(raw) {
  const cleaned = cleanInput(raw);
  const { owner, rawName } = extractOwnerAndName(cleaned);
  const name = rawName.replace(/\.git$/i, '');

  if (RESERVED_GITHUB_OWNERS.has(owner.toLowerCase())) {
    throw new StarbackInputError(
      `"${owner}/${name}" is a GitHub navigation route, not a repository.`
    );
  }
  if (!OWNER_RE.test(owner)) {
    throw new StarbackInputError(`Invalid GitHub owner name: "${owner}".`);
  }
  if (!REPO_RE.test(name) || name === '.' || name === '..') {
    throw new StarbackInputError(`Invalid GitHub repository name: "${name}".`);
  }

  const fullName = `${owner}/${name}`;
  return {
    owner,
    name,
    fullName,
    key: fullName.toLowerCase(),
    url: `https://github.com/${fullName}`
  };
}

export function detectWorkspaceContext(cwd = process.cwd()) {
  let projectName = path.basename(path.resolve(cwd)) || 'unknown-project';
  const originRepoKeys = new Set();

  try {
    const topLevel = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500
    }).trim();
    if (topLevel) {
      projectName = path.basename(topLevel);
    }

    const remoteOut = execFileSync('git', ['remote', '-v'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500
    });

    const lines = remoteOut.split(/\r?\n/).filter(Boolean);
    const parsedByRemote = new Map();
    for (const line of lines) {
      const match = line.match(/^(\S+)\s+(\S+)/);
      if (!match) continue;
      const [, remoteName, remoteUrl] = match;
      try {
        const parsed = parseRepoTarget(remoteUrl);
        if (!parsedByRemote.has(remoteName)) {
          parsedByRemote.set(remoteName, new Set());
        }
        parsedByRemote.get(remoteName).add(parsed.key);
      } catch {
        // Non-GitHub remote; ignore.
      }
    }

    if (parsedByRemote.has('origin')) {
      for (const key of parsedByRemote.get('origin')) {
        originRepoKeys.add(key);
      }
    } else if (parsedByRemote.size === 1) {
      for (const set of parsedByRemote.values()) {
        for (const key of set) {
          originRepoKeys.add(key);
        }
      }
    }
  } catch {
    // Not inside a git repository or git binary unavailable.
  }

  return {
    projectName,
    originRepoKeys
  };
}
