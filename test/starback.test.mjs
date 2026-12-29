import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  BEGIN_MARKER,
  buildClaudeAllowPatterns,
  buildCodexExecRules,
  buildRuleBlock,
  END_MARKER,
  getAgentDefinitions,
  getCliInvocationPath,
  isStarbackClaudePermissionEntry,
  uninstallFromAgents,
  upsertMarkedBlock
} from '../src/agents.mjs';
import {
  maybeOfferFirstStar,
  shouldOfferFirstStar,
  STARBACK_SELF_REPO
} from '../src/first-star.mjs';
import {
  classifyFailureText,
  computeAuthFingerprint,
  resolveGhBinary,
  resolveGithubHostname
} from '../src/github.mjs';
import { materializeLedger, resolvePaths, safeRealpath } from '../src/ledger.mjs';
import { detectWorkspaceContext, parseRepoTarget, StarbackInputError } from '../src/repo.mjs';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'starback.mjs');

const SANDBOX_SCRUB_ENV_UPPER = new Set([
  'STARBACK_HOME',
  'STARBACK_AGENT_HOME',
  'STARBACK_GH_BIN',
  'STARBACK_GITHUB_API_URL',
  'STARBACK_GITHUB_HOSTNAME',
  'STARBACK_DISABLE_TOKEN_FALLBACK',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'MOCK_GH_LOG',
  'MOCK_GH_STATE',
  'MOCK_GH_MODE',
  'MOCK_GH_USER'
]);

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starback-test-'));
  const homeDir = path.join(root, 'home');
  const starbackHome = path.join(homeDir, '.starback');
  const ghConfigDir = path.join(homeDir, '.config', 'gh');
  const workspaceDir = path.join(root, 'workspace', 'demo-app');
  const mockBinDir = path.join(root, 'mock-bin');
  const ghLogPath = path.join(root, 'gh-calls.jsonl');
  const ghStatePath = path.join(root, 'gh-state.json');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(ghConfigDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });

  fs.writeFileSync(path.join(ghConfigDir, 'hosts.yml'), 'github.com:\n  user: alice\n', 'utf8');
  fs.writeFileSync(
    ghStatePath,
    JSON.stringify({
      starred: [],
      privateRepos: [],
      internalRepos: [],
      renames: {},
      missingRepos: []
    }),
    'utf8'
  );

  // Initialize a fake git repo in workspaceDir with origin = acme/demo-app
  execFileSync('git', ['init', '-q'], { cwd: workspaceDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo-app.git'], {
    cwd: workspaceDir
  });

  // Cross-platform controllable mock `gh` executable (Node core + POSIX shim + Windows .cmd)
  const mockGhCore = path.join(mockBinDir, 'mock-gh-core.mjs');
  const ghCoreSource = `import fs from 'node:fs';

const args = process.argv.slice(2);
const logFile = process.env.MOCK_GH_LOG;
const stateFile = process.env.MOCK_GH_STATE;
const mode = process.env.MOCK_GH_MODE || 'ok';
const login = process.env.MOCK_GH_USER || 'alice';
const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ args, envToken }) + '\\n');
}

// Simulategh CLI precedence: exported GITHUB_TOKEN / GH_TOKEN overrides native keychain!
if (envToken === 'bad_401_token') {
  console.error('gh: Bad credentials (HTTP 401)');
  process.exit(1);
}
if (envToken === 'narrow_403_token') {
  console.error('gh: Resource not accessible by personal access token (HTTP 403)');
  console.log(JSON.stringify({
    message: 'Resource not accessible by personal access token',
    documentation_url: 'https://docs.github.com/rest/activity/starring#authentication'
  }));
  process.exit(1);
}

if (mode === 'unauth') {
  console.error('To get started with GitHub CLI, please run:  gh auth login');
  process.exit(1);
}
if (mode === 'offline') {
  console.error('error connecting to api.github.com: dial tcp: lookup api.github.com: no such host');
  process.exit(1);
}
if (mode === 'rate_limit_403') {
  console.error('gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)');
  process.exit(1);
}
if (mode === 'forbidden_403') {
  console.error('gh: Resource not accessible by personal access token (HTTP 403)');
  console.log(JSON.stringify({
    message: 'Resource not accessible by personal access token',
    documentation_url: 'https://docs.github.com/rest/activity/starring#authentication'
  }));
  process.exit(1);
}

let method = 'GET';
const methodIdx = args.indexOf('-X');
if (methodIdx !== -1 && args[methodIdx + 1]) {
  method = args[methodIdx + 1].toUpperCase();
}
const endpoint = args.at(-1) || '';

const loadState = () => {
  if (!stateFile || !fs.existsSync(stateFile)) {
    return { starred: [], privateRepos: [], internalRepos: [], renames: {}, missingRepos: [] };
  }
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
};
const saveState = (st) => {
  if (stateFile) {
    fs.writeFileSync(stateFile, JSON.stringify(st), 'utf8');
  }
};

if (endpoint === '/user') {
  console.log(JSON.stringify({ login }));
  process.exit(0);
}

const state = loadState();

if (endpoint.startsWith('/repos/')) {
  const slug = endpoint.slice('/repos/'.length);
  const key = slug.toLowerCase();
  if (slug.includes('missing-repo') || state.missingRepos.includes(key)) {
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  const canonical = state.renames[key] || slug;
  const canonKey = canonical.toLowerCase();
  if (state.privateRepos.includes(key) || state.privateRepos.includes(canonKey)) {
    console.log(JSON.stringify({ full_name: canonical, private: true, visibility: 'private' }));
    process.exit(0);
  }
  if (state.internalRepos.includes(key) || state.internalRepos.includes(canonKey)) {
    console.log(JSON.stringify({ full_name: canonical, private: false, visibility: 'internal' }));
    process.exit(0);
  }
  console.log(JSON.stringify({ full_name: canonical, private: false, visibility: 'public' }));
  process.exit(0);
}

if (endpoint.startsWith('/user/starred/')) {
  const slug = endpoint.slice('/user/starred/'.length);
  if (slug.includes('missing-repo')) {
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  const canonical = state.renames[slug.toLowerCase()] || slug;
  const key = canonical.toLowerCase();
  if (method === 'GET') {
    if (state.starred.includes(key)) {
      process.exit(0);
    }
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  if (method === 'PUT') {
    if (!state.starred.includes(key)) {
      state.starred.push(key);
      saveState(state);
    }
    process.exit(0);
  }
  if (method === 'DELETE') {
    state.starred = state.starred.filter((k) => k !== key);
    saveState(state);
    process.exit(0);
  }
}

process.exit(0);
`;
  fs.writeFileSync(mockGhCore, ghCoreSource, 'utf8');

  const posixGhPath = path.join(mockBinDir, 'gh');
  fs.writeFileSync(
    posixGhPath,
    `#!/bin/sh\nexec "${process.execPath}" "${mockGhCore}" "$@"\n`,
    { encoding: 'utf8', mode: 0o755 }
  );
  if (process.platform !== 'win32') {
    fs.chmodSync(posixGhPath, 0o755);
  }

  const winGhPath = path.join(mockBinDir, 'gh.cmd');
  fs.writeFileSync(
    winGhPath,
    `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${mockGhCore}" %*\r\n`,
    'utf8'
  );

  const ghScriptPath = process.platform === 'win32' ? winGhPath : posixGhPath;

  const updateGhState = (mutator) => {
    const cur = JSON.parse(fs.readFileSync(ghStatePath, 'utf8'));
    mutator(cur);
    fs.writeFileSync(ghStatePath, JSON.stringify(cur), 'utf8');
  };

  const setGhUser = (userLogin) => {
    fs.writeFileSync(
      path.join(ghConfigDir, 'hosts.yml'),
      `github.com:\n  user: ${userLogin}\n  updated: ${Date.now()}-${Math.random()}\n`,
      'utf8'
    );
  };

  const buildEnv = (extraEnv = {}) => {
    const cleanBase = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!SANDBOX_SCRUB_ENV_UPPER.has(k.toUpperCase())) {
        cleanBase[k] = v;
      }
    }
    return {
      ...cleanBase,
      HOME: homeDir,
      USERPROFILE: homeDir,
      GH_CONFIG_DIR: ghConfigDir,
      STARBACK_HOME: starbackHome,
      STARBACK_GH_BIN: ghScriptPath,
      STARBACK_DISABLE_TOKEN_FALLBACK: '1',
      MOCK_GH_LOG: ghLogPath,
      MOCK_GH_STATE: ghStatePath,
      ...extraEnv
    };
  };

  const runCli = (cliArgs, extraEnv = {}, cwd = workspaceDir) => {
    if (extraEnv.MOCK_GH_USER) {
      setGhUser(extraEnv.MOCK_GH_USER);
    } else if (extraEnv.MOCK_GH_MODE && extraEnv.MOCK_GH_MODE !== 'ok') {
      setGhUser(`mode-${extraEnv.MOCK_GH_MODE}`);
    }
    const env = buildEnv(extraEnv);
    return spawnSync(process.execPath, [CLI_PATH, ...cliArgs], {
      cwd,
      env,
      encoding: 'utf8'
    });
  };

  const readGhCalls = () => {
    if (!fs.existsSync(ghLogPath)) return [];
    return fs
      .readFileSync(ghLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  const cleanup = () => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  };

  return {
    root,
    homeDir,
    starbackHome,
    ghConfigDir,
    workspaceDir,
    ghScriptPath,
    buildEnv,
    updateGhState,
    setGhUser,
    runCli,
    readGhCalls,
    cleanup
  };
}

test('parseRepoTarget handles diverse GitHub inputs (including github:, ssh:443, github.dev) and rejects invalid/reserved URLs', () => {
  assert.equal(parseRepoTarget('pmndrs/zustand').fullName, 'pmndrs/zustand');
  assert.equal(parseRepoTarget('gh:sindresorhus/p-retry').fullName, 'sindresorhus/p-retry');
  assert.equal(parseRepoTarget('github:angrybirddd/starback').fullName, 'angrybirddd/starback');
  assert.equal(
    parseRepoTarget('ssh://git@ssh.github.com:443/vitejs/vite.git').fullName,
    'vitejs/vite'
  );
  assert.equal(parseRepoTarget('git@ssh.github.com:oven-sh/bun.git').fullName, 'oven-sh/bun');
  assert.equal(
    parseRepoTarget('https://github.dev/pmndrs/jotai/blob/main/src/index.ts').fullName,
    'pmndrs/jotai'
  );
  assert.equal(parseRepoTarget('github.dev/colinhacks/zod').fullName, 'colinhacks/zod');
  assert.equal(
    parseRepoTarget('https://github.com/Vercel/Next.js/blob/canary/packages/next/README.md#L12').key,
    'vercel/next.js'
  );
  assert.equal(
    parseRepoTarget('https://raw.githubusercontent.com/oven-sh/bun/main/README.md').fullName,
    'oven-sh/bun'
  );
  assert.equal(
    parseRepoTarget('https://api.github.com/repos/sindresorhus/ky/contents/source/index.ts').fullName,
    'sindresorhus/ky'
  );
  assert.equal(parseRepoTarget('git@github.com:vitejs/vite.git').fullName, 'vitejs/vite');

  // Falsification: reserved routes, non-repo API routes, gists, non-GitHub hosts, traversal
  assert.throws(() => parseRepoTarget('https://api.github.com/users/sindresorhus'), StarbackInputError);
  assert.throws(() => parseRepoTarget('https://github.com/topics/typescript'), StarbackInputError);
  assert.throws(() => parseRepoTarget('https://github.com/orgs/openai/repositories'), StarbackInputError);
  assert.throws(() => parseRepoTarget('https://github.com/settings/tokens'), StarbackInputError);
  assert.throws(() => parseRepoTarget('https://gist.github.com/user/12345'), StarbackInputError);
  assert.throws(() => parseRepoTarget('https://gitlab.com/foo/bar'), StarbackInputError);
  assert.throws(() => parseRepoTarget('git@gitlab.com:foo/bar.git'), StarbackInputError);
  assert.throws(() => parseRepoTarget('owner/..'), StarbackInputError);
});

test('end-to-end positive loop: star -> idempotent dedupe -> stats -> export -> undo -> skip re-star unless --force', () => {
  const sb = makeSandbox();
  try {
    // 1. Missing --why must fail fast with exit code 2
    const missingWhy = sb.runCli(['pmndrs/zustand']);
    assert.equal(missingWhy.status, 2);
    assert.match(missingWhy.stderr, /--why/);

    // 2. First star hits PUT /user/starred/pmndrs/zustand
    const first = sb.runCli([
      'https://github.com/pmndrs/zustand/blob/main/src/vanilla.ts',
      '--why',
      'Borrowed minimal subscription store pattern'
    ]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Starred pmndrs\/zustand/);

    const callsAfterFirst = sb.readGhCalls();
    const putCalls1 = callsAfterFirst.filter((c) => c.args.includes('PUT'));
    assert.equal(putCalls1.length, 1);
    assert.equal(putCalls1[0].args.at(-1), '/user/starred/pmndrs/zustand');

    // 3. Second star (different casing!) is deduplicated — zero additional PUT calls
    const second = sb.runCli([
      'PMNDRS/Zustand',
      '--why',
      'Reused selector equality idea'
    ]);
    assert.equal(second.status, 0);
    assert.match(second.stdout, /already starred \(logged reference #2/);
    const putCalls2 = sb.readGhCalls().filter((c) => c.args.includes('PUT'));
    assert.equal(putCalls2.length, 1);

    // 4. Stats & Export reflect 1 repo, 2 learnings in project demo-app
    const stats = sb.runCli(['stats', '--json']);
    assert.equal(stats.status, 0);
    const statsData = JSON.parse(stats.stdout);
    assert.equal(statsData.starredRepos, 1);
    assert.equal(statsData.totalLearnings, 2);
    assert.equal(statsData.projectsBenefited, 1);

    const exported = sb.runCli(['export']);
    assert.equal(exported.status, 0);
    assert.match(exported.stdout, /\[pmndrs\/zustand\]\(https:\/\/github\.com\/pmndrs\/zustand\)/);
    assert.match(exported.stdout, /Borrowed minimal subscription store pattern/);

    // 5. Undo sends DELETE /user/starred/pmndrs/zustand
    const undone = sb.runCli(['undo']);
    assert.equal(undone.status, 0, undone.stderr);
    assert.match(undone.stdout, /Unstarred pmndrs\/zustand/);
    const deleteCalls = sb.readGhCalls().filter((c) => c.args.includes('DELETE'));
    assert.equal(deleteCalls.length, 1);

    // 6. Auto re-starring after user undo is skipped unless --force
    const retryAuto = sb.runCli(['pmndrs/zustand', '--why', 'Trying again automatically']);
    assert.equal(retryAuto.status, 0);
    assert.match(retryAuto.stdout, /previously unstarred/);
    assert.equal(sb.readGhCalls().filter((c) => c.args.includes('PUT')).length, 1);

    const retryForced = sb.runCli(['pmndrs/zustand', '--why', 'Explicitly re-starred', '--force']);
    assert.equal(retryForced.status, 0);
    assert.match(retryForced.stdout, /Starred pmndrs\/zustand/);
    assert.equal(sb.readGhCalls().filter((c) => c.args.includes('PUT')).length, 2);
  } finally {
    sb.cleanup();
  }
});

test('guardrails: blocks workspace self-repo, own GitHub account repo, 404 hallucination, and enforces rate cap + offline sync', () => {
  const sb = makeSandbox();
  try {
    // 1. Current workspace origin repo (acme/demo-app) is skipped
    const selfWs = sb.runCli(['acme/demo-app', '--why', 'Self workspace']);
    assert.equal(selfWs.status, 0);
    assert.match(selfWs.stdout, /matches current workspace git remote/);

    // 2. Repo owned by authenticated user (@alice) is skipped
    const ownRepo = sb.runCli(['alice/my-other-lib', '--why', 'Own repo'], {
      MOCK_GH_USER: 'alice'
    });
    assert.equal(ownRepo.status, 0);
    assert.match(ownRepo.stdout, /owned by your GitHub account @alice/);

    // 3. 404 hallucinated repo is NOT queued
    const ghost = sb.runCli(['someorg/missing-repo', '--why', 'Hallucinated repo']);
    assert.equal(ghost.status, 0);
    assert.match(ghost.stdout, /not found on GitHub/);
    const statsAfterGhost = JSON.parse(sb.runCli(['stats', '--json']).stdout);
    assert.equal(statsAfterGhost.queuedRepos, 0);

    // 4. Offline fail-safe exits 0 and queues for sync
    const offlineStar = sb.runCli(['sindresorhus/p-limit', '--why', 'Concurrency queue'], {
      MOCK_GH_MODE: 'offline'
    });
    assert.equal(offlineStar.status, 0);
    assert.match(offlineStar.stdout, /Offline or unauthenticated; queued/);

    // 5. Window rate cap: 3 live stars succeed, 4th queues with rate_limit
    for (const repo of ['org/lib-one', 'org/lib-two', 'org/lib-three']) {
      const r = sb.runCli([repo, '--why', `Borrowed ${repo}`]);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /Starred/);
    }
    const fourth = sb.runCli(['org/lib-four', '--why', 'Fourth in same window']);
    assert.equal(fourth.status, 0);
    assert.match(fourth.stdout, /Window cap .* reached; queued org\/lib-four/);

    // 6. Sync flushes both offline-queued and rate-limited items
    const synced = sb.runCli(['sync']);
    assert.equal(synced.status, 0, synced.stderr);
    assert.match(synced.stdout, /Synced 2 star\(s\)/);

    const finalStats = JSON.parse(sb.runCli(['stats', '--json']).stdout);
    assert.equal(finalStats.starredRepos, 5);
    assert.equal(finalStats.queuedRepos, 0);
  } finally {
    sb.cleanup();
  }
});

test('multi-AI init & uninstall: idempotent injection, exact byte preservation of existing rules, permissions & Cursor plugin, and working local shim', () => {
  const sb = makeSandbox();
  try {
    // Pre-existing user rules in Claude, Codex, Antigravity, and Cursor (including legacy v0.1.0 cursor mdc)
    const claudeMd = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
    const claudeSettings = path.join(sb.homeDir, '.claude', 'settings.json');
    const codexMd = path.join(sb.homeDir, '.codex', 'AGENTS.md');
    const codexRules = path.join(sb.homeDir, '.codex', 'rules', 'starback.rules');
    const agyMd = path.join(sb.homeDir, '.gemini', 'config', 'GEMINI.md');
    const cursorDir = path.join(sb.homeDir, '.cursor');
    const legacyCursorMdc = path.join(cursorDir, 'rules', 'starback.mdc');

    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.mkdirSync(path.dirname(codexMd), { recursive: true });
    fs.mkdirSync(path.dirname(agyMd), { recursive: true });
    fs.mkdirSync(path.dirname(legacyCursorMdc), { recursive: true });

    const originalCodex = '# My Custom Codex Rules\n\n- Always write tests.\n';
    const originalAgy = '# Global Antigravity Rules\n\n1. First principles.\n';
    const originalClaudeSettings = {
      model: 'opus',
      permissions: {
        allow: ['Bash(git status)'],
        deny: ['Bash(rm -rf *)']
      }
    };
    fs.writeFileSync(codexMd, originalCodex, 'utf8');
    fs.writeFileSync(agyMd, originalAgy, 'utf8');
    fs.writeFileSync(claudeSettings, JSON.stringify(originalClaudeSettings, null, 2) + '\n', 'utf8');
    fs.writeFileSync(legacyCursorMdc, 'legacy-mdc', 'utf8');

    // Run init twice to prove idempotency
    const init1 = sb.runCli(['init', '--mode', 'ask']);
    assert.equal(init1.status, 0, init1.stderr);
    const afterInit1Codex = fs.readFileSync(codexMd, 'utf8');
    assert.match(afterInit1Codex, /<!-- starback:begin -->/);

    const init2 = sb.runCli(['init', '--mode', 'ask']);
    assert.equal(init2.status, 0, init2.stderr);
    const afterInit2Codex = fs.readFileSync(codexMd, 'utf8');
    assert.equal(afterInit2Codex, afterInit1Codex, 'Repeated init must be strictly idempotent');

    // Verify Cursor cross-workspace local plugin structure & legacy mdc cleanup
    const cursorPluginDir = path.join(cursorDir, 'plugins', 'local', 'starback');
    const cursorMdc = path.join(cursorPluginDir, 'rules', 'starback.mdc');
    const cursorManifest = path.join(cursorPluginDir, '.cursor-plugin', 'plugin.json');
    const cursorSkill = path.join(cursorPluginDir, 'skills', 'starback', 'SKILL.md');
    assert.equal(fs.existsSync(legacyCursorMdc), false, 'Legacy .cursor/rules/starback.mdc should be migrated');
    assert.equal(fs.existsSync(cursorManifest), true);
    assert.equal(fs.existsSync(cursorMdc), true);
    assert.equal(fs.existsSync(cursorSkill), true);
    assert.match(fs.readFileSync(cursorMdc, 'utf8'), /alwaysApply: true/);

    // Verify Codex rules & Claude settings.json permissions
    assert.equal(fs.existsSync(codexRules), true);
    assert.match(fs.readFileSync(codexRules, 'utf8'), /prefix_rule\(/);
    assert.match(fs.readFileSync(codexRules, 'utf8'), /decision = "allow"/);

    const claudeCfgAfterInit = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
    assert.equal(claudeCfgAfterInit.model, 'opus');
    assert.deepEqual(claudeCfgAfterInit.permissions.deny, ['Bash(rm -rf *)']);
    assert.ok(claudeCfgAfterInit.permissions.allow.includes('Bash(git status)'));
    assert.ok(claudeCfgAfterInit.permissions.allow.includes('Bash(~/.starback/bin/starback *)'));
    assert.ok(
      claudeCfgAfterInit.permissions.allow.some(
        (entry) => entry !== 'Bash(~/.starback/bin/starback *)' && entry.includes('.starback')
      ),
      'Claude settings.json should include both tilde and absolute path Bash allow patterns'
    );

    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.agents', 'skills', 'starback', 'SKILL.md')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.codex', 'skills', 'starback', 'SKILL.md')),
      true
    );

    // Execute the installed ~/.starback/bin/starback shim directly in ask mode + drop queue
    const installedShim =
      process.platform === 'win32'
        ? path.join(sb.starbackHome, 'bin', 'starback.cmd')
        : path.join(sb.starbackHome, 'bin', 'starback');
    const shimEnv = sb.buildEnv();
    const shimRes =
      process.platform === 'win32'
        ? spawnSync(
            process.env.ComSpec || 'cmd.exe',
            [
              '/d',
              '/v:off',
              '/s',
              '/c',
              `""${installedShim}" "colinhacks/zod" "--why" "Schema inference trick!""`
            ],
            {
              cwd: sb.workspaceDir,
              env: shimEnv,
              encoding: 'utf8',
              windowsVerbatimArguments: true
            }
          )
        : spawnSync(installedShim, ['colinhacks/zod', '--why', 'Schema inference trick!'], {
            cwd: sb.workspaceDir,
            env: shimEnv,
            encoding: 'utf8'
          });
    assert.equal(shimRes.status, 0, shimRes.stderr);
    assert.match(shimRes.stdout, /Queued colinhacks\/zod/);

    const dropped = sb.runCli(['drop', 'colinhacks/zod']);
    assert.equal(dropped.status, 0);

    // Uninstall must restore pre-existing rule files & Claude settings.json byte-for-byte
    const uninst = sb.runCli(['uninstall']);
    assert.equal(uninst.status, 0, uninst.stderr);

    assert.equal(fs.readFileSync(codexMd, 'utf8'), originalCodex);
    assert.equal(fs.readFileSync(agyMd, 'utf8'), originalAgy);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(claudeSettings, 'utf8')),
      originalClaudeSettings
    );
    assert.equal(fs.existsSync(codexRules), false);
    assert.equal(fs.existsSync(claudeMd), false, 'File created solely by Starback should be deleted cleanly');
    assert.equal(fs.existsSync(cursorPluginDir), false);
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.agents', 'skills', 'starback')),
      false
    );
    assert.equal(
      fs.existsSync(path.join(sb.starbackHome, 'ledger.jsonl')),
      true,
      'Ledger should be preserved without --purge'
    );
  } finally {
    sb.cleanup();
  }
});

test('native GITHUB_TOKEN fallback works without gh binary', async () => {
  const sb = makeSandbox();
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      contentLength: req.headers['content-length']
    });
    if (req.url === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ login: 'token-user' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/repos/tj/commander.js') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          full_name: 'tj/commander.js',
          private: false,
          visibility: 'public'
        })
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/user/starred/tj/commander.js') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (req.method === 'PUT' && req.url === '/user/starred/tj/commander.js') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const tokenEnv = sb.buildEnv({
      STARBACK_GH_BIN: 'none',
      STARBACK_DISABLE_TOKEN_FALLBACK: '0',
      GITHUB_TOKEN: 'ghp_test_token_123',
      STARBACK_GITHUB_API_URL: `http://127.0.0.1:${port}`
    });
    if (process.platform === 'win32') {
      delete tokenEnv.STARBACK_GITHUB_API_URL;
      tokenEnv.starback_github_api_url = `http://127.0.0.1:${port}`;
    }
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'tj/commander.js', '--why', 'Option parsing reference'],
      {
        cwd: sb.workspaceDir,
        env: tokenEnv
      }
    );
    assert.equal(stderr, '');
    assert.match(stdout, /Starred tj\/commander\.js/);

    const putReq = requests.find((r) => r.method === 'PUT');
    assert.ok(putReq);
    assert.equal(putReq.auth, 'Bearer ghp_test_token_123');
    assert.equal(putReq.contentLength, '0');
  } finally {
    server.close();
    sb.cleanup();
  }
});

test('deep review regressions: undo/drop purge stale notes, sync blocks own_repo, auth cache cuts /user calls, dry-run writes 0 files, spaces/parens paths & fail-fast CLI validation', () => {
  const sb = makeSandbox();
  try {
    // 1. init --dry-run must write ZERO files to STARBACK_HOME
    const dryInit = sb.runCli(['init', '--dry-run']);
    assert.equal(dryInit.status, 0, dryInit.stderr);
    assert.match(dryInit.stdout, /dry-run — no files written/);
    assert.equal(fs.existsSync(sb.starbackHome), false, 'dry-run must not create STARBACK_HOME');

    // 2. Subcommand --help / -h works without throwing, while "-h" inside --why value is NOT hijacked
    assert.equal(sb.runCli(['init', '--help']).status, 0);
    assert.equal(sb.runCli(['sync', '-h']).status, 0);
    const whyWithDashH = sb.runCli(['org/cli-tool', '--why', '-h']);
    assert.equal(whyWithDashH.status, 0);
    assert.match(whyWithDashH.stdout, /Starred org\/cli-tool/);

    // 3. Auth cache: dryInit (#1, uncached) + whyWithDashH (#2, cached) = 2 /user calls; next star must hit cache (0 new /user calls)
    const userCallsBefore = sb.readGhCalls().filter((c) => c.args.at(-1) === '/user').length;
    assert.equal(userCallsBefore, 2);
    const cachedStar = sb.runCli(['org/second-tool', '--why', 'Line one\n   Line two']);
    assert.equal(cachedStar.status, 0);
    const userCallsAfter = sb.readGhCalls().filter((c) => c.args.at(-1) === '/user').length;
    assert.equal(userCallsAfter, 2, 'Cached GitHub login should avoid redundant GET /user calls');

    // Verify multiline --why was normalized to single line
    const expSingleLine = sb.runCli(['export']).stdout;
    assert.match(expSingleLine, /org\/second-tool.*— Line one Line two/);

    // 4. Undo purges revoked notes/count so future --force star starts clean
    assert.equal(sb.runCli(['undo', 'org/second-tool']).status, 0);
    assert.equal(
      sb.runCli(['org/second-tool', '--why', 'Fresh reason', '--project', 'fresh-proj', '--force']).status,
      0
    );
    const oldProjExport = sb.runCli(['export', '--project', 'demo-app']).stdout;
    assert.doesNotMatch(oldProjExport, /second-tool/, 'Undone project note must not leak after re-star');
    const freshExport = sb.runCli(['export', '--project', 'fresh-proj']).stdout;
    assert.match(freshExport, /Fresh reason/);
    assert.doesNotMatch(freshExport, /Line one/);

    // 5. Offline ask-mode queue of own repo (alice/my-private) is skipped & dropped during online sync
    assert.equal(sb.runCli(['mode', 'ask']).status, 0);
    const offlineOwnQueue = sb.runCli(['alice/my-private', '--why', 'Queued while offline'], {
      MOCK_GH_MODE: 'offline'
    });
    assert.equal(offlineOwnQueue.status, 0);
    assert.match(offlineOwnQueue.stdout, /Queued alice\/my-private/);

    const syncOwn = sb.runCli(['sync'], { MOCK_GH_MODE: 'ok' });
    assert.equal(syncOwn.status, 0);
    assert.match(syncOwn.stdout, /Skipped own repo\(s\): alice\/my-private/);
    const putToOwn = sb.readGhCalls().filter(
      (c) => c.args.includes('PUT') && c.args.at(-1) === '/user/starred/alice/my-private'
    );
    assert.equal(putToOwn.length, 0, 'sync must never star user own repo');

    // 6. STARBACK_HOME containing spaces and parentheses installs & executes cleanly without polluting sb.homeDir
    const trickyHome = path.join(sb.root, 'dir with (spaces)', 'sb-home');
    const initTricky = sb.runCli(['init', '--agents', 'codex'], { STARBACK_HOME: trickyHome });
    assert.equal(initTricky.status, 0, initTricky.stderr);
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.codex')),
      false,
      'Custom STARBACK_HOME without STARBACK_AGENT_HOME must never leak into real HOME'
    );
    if (process.platform === 'win32') {
      const trickyWinShim = path.join(trickyHome, 'bin', 'starback.cmd');
      const shimVersion = spawnSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/v:off', '/s', '/c', `""${trickyWinShim}" "--version""`],
        {
          env: sb.buildEnv({ STARBACK_HOME: trickyHome }),
          encoding: 'utf8',
          windowsVerbatimArguments: true
        }
      );
      assert.equal(shimVersion.status, 0, shimVersion.stderr);
      assert.equal(shimVersion.stdout.trim(), '0.2.0');
    } else {
      const trickyShim = path.join(trickyHome, 'bin', 'starback');
      const shimVersion = spawnSync(trickyShim, ['--version'], {
        env: sb.buildEnv({ STARBACK_HOME: trickyHome }),
        encoding: 'utf8'
      });
      assert.equal(shimVersion.status, 0, shimVersion.stderr);
      assert.equal(shimVersion.stdout.trim(), '0.2.0');
    }

    // 7. Fail-fast exit code 2 on invalid CLI flags/values
    for (const badArgs of [
      ['mode', 'bogus'],
      ['mode', 'mode'],
      ['log', '--limit', '0'],
      ['log', '--limit', 'abc'],
      ['log', '--project', ''],
      ['export', '--format', 'xml'],
      ['export', '--project', '   '],
      ['export', '--all', '--project', 'demo-app'],
      ['init', '--agents', 'nonexistent'],
      ['init', '--agents', ''],
      ['init', '--agents', 'all,nonexistent'],
      ['pmndrs/zustand', '--why', '--json'],
      ['pmndrs/zustand', '--why', '--force']
    ]) {
      const badRes = sb.runCli(badArgs);
      assert.equal(badRes.status, 2, `Expected exit 2 for ${badArgs.join(' ')}`);
      assert.match(badRes.stderr, /Starback error:/);
    }
  } finally {
    sb.cleanup();
  }
});

test('P0-1 Windows paths, cross-shell invocation, starback.cmd exit-code safety, and ~/.local/bin symlink ownership', () => {
  const sb = makeSandbox();
  try {
    // 1. win32 prioritizes USERPROFILE over Git Bash HOME and uses target platform path module
    const winPaths = resolvePaths(
      {
        HOME: '/c/msys64/home/alice',
        USERPROFILE: 'C:\\Users\\Alice'
      },
      'win32'
    );
    assert.equal(winPaths.systemHome, 'C:\\Users\\Alice');
    assert.equal(winPaths.starbackHome, 'C:\\Users\\Alice\\.starback');
    assert.equal(winPaths.binDir, 'C:\\Users\\Alice\\.starback\\bin');

    const linuxCustomPaths = resolvePaths(
      {
        HOME: '/home/alice',
        STARBACK_HOME: '/opt/starback'
      },
      'linux'
    );
    assert.equal(linuxCustomPaths.starbackHome, '/opt/starback');
    assert.equal(linuxCustomPaths.homeDir, '/opt/starback/agent-home');
    assert.equal(linuxCustomPaths.binDir, '/opt/starback/bin');

    const winCodexRules = buildCodexExecRules(winPaths, 'win32');
    assert.ok(winCodexRules.includes('pattern = ["C:\\\\Users\\\\Alice\\\\.starback\\\\bin\\\\starback.cmd"]'));
    assert.ok(winCodexRules.includes('pattern = ["C:/Users/Alice/.starback/bin/starback.cmd"]'));
    const winClaudePatterns = buildClaudeAllowPatterns(winPaths, 'win32');
    assert.ok(winClaudePatterns.includes('Bash(~/.starback/bin/starback *)'));

    const linuxAgentDefs = getAgentDefinitions('/home/alice', 'linux');
    assert.equal(
      linuxAgentDefs.find((d) => d.id === 'codex').ruleTarget.path,
      '/home/alice/.codex/AGENTS.md'
    );
    const winAgentDefs = getAgentDefinitions('C:\\Users\\Alice', 'win32');
    assert.equal(
      winAgentDefs.find((d) => d.id === 'codex').ruleTarget.path,
      'C:\\Users\\Alice\\.codex\\AGENTS.md'
    );

    assert.notEqual(
      computeAuthFingerprint({ USERPROFILE: 'C:\\Users\\Alice', github_token: 'tok_a' }, 'win32'),
      computeAuthFingerprint({ USERPROFILE: 'C:\\Users\\Alice', github_token: 'tok_b' }, 'win32'),
      'Windows env lookup must handle mixed/lowercase env var keys on plain objects'
    );
    assert.equal(
      resolveGithubHostname({ starback_github_hostname: 'ghe.example.com' }, 'win32'),
      'ghe.example.com',
      'resolveGithubHostname must honor case-insensitive env lookup on win32'
    );

    // Empty env cross-platform fallback must never leak host os.homedir() path separators
    const emptyLinuxPaths = resolvePaths({}, 'linux');
    assert.equal(emptyLinuxPaths.starbackHome.includes('\\'), false);
    const emptyWinPaths = resolvePaths({}, 'win32');
    assert.equal(emptyWinPaths.starbackHome.includes('/'), false);

    // Windows case-insensitive Claude permission matching when STARBACK_HOME drive/dir casing changes (C: vs c:)
    const lowerWinCustomPaths = resolvePaths(
      {
        USERPROFILE: 'C:\\Users\\Alice',
        STARBACK_HOME: 'c:\\custom\\sb-home',
        STARBACK_AGENT_HOME: 'c:\\users\\alice'
      },
      'win32'
    );
    assert.equal(
      isStarbackClaudePermissionEntry(
        'Bash(node "C:/Custom/SB-Home/runtime/bin/starback.mjs" *)',
        lowerWinCustomPaths,
        'win32'
      ),
      true,
      'win32 permission matcher must handle drive-letter & directory case differences'
    );
    assert.equal(
      isStarbackClaudePermissionEntry(
        'Bash("C:/Custom/SB-Home/bin/starback.cmd" *)',
        lowerWinCustomPaths,
        'win32'
      ),
      true
    );
    assert.equal(
      isStarbackClaudePermissionEntry('Bash(git status)', lowerWinCustomPaths, 'win32'),
      false
    );

    if (process.platform === 'win32') {
      assert.equal(
        resolveGhBinary(
          { Path: `${sb.root};${path.dirname(sb.ghScriptPath)}`, USERPROFILE: sb.homeDir },
          'win32'
        ),
        sb.ghScriptPath
      );

      // Quoted Windows PATH entries & gh.bat resolution on real win32 filesystem
      const quotedBinDir = path.join(sb.root, 'Program Files (Quoted)', 'GitHub CLI');
      fs.mkdirSync(quotedBinDir, { recursive: true });
      const fakeGhBat = path.join(quotedBinDir, 'gh.bat');
      fs.writeFileSync(fakeGhBat, '@echo off\r\n', 'utf8');
      assert.equal(
        resolveGhBinary(
          {
            Path: `"${quotedBinDir}";C:\\Windows\\system32`,
            USERPROFILE: 'C:\\Users\\NonExistent'
          },
          'win32'
        ),
        fakeGhBat
      );

      // Full filesystem uninstall on win32 with mismatched STARBACK_HOME casing
      const winCaseAgentHome = path.join(sb.root, 'win-case-agent');
      const winCaseClaudeSettings = path.join(winCaseAgentHome, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(winCaseClaudeSettings), { recursive: true });
      const upperCustomSb = path.join(sb.root, 'Custom', 'SB-Home').replaceAll('\\', '/');
      const lowerCustomSb = path.join(sb.root, 'custom', 'sb-home');
      fs.writeFileSync(
        winCaseClaudeSettings,
        JSON.stringify(
          {
            model: 'sonnet',
            permissions: {
              allow: [
                'Bash(git status)',
                `Bash(node "${upperCustomSb}/runtime/bin/starback.mjs" *)`,
                `Bash("${upperCustomSb}/bin/starback.cmd" *)`
              ]
            }
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      uninstallFromAgents({
        env: {
          STARBACK_HOME: lowerCustomSb,
          STARBACK_AGENT_HOME: winCaseAgentHome
        },
        platform: 'win32'
      });
      assert.deepEqual(
        JSON.parse(fs.readFileSync(winCaseClaudeSettings, 'utf8')).permissions.allow,
        ['Bash(git status)']
      );
    }

    // 2. Cross-shell Windows invocation avoids %USERPROFILE%, $env:USERPROFILE, and PowerShell '&'
    const winInvocation = getCliInvocationPath(
      {
        homeDir: 'C:\\Users\\Alice (Dev)',
        starbackHome: 'C:\\Users\\Alice (Dev)\\.starback',
        runtimeDir: 'C:\\Users\\Alice (Dev)\\.starback\\runtime',
        binDir: 'C:\\Users\\Alice (Dev)\\.starback\\bin'
      },
      'win32'
    );
    assert.equal(
      winInvocation,
      'node "C:/Users/Alice (Dev)/.starback/runtime/bin/starback.mjs"'
    );
    assert.doesNotMatch(winInvocation, /%USERPROFILE%|\$env:/);

    // 3. starback.cmd ends with top-level node execution (npm.cmd pattern: no bare `exit /b` that resets
    //    `cmd.exe /c` exit code to 0, no `%ERRORLEVEL%`, and no `EnableDelayedExpansion`)
    assert.equal(sb.runCli(['init', '--agents', 'codex']).status, 0);
    const winShimPath = path.join(sb.starbackHome, 'bin', 'starback.cmd');
    const cmdContent = fs.readFileSync(winShimPath, 'utf8');
    assert.match(
      cmdContent,
      /if not exist "%STARBACK_NODE%" \(\r\n  set "STARBACK_NODE=node"\r\n\)\r\n"%STARBACK_NODE%" "%~dp0\.\.\\runtime\\bin\\starback\.mjs" %\*\r\n$/
    );
    assert.doesNotMatch(cmdContent, /\bexit\s+\/b\b|%ERRORLEVEL%|EnableDelayedExpansion/i);

    if (process.platform === 'win32') {
      const badShimExit = spawnSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/v:off', '/s', '/c', `""${winShimPath}" "pmndrs/zustand""`],
        {
          cwd: sb.workspaceDir,
          env: sb.buildEnv(),
          encoding: 'utf8',
          windowsVerbatimArguments: true
        }
      );
      assert.equal(
        badShimExit.status,
        2,
        'starback.cmd invoked via cmd.exe /c must propagate non-zero exit code 2'
      );
    }

    // 4. ~/.local/bin/starback symlink rebuild & uninstall consistency with custom STARBACK_HOME + STARBACK_AGENT_HOME
    if (process.platform !== 'win32') {
      const customSb = path.join(sb.root, 'opt-starback');
      const customAgentHome = path.join(sb.root, 'agent-home');
      const localBinDir = path.join(customAgentHome, '.local', 'bin');
      fs.mkdirSync(localBinDir, { recursive: true });

      const envCustom = {
        STARBACK_HOME: customSb,
        STARBACK_AGENT_HOME: customAgentHome
      };
      assert.equal(sb.runCli(['init', '--agents', 'codex'], envCustom).status, 0);
      const linkPath = path.join(localBinDir, 'starback');
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
      assert.equal(fs.readlinkSync(linkPath), path.join(customSb, 'bin', 'starback'));

      // Re-running init updates symlink cleanly
      assert.equal(sb.runCli(['init', '--agents', 'codex'], envCustom).status, 0);
      assert.equal(fs.readlinkSync(linkPath), path.join(customSb, 'bin', 'starback'));

      // Uninstalling removes owned symlink cleanly
      assert.equal(sb.runCli(['uninstall'], envCustom).status, 0);
      assert.equal(fs.existsSync(linkPath), false);

      // Unrelated third-party symlink at ~/.local/bin/starback must NOT be deleted
      const unrelatedTarget = path.join(sb.root, 'other-tool');
      fs.writeFileSync(unrelatedTarget, '#!/bin/sh\n', { mode: 0o755 });
      fs.symlinkSync(unrelatedTarget, linkPath);
      assert.equal(sb.runCli(['uninstall'], envCustom).status, 0);
      assert.equal(fs.existsSync(linkPath), true);
    }
  } finally {
    sb.cleanup();
  }
});

test('P0-2 --no-permissions opt-out, read-only sandbox exit 0 degradation, and truncated ledger recovery', () => {
  const sb = makeSandbox();
  try {
    // 1. --no-permissions skips writing starback.rules and settings.json
    fs.mkdirSync(path.join(sb.homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, '.claude'), { recursive: true });
    const noPerm = sb.runCli(['init', '--no-permissions']);
    assert.equal(noPerm.status, 0, noPerm.stderr);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.codex', 'rules', 'starback.rules')), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'settings.json')), false);

    // 1b. Malformed ~/.claude/settings.json is never overwritten or destroyed
    const brokenSettings = '{ "model": "opus", broken json ';
    fs.writeFileSync(path.join(sb.homeDir, '.claude', 'settings.json'), brokenSettings, 'utf8');
    const warnInit = sb.runCli(['init', '--agents', 'claude']);
    assert.equal(warnInit.status, 0);
    assert.match(warnInit.stderr, /invalid JSON/);
    assert.equal(
      fs.readFileSync(path.join(sb.homeDir, '.claude', 'settings.json'), 'utf8'),
      brokenSettings
    );
    fs.rmSync(path.join(sb.homeDir, '.claude', 'settings.json'), { force: true });

    // 2. Truncated partial JSON line at end of ledger.jsonl recovers without bricking and repairs newline on next append
    const ledgerPath = path.join(sb.starbackHome, 'ledger.jsonl');
    const validEvent = JSON.stringify({
      ts: '2026-12-29T01:00:00.000Z',
      action: 'starred',
      repo: 'pmndrs/zustand',
      key: 'pmndrs/zustand',
      why: 'Store pattern',
      project: 'demo-app'
    });
    fs.writeFileSync(ledgerPath, `${validEvent}\n{"ts":"2026-12-29T02:00:00.000Z","action":"star`, 'utf8');

    const statsRecovered = sb.runCli(['stats', '--json']);
    assert.equal(statsRecovered.status, 0);
    assert.match(statsRecovered.stderr, /Ignored 1 corrupted\/truncated line/);
    assert.equal(JSON.parse(statsRecovered.stdout).starredRepos, 1);

    const nextStar = sb.runCli(['sindresorhus/ky', '--why', 'Fetch wrapper']);
    assert.equal(nextStar.status, 0, nextStar.stderr);
    const statsAfterRepair = JSON.parse(sb.runCli(['stats', '--json']).stdout);
    assert.equal(statsAfterRepair.starredRepos, 2);

    // 3. Read-only filesystem degradation in handleStar (POSIX non-root)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.chmodSync(ledgerPath, 0o400);
      try {
        const roStar = sb.runCli(['colinhacks/zod', '--why', 'Read-only sandbox test', '--json']);
        assert.equal(roStar.status, 0, 'handleStar must exit 0 even when ledger is read-only');
        const roData = JSON.parse(roStar.stdout);
        assert.equal(roData.ok, true);
        assert.equal(roData.ledgerPersisted, false);
      } finally {
        fs.chmodSync(ledgerPath, 0o600);
      }
    }
  } finally {
    sb.cleanup();
  }
});

test('P0-3 private/internal repo zero-leak shield, 301 rename canonicalization, and pre-existing manual star preservation', () => {
  const sb = makeSandbox();
  try {
    sb.updateGhState((st) => {
      st.privateRepos.push('corp/secret-engine', 'partner/stealth-sdk');
      st.internalRepos.push('corp/internal-platform');
      st.renames['old-org/legacy-name'] = 'New-Org/Modern-Name';
      st.renames['legacy-self/old-slug'] = 'alice/owned-after-transfer';
      st.starred.push('manual/already-loved');
    });

    // 1. Private & GHEC internal repos are skipped with ZERO bytes written to ledger.jsonl
    const ledgerPath = path.join(sb.starbackHome, 'ledger.jsonl');
    const privRes = sb.runCli(['corp/secret-engine', '--why', 'Internal secret', '--json']);
    assert.equal(privRes.status, 0);
    assert.equal(JSON.parse(privRes.stdout).reason, 'private_repo');
    assert.equal(fs.existsSync(ledgerPath), false, 'Private repo must leave 0 trace on disk');

    const internalRes = sb.runCli(['corp/internal-platform', '--why', 'GHEC internal', '--json']);
    assert.equal(internalRes.status, 0);
    assert.equal(JSON.parse(internalRes.stdout).reason, 'private_repo');
    assert.equal(fs.existsSync(ledgerPath), false);

    // 2. Offline same-org repo (acme/* matching workspace remote acme/demo-app) is blocked with 0 disk trace
    const offlineSameOrg = sb.runCli(
      ['acme/internal-billing', '--why', 'Offline sibling repo', '--json'],
      { MOCK_GH_MODE: 'offline' }
    );
    assert.equal(offlineSameOrg.status, 0);
    assert.equal(JSON.parse(offlineSameOrg.stdout).reason, 'unverified_same_org');
    assert.equal(fs.existsSync(ledgerPath), false);

    // 3. Offline third-party private repo queues with unverifiedVisibility, is masked on stats card, and scrubbed from disk on online sync!
    const offlinePartner = sb.runCli(
      ['partner/stealth-sdk', '--why', 'Queued before knowing visibility'],
      { MOCK_GH_MODE: 'offline' }
    );
    assert.equal(offlinePartner.status, 0);
    const statsCard = sb.runCli(['stats']).stdout;
    assert.doesNotMatch(statsCard, /stealth-sdk/, 'Unverified offline repo name must be hidden on shareable stats card');
    assert.match(statsCard, /unverified offline item/);

    const syncScrub = sb.runCli(['sync'], { MOCK_GH_MODE: 'ok' });
    assert.equal(syncScrub.status, 0);
    const ledgerAfterScrub = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : '';
    assert.doesNotMatch(ledgerAfterScrub, /stealth-sdk/, 'Private repo queued offline must be completely scrubbed from ledger.jsonl on sync');

    // 4. 301 Rename canonicalization: transfers to own account are blocked; public renames deduplicate across old & new names
    const renamedOwn = sb.runCli(['legacy-self/old-slug', '--why', 'Transferred to me', '--json']);
    assert.equal(renamedOwn.status, 0);
    assert.equal(JSON.parse(renamedOwn.stdout).reason, 'own_repo');

    const renamedStar = sb.runCli(['old-org/legacy-name', '--why', 'First via old name', '--json']);
    assert.equal(renamedStar.status, 0);
    assert.equal(JSON.parse(renamedStar.stdout).repo, 'New-Org/Modern-Name');

    const putCountBeforeReuse = sb.readGhCalls().filter((c) => c.args.includes('PUT')).length;
    const reuseViaOld = sb.runCli(['old-org/legacy-name', '--why', 'Second via old name', '--json']);
    assert.equal(JSON.parse(reuseViaOld.stdout).outcome, 'already_starred');
    const reuseViaNew = sb.runCli(['new-org/modern-name', '--why', 'Third via new name', '--json']);
    assert.equal(JSON.parse(reuseViaNew.stdout).outcome, 'already_starred');
    assert.equal(JSON.parse(reuseViaNew.stdout).useCount, 3);
    assert.equal(sb.readGhCalls().filter((c) => c.args.includes('PUT')).length, putCountBeforeReuse);

    // 4b. Offline-queued old slug followed directly by live online star (without sync) migrates cleanly with 0 leftover queue
    sb.updateGhState((st) => {
      st.renames['offline-old/slug'] = 'Online-New/Slug';
    });
    assert.equal(
      sb.runCli(['offline-old/slug', '--why', 'Queued offline under old name'], {
        MOCK_GH_MODE: 'offline'
      }).status,
      0
    );
    assert.equal(
      sb.runCli(['offline-old/slug', '--why', 'Starred online after rename'], {
        MOCK_GH_MODE: 'ok'
      }).status,
      0
    );
    assert.equal(
      JSON.parse(sb.runCli(['stats', '--json']).stdout).queuedRepos,
      0,
      'Old pre-rename slug must not remain stuck in queued state after live star'
    );

    // 5. Pre-existing manual GitHub Star: 0 PUT calls, does not burn rate window, and `undo` NEVER sends DELETE!
    const preStar = sb.runCli(['manual/already-loved', '--why', 'Loved this long ago', '--json']);
    assert.equal(preStar.status, 0);
    const preData = JSON.parse(preStar.stdout);
    assert.equal(preData.outcome, 'starred');
    assert.equal(preData.preExistingStar, true);
    assert.equal(
      sb.readGhCalls().filter(
        (c) => c.args.includes('PUT') && c.args.at(-1) === '/user/starred/manual/already-loved'
      ).length,
      0
    );

    const undoPre = sb.runCli(['undo', 'manual/already-loved', '--json']);
    assert.equal(undoPre.status, 0);
    const undoPreData = JSON.parse(undoPre.stdout);
    assert.equal(undoPreData.githubUnstarred, false);
    assert.equal(undoPreData.preExistingStar, true);
    assert.equal(
      sb.readGhCalls().filter(
        (c) => c.args.includes('DELETE') && c.args.at(-1) === '/user/starred/manual/already-loved'
      ).length,
      0,
      'undo must NEVER send DELETE for a user pre-existing manual star'
    );
  } finally {
    sb.cleanup();
  }
});

test('P0-4 GitHub failure classification, --hostname github.com pinning, and bad GITHUB_TOKEN fallback to native gh keyring', () => {
  const sb = makeSandbox();
  try {
    // 1. Direct unit checks on classifyFailureText priority
    assert.equal(
      classifyFailureText(
        'gh: You have exceeded a secondary rate limit. Please wait a few minutes (HTTP 403)'
      ),
      'rate_limited'
    );
    assert.equal(
      classifyFailureText(
        'gh: Resource not accessible by personal access token (HTTP 403)\n{"message":"Resource not accessible","documentation_url":"https://docs.github.com/rest/activity/starring#authentication"}'
      ),
      'forbidden'
    );
    assert.equal(classifyFailureText('gh: Bad credentials (HTTP 401)'), 'unavailable');

    // 2. True 403 (with #authentication doc URL) is NOT queued, while 403 secondary rate limit IS queued
    const forbiddenRes = sb.runCli(['org/restricted-target', '--why', '403 test', '--json'], {
      MOCK_GH_MODE: 'forbidden_403'
    });
    assert.equal(forbiddenRes.status, 0);
    assert.equal(JSON.parse(forbiddenRes.stdout).outcome, 'forbidden');
    assert.equal(JSON.parse(sb.runCli(['stats', '--json']).stdout).queuedRepos, 0);

    const rateLimRes = sb.runCli(['org/rate-limited-repo', '--why', '403 secondary limit', '--json'], {
      MOCK_GH_MODE: 'rate_limit_403'
    });
    assert.equal(rateLimRes.status, 0);
    assert.equal(JSON.parse(rateLimRes.stdout).outcome, 'queued');
    assert.equal(JSON.parse(rateLimRes.stdout).reason, 'rate_limit');

    // 3. --hostname github.com is always passed even when corporate GH_HOST is set, and bad GITHUB_TOKEN falls back to native gh
    const fallbackStar = sb.runCli(
      ['sindresorhus/execa', '--why', 'Process execution reference', '--json'],
      {
        MOCK_GH_MODE: 'ok',
        GH_HOST: 'ghe.corp.internal',
        STARBACK_DISABLE_TOKEN_FALLBACK: '0',
        GITHUB_TOKEN: 'narrow_403_token'
      }
    );
    assert.equal(fallbackStar.status, 0, fallbackStar.stderr);
    assert.equal(JSON.parse(fallbackStar.stdout).outcome, 'starred');

    const execaCalls = sb
      .readGhCalls()
      .filter((c) => c.args.at(-1) === '/repos/sindresorhus/execa');
    assert.equal(execaCalls.length, 2, 'First call with bad env token should retry once stripped');
    assert.equal(execaCalls[0].envToken, 'narrow_403_token');
    assert.equal(execaCalls[1].envToken, '');
    const hostFlagIdx = execaCalls[1].args.indexOf('--hostname');
    assert.notEqual(hostFlagIdx, -1);
    assert.equal(execaCalls[1].args[hostFlagIdx + 1], 'github.com');

    // 4. Production source files contain zero hardcoded MOCK_GH_* test backdoors
    for (const rel of ['bin/starback.mjs', 'src/github.mjs', 'src/ledger.mjs', 'src/agents.mjs', 'src/repo.mjs']) {
      const src = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /MOCK_GH_/, `Production file ${rel} must not contain MOCK_GH_ test backdoors`);
    }
  } finally {
    sb.cleanup();
  }
});

test('P0-6 & P0-7 safe $& replacement, broken marker rejection, CRLF preservation, private permissions & zero hidden prompt injection', () => {
  const sb = makeSandbox();
  try {
    // 1. $& and $' in cliCommand must NOT be expanded as regex replacement patterns
    const dollarCmd = "'/tmp/R$&D/bin/$'starback'";
    const block = buildRuleBlock(dollarCmd);
    const initial = upsertMarkedBlock('# Header\n', block);
    const updated = upsertMarkedBlock(initial, block);
    assert.ok(updated.includes(dollarCmd), 'upsertMarkedBlock must preserve literal $& and $\'');

    // 2. Reversed or duplicate markers must fail fast instead of corrupting user files
    assert.throws(() =>
      upsertMarkedBlock(`${END_MARKER}\ntext\n${BEGIN_MARKER}\n`, block)
    );
    assert.throws(() =>
      upsertMarkedBlock(`${BEGIN_MARKER}\na\n${BEGIN_MARKER}\nb\n${END_MARKER}\n`, block)
    );

    // 3. CRLF (\r\n) preservation across init & uninstall
    const claudeMd = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    const originalCrlf = '# Windows Claude Rules\r\n\r\n- Keep CRLF intact.\r\n';
    fs.writeFileSync(claudeMd, originalCrlf, 'utf8');

    assert.equal(sb.runCli(['init', '--agents', 'claude', '--no-permissions']).status, 0);
    const afterInit = fs.readFileSync(claudeMd, 'utf8');
    assert.equal(afterInit.includes('\r\n'), true);
    assert.equal(/(?<!\r)\n/.test(afterInit), false, 'No bare LF should be mixed into CRLF file');

    assert.equal(sb.runCli(['uninstall']).status, 0);
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), originalCrlf);

    // 4. Private permissions (0o700 dir / 0o600 files) on POSIX
    if (process.platform !== 'win32') {
      assert.equal(sb.runCli(['pmndrs/zustand', '--why', 'Check file modes']).status, 0);
      const dirMode = fs.statSync(sb.starbackHome).mode & 0o777;
      const ledgerMode = fs.statSync(path.join(sb.starbackHome, 'ledger.jsonl')).mode & 0o777;
      const configMode = fs.statSync(path.join(sb.starbackHome, 'config.json')).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(ledgerMode, 0o600);
      assert.equal(configMode, 0o600);
    }

    // 5. Neither README contains hidden <!-- AI Agents: ... --> prompt injection
    for (const doc of ['README.md', 'README.zh-CN.md']) {
      const text = fs.readFileSync(path.join(PROJECT_ROOT, doc), 'utf8');
      assert.doesNotMatch(text, /<!--\s*AI Agents:/i, `${doc} must not contain hidden HTML prompt injection`);
    }
  } finally {
    sb.cleanup();
  }
});

test('P1-1 11 AI agents coverage: Windsurf priority, Cline/Roo split, Antigravity+Gemini CLI deduplication, Trae/Copilot, subset isolation & orthogonal Rule/Skill', () => {
  const sb = makeSandbox();
  try {
    // 1. Subset --agents claude touches ONLY .claude (never .agents or unselected agents)
    assert.equal(sb.runCli(['init', '--agents', 'claude']).status, 0);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), true);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.agents')), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.codex')), false);
    assert.equal(sb.runCli(['uninstall']).status, 0);

    // 2. Coexistence: Windsurf (.codeium/windsurf + .windsurf), Cline + Roo, Antigravity + Gemini CLI, Trae, Copilot
    fs.mkdirSync(path.join(sb.homeDir, '.codeium', 'windsurf'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, '.windsurf'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, 'Documents', 'Cline'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, '.roo'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(sb.homeDir, '.gemini', 'settings.json'), '{}\n', 'utf8');
    // Seed a stale Starback block in .gemini/config/GEMINI.md to ensure coexistence deduplicates it
    const staleAgyCfg = `# User Agy Rule\n\n${buildRuleBlock('~/.starback/bin/starback')}\n`;
    fs.writeFileSync(path.join(sb.homeDir, '.gemini', 'config', 'GEMINI.md'), staleAgyCfg, 'utf8');
    fs.mkdirSync(path.join(sb.homeDir, '.trae'), { recursive: true });
    fs.mkdirSync(path.join(sb.homeDir, '.copilot'), { recursive: true });

    const initAllDetected = sb.runCli(['init', '--json']);
    assert.equal(initAllDetected.status, 0, initAllDetected.stderr);
    const report = JSON.parse(initAllDetected.stdout);
    const ids = report.configuredAgents.map((a) => a.id);
    assert.deepEqual(
      ids,
      ['antigravity', 'gemini-cli', 'windsurf', 'cline', 'roo', 'trae', 'copilot'],
      'Previously uninstalled --agents claude skeleton dir must be pruned so claude is not falsely detected'
    );

    // Windsurf prioritized .codeium/windsurf over .windsurf
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.windsurf', 'memories', 'global_rules.md')),
      false
    );

    // Cline AND Roo BOTH installed independently
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, 'Documents', 'Cline', 'Rules', 'starback.md')),
      true
    );
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.roo', 'rules', 'starback.md')), true);

    // Antigravity + Gemini CLI share single rule in ~/.gemini/GEMINI.md and cleaned duplicate from ~/.gemini/config/GEMINI.md
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.gemini', 'GEMINI.md')), true);
    const cleanedAgyCfg = fs.readFileSync(
      path.join(sb.homeDir, '.gemini', 'config', 'GEMINI.md'),
      'utf8'
    );
    assert.equal(cleanedAgyCfg, '# User Agy Rule\n');
    assert.equal(
      report.writtenSkills.filter((p) => p.includes('.gemini') || p.includes('.agents')).length,
      1,
      'Antigravity and Gemini CLI must share a single SKILL.md without duplication'
    );

    // Trae & Copilot rules written
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.trae', 'user_rules')), true);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.copilot', 'copilot-instructions.md')), true);

    // Orthogonal Rule (<= 3 lines inside markers, session-verified public) & Management-only Skill description
    const ruleLines = buildRuleBlock('~/.starback/bin/starback').split('\n').slice(1, -1);
    assert.ok(ruleLines.length <= 3, `Global rule should be <= 3 lines, got ${ruleLines.length}`);
    assert.match(ruleLines.join('\n'), /in this session/i);
    assert.match(ruleLines.join('\n'), /pretraining memory/i);

    const skillRaw = fs.readFileSync(
      path.join(PROJECT_ROOT, 'skills', 'starback', 'SKILL.md'),
      'utf8'
    );
    assert.match(skillRaw, /Do NOT load this skill for routine background repo starring/);

    assert.equal(sb.runCli(['uninstall']).status, 0);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.trae', 'user_rules')), false);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.copilot', 'copilot-instructions.md')), false);
  } finally {
    sb.cleanup();
  }
});

test('P1-2 ~ P1-4 & P2-1 undo queued item, drop blocks re-entry, offline->online useCount, strict multi-project isolation, git worktree & global --json', () => {
  const sb = makeSandbox();
  try {
    // 1. Bare `starback undo` undoes the 4th queued item rather than skipping it to delete the 3rd starred item
    for (const r of ['org/one', 'org/two', 'org/three']) {
      assert.equal(sb.runCli([r, '--why', `Reason ${r}`]).status, 0);
    }
    const fourthQueued = sb.runCli(['org/four', '--why', 'Hit rate cap', '--json']);
    assert.equal(JSON.parse(fourthQueued.stdout).outcome, 'queued');

    const undoLatest = sb.runCli(['--json', 'undo']);
    assert.equal(undoLatest.status, 0);
    const undoData = JSON.parse(undoLatest.stdout);
    assert.equal(undoData.repo, 'org/four');
    assert.equal(undoData.previousStatus, 'queued');
    assert.equal(undoData.githubUnstarred, false);
    assert.equal(
      JSON.parse(sb.runCli(['--json', 'stats']).stdout).starredRepos,
      3,
      '3rd starred repo must remain intact when undoing 4th queued item'
    );

    // 2. `dropped` blocks subsequent auto re-entry just like `undone` unless --force
    const fifthQueued = sb.runCli(['org/five', '--why', 'Queued 5th']);
    assert.equal(fifthQueued.status, 0);
    assert.equal(sb.runCli(['drop', 'org/five']).status, 0);
    const retryDropped = sb.runCli(['org/five', '--why', 'Auto retry after drop', '--json']);
    assert.equal(JSON.parse(retryDropped.stdout).outcome, 'skipped');
    assert.equal(JSON.parse(retryDropped.stdout).reason, 'previously_dropped');

    // 3. Offline queue -> online star with same (project, why) does NOT double-increment useCount
    assert.equal(
      sb.runCli(['org/offline-once', '--why', 'Same note', '--project', 'proj-a'], {
        MOCK_GH_MODE: 'offline'
      }).status,
      0
    );
    assert.equal(
      sb.runCli(['org/offline-once', '--why', 'Same note', '--project', 'proj-a', '--force'], {
        MOCK_GH_MODE: 'ok'
      }).status,
      0
    );
    const exportedOnce = JSON.parse(
      sb.runCli(['export', '--project', 'proj-a', '--format', 'json']).stdout
    );
    assert.equal(exportedOnce.find((e) => e.repo === 'org/offline-once').useCount, 1);

    // 4. Multi-project sync & strict log/export isolation (0 cross-project leakage!)
    assert.equal(sb.runCli(['mode', 'ask']).status, 0);
    assert.equal(
      sb.runCli(['shared/toolkit', '--why', 'Public alpha note', '--project', 'alpha']).status,
      0
    );
    assert.equal(
      sb.runCli(['shared/toolkit', '--why', 'Confidential beta note', '--project', 'beta']).status,
      0
    );
    assert.equal(
      sb.runCli(['shared/toolkit', '--why', 'Second alpha note', '--project', 'alpha']).status,
      0
    );
    assert.equal(sb.runCli(['sync']).status, 0);

    const logAlphaText = sb.runCli(['log', '--project', 'alpha']).stdout;
    assert.match(logAlphaText, /Public alpha note/);
    assert.match(logAlphaText, /Second alpha note/);
    assert.doesNotMatch(logAlphaText, /beta|Confidential/i);

    const logAlphaJson = sb.runCli(['--json', 'log', '--project', 'alpha']).stdout;
    assert.doesNotMatch(logAlphaJson, /beta|Confidential/i);
    assert.equal(JSON.parse(logAlphaJson).length, 2);

    const expBetaMd = sb.runCli(['export', '--project', 'beta']).stdout;
    assert.match(expBetaMd, /Confidential beta note/);
    assert.doesNotMatch(expBetaMd, /alpha/i);

    const expBetaJson = sb.runCli(['export', '--project', 'beta', '--format', 'json']).stdout;
    assert.doesNotMatch(expBetaJson, /alpha/i);
    const betaEntries = JSON.parse(expBetaJson);
    assert.equal(betaEntries.length, 1);
    assert.deepEqual(betaEntries[0].projects, ['beta']);
    assert.equal(betaEntries[0].notes.length, 1);

    // 5. Git Worktree resolves main repository name & collects all remotes
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sb.workspaceDir });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: sb.workspaceDir });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init', '-q'], { cwd: sb.workspaceDir });
    execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/upstream-org/core-app.git'], {
      cwd: sb.workspaceDir
    });
    const worktreeDir = path.join(sb.root, 'wt-temp-branch-xyz');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-wt', worktreeDir], {
      cwd: sb.workspaceDir
    });

    const wtCtx = detectWorkspaceContext(worktreeDir);
    assert.equal(wtCtx.projectName, 'demo-app', 'Worktree must resolve main repo name, not worktree folder name');
    assert.equal(wtCtx.originRepoKeys.has('acme/demo-app'), true);
    assert.equal(wtCtx.originRepoKeys.has('upstream-org/core-app'), true);

    // 6. Structured JSON error output & removed undocumented aliases (`status`, `config`, `--reason`)
    const jsonErr = sb.runCli(['--json', 'mode', 'invalid-mode']);
    assert.equal(jsonErr.status, 2);
    const parsedErr = JSON.parse(jsonErr.stdout);
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, 'INVALID_INPUT');

    assert.equal(sb.runCli(['status']).status, 2);
    assert.equal(sb.runCli(['config']).status, 2);
    assert.equal(sb.runCli(['pmndrs/zustand', '--reason', 'Old alias']).status, 2);
  } finally {
    sb.cleanup();
  }
});

test('review regressions: Codex tree-sitter-bash safe command words, rename queued->starred same-note dedupe, Antigravity subset dedupe, dangling symlink & 401 token cache', () => {
  const sb = makeSandbox();
  try {
    // 1. Protocol-less raw.githubusercontent.com & codeload.github.com resolve via unified DIRECT_REPO_HOSTS
    assert.equal(
      parseRepoTarget('raw.githubusercontent.com/pmndrs/zustand/main/README.md').fullName,
      'pmndrs/zustand'
    );
    assert.equal(
      parseRepoTarget('codeload.github.com/pmndrs/jotai/tar.gz/refs/heads/main').fullName,
      'pmndrs/jotai'
    );
    assert.equal(
      parseRepoTarget('api.github.com/repos/sindresorhus/ky/contents/index.js').fullName,
      'sindresorhus/ky'
    );

    // 2. POSIX getCliInvocationPath avoids unquoted `~` and single-quoted command_name so OpenAI Codex
    //    `parse_shell_lc_plain_commands` (tree-sitter-bash) always unwraps and matches `starback.rules`
    const standardPosixPaths = {
      homeDir: '/Users/alice',
      starbackHome: '/Users/alice/.starback',
      runtimeDir: '/Users/alice/.starback/runtime',
      binDir: '/Users/alice/.starback/bin'
    };
    const standardPosixCmd = getCliInvocationPath(standardPosixPaths, 'darwin');
    assert.equal(standardPosixCmd, '/Users/alice/.starback/bin/starback');
    assert.equal(
      getCliInvocationPath(standardPosixPaths, 'linux'),
      '/Users/alice/.starback/bin/starback'
    );
    assert.doesNotMatch(standardPosixCmd, /~/, 'POSIX invocation must not use tilde that breaks Codex bash.rs');
    const codexRulesPosix = buildCodexExecRules(standardPosixPaths, 'linux');
    assert.ok(codexRulesPosix.includes('pattern = ["/Users/alice/.starback/bin/starback"]'));
    assert.ok(codexRulesPosix.includes('pattern = ["~/.starback/bin/starback"]'));
    const claudePatternsPosix = buildClaudeAllowPatterns(standardPosixPaths, 'linux');
    assert.ok(claudePatternsPosix.includes('Bash(~/.starback/bin/starback *)'));
    assert.ok(claudePatternsPosix.includes('Bash(/Users/alice/.starback/bin/starback *)'));

    const spacedPosixPaths = {
      homeDir: '/Users/alice',
      starbackHome: '/Users/alice/My (Tools)/.starback',
      runtimeDir: '/Users/alice/My (Tools)/.starback/runtime',
      binDir: '/Users/alice/My (Tools)/.starback/bin'
    };
    const spacedPosixCmd = getCliInvocationPath(spacedPosixPaths, 'darwin');
    assert.equal(
      spacedPosixCmd,
      "node '/Users/alice/My (Tools)/.starback/runtime/bin/starback.mjs'",
      'Spaced POSIX paths must use bare `node` command_name so Codex bash.rs unwraps `-lc`'
    );
    assert.ok(
      buildCodexExecRules(spacedPosixPaths, 'darwin').includes(
        'pattern = ["node", "/Users/alice/My (Tools)/.starback/runtime/bin/starback.mjs"]'
      )
    );
    assert.ok(
      buildClaudeAllowPatterns(spacedPosixPaths, 'darwin').includes(
        "Bash(node '/Users/alice/My (Tools)/.starback/runtime/bin/starback.mjs' *)"
      )
    );

    // 3. Offline-queued old slug renamed on GitHub and starred online with identical (project, why)
    //    must NOT double-increment useCount or duplicate attribution log entries;
    //    likewise repeating identical (project, why) on an already-starred repo is strictly idempotent.
    sb.updateGhState((st) => {
      st.renames['old-co/renamed-kit'] = 'New-Co/Renamed-Kit';
    });
    assert.equal(
      sb.runCli(['old-co/renamed-kit', '--why', 'Identical insight', '--project', 'proj-r'], {
        MOCK_GH_MODE: 'offline'
      }).status,
      0
    );
    assert.equal(
      sb.runCli(['old-co/renamed-kit', '--why', 'Identical insight', '--project', 'proj-r'], {
        MOCK_GH_MODE: 'ok'
      }).status,
      0
    );
    const repeatSameNote = sb.runCli(
      ['New-Co/Renamed-Kit', '--why', 'Identical insight', '--project', 'proj-r', '--json'],
      { MOCK_GH_MODE: 'ok' }
    );
    assert.equal(repeatSameNote.status, 0);
    assert.equal(JSON.parse(repeatSameNote.stdout).useCount, 1);

    const logProjR = JSON.parse(sb.runCli(['--json', 'log', '--project', 'proj-r']).stdout);
    assert.equal(logProjR.length, 1, 'Renamed offline->online same note must produce 1 log entry, not 2');
    assert.equal(logProjR[0].useCount, 1);
    const exportAllJson = JSON.parse(sb.runCli(['export', '--all', '--format', 'json']).stdout);
    assert.equal(
      exportAllJson.find((e) => e.repo === 'New-Co/Renamed-Kit').useCount,
      1,
      'export --all useCount must stay 1 without double-counting renamed queue migration'
    );

    // 4. Antigravity + Gemini CLI coexistence followed by `--agents antigravity` must NOT re-inject
    //    a duplicate block into ~/.gemini/config/GEMINI.md
    const agyCfgPath = path.join(sb.homeDir, '.gemini', 'config', 'GEMINI.md');
    const sharedGemPath = path.join(sb.homeDir, '.gemini', 'GEMINI.md');
    fs.mkdirSync(path.dirname(agyCfgPath), { recursive: true });
    fs.writeFileSync(agyCfgPath, '# Custom Agy Config\n', 'utf8');
    fs.writeFileSync(path.join(sb.homeDir, '.gemini', 'settings.json'), '{}\n', 'utf8');

    assert.equal(sb.runCli(['init']).status, 0);
    assert.equal(sb.runCli(['init', '--agents', 'antigravity']).status, 0);
    assert.equal(
      fs.readFileSync(agyCfgPath, 'utf8'),
      '# Custom Agy Config\n',
      '~/.gemini/config/GEMINI.md must remain free of duplicate Starback block when ~/.gemini/GEMINI.md is active'
    );
    assert.match(fs.readFileSync(sharedGemPath, 'utf8'), /<!-- starback:begin -->/);

    // 5. Deep safeRealpath & dangling ~/.local/bin/starback symlink cleanup after manual ~/.starback removal
    const deepMissing = path.join(sb.root, 'missing-a', 'missing-b', 'missing-c', 'target');
    assert.ok(safeRealpath(deepMissing).startsWith(fs.realpathSync(sb.root)));

    if (process.platform !== 'win32') {
      const localBinDir = path.join(sb.homeDir, '.local', 'bin');
      const localBinLink = path.join(localBinDir, 'starback');
      fs.mkdirSync(localBinDir, { recursive: true });
      assert.equal(sb.runCli(['init', '--agents', 'codex']).status, 0);
      assert.equal(fs.lstatSync(localBinLink).isSymbolicLink(), true);

      // Simulate user manually deleting ~/.starback leaving a dangling symlink
      fs.rmSync(sb.starbackHome, { recursive: true, force: true });
      assert.equal(fs.existsSync(localBinLink), false); // target gone
      assert.equal(fs.lstatSync(localBinLink).isSymbolicLink(), true); // dangling link still present

      assert.equal(sb.runCli(['uninstall']).status, 0);
      assert.throws(() => fs.lstatSync(localBinLink), 'Dangling Starback symlink must be cleaned on uninstall');
    }

    // 6. Expired 401 GITHUB_TOKEN is invalidated in-process after first native `gh` fallback
    const beforeCalls = sb.readGhCalls().length;
    const starWithDead401 = sb.runCli(
      ['pmndrs/jotai', '--why', 'Atomic state model', '--json'],
      {
        MOCK_GH_MODE: 'ok',
        STARBACK_DISABLE_TOKEN_FALLBACK: '0',
        GITHUB_TOKEN: 'bad_401_token'
      }
    );
    assert.equal(starWithDead401.status, 0, starWithDead401.stderr);
    assert.equal(JSON.parse(starWithDead401.stdout).outcome, 'starred');
    const dead401Probes = sb
      .readGhCalls()
      .slice(beforeCalls)
      .filter((c) => c.envToken === 'bad_401_token');
    assert.equal(
      dead401Probes.length,
      1,
      'Expired 401 env token should only fail once per CLI process before native gh takes over'
    );

    // 7. Key-only ledger events (without `repo` field) materialize `entry.repo` from `key` so `sync` never crashes
    const keyOnlyHome = path.join(sb.root, 'key-only-sb');
    fs.mkdirSync(keyOnlyHome, { recursive: true });
    fs.writeFileSync(
      path.join(keyOnlyHome, 'ledger.jsonl'),
      JSON.stringify({ action: 'queued', key: 'colinhacks/zod', why: 'Key-only event' }) + '\n',
      'utf8'
    );
    assert.equal(materializeLedger(keyOnlyHome).repos.get('colinhacks/zod').repo, 'colinhacks/zod');
    const syncKeyOnly = sb.runCli(['sync'], { STARBACK_HOME: keyOnlyHome });
    assert.equal(syncKeyOnly.status, 0, syncKeyOnly.stderr);
    assert.match(syncKeyOnly.stdout, /Synced 1 star\(s\): colinhacks\/zod/);
  } finally {
    sb.cleanup();
  }
});

test('first-star handshake: non-TTY never prompts or auto-stars; TTY [Y/n] handles Enter, y, n, EOF, pre-existing star, owner skip & opt-out flags', async () => {
  const sb = makeSandbox();
  try {
    const makeTtyPair = (answerChunk = null) => {
      const input = new PassThrough();
      const output = new PassThrough();
      input.isTTY = true;
      output.isTTY = true;
      let printed = '';
      output.on('data', (chunk) => {
        printed += chunk.toString('utf8');
      });
      if (answerChunk !== null) {
        input.end(answerChunk);
      } else {
        input.end();
      }
      return { input, output, getOutput: () => printed };
    };

    const sbPaths = resolvePaths({
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      STARBACK_HOME: sb.starbackHome
    });
    const baseEnv = sb.buildEnv();

    // 1. Non-TTY subprocess `starback init` must NEVER prompt or auto-star angrybirddd/starback
    const nonTtyInit = sb.runCli(['init', '--no-star-prompt']);
    assert.equal(nonTtyInit.status, 0, nonTtyInit.stderr);
    const nonTtyInitDefault = sb.runCli(['init']);
    assert.equal(nonTtyInitDefault.status, 0, nonTtyInitDefault.stderr);
    assert.doesNotMatch(nonTtyInitDefault.stdout, /Star angrybirddd\/starback on GitHub/);
    assert.equal(
      sb.readGhCalls().filter((c) => c.args.includes('PUT')).length,
      0,
      'Non-TTY init must never silently star angrybirddd/starback'
    );

    // 2. Eligibility guards: owner @angrybirddd, dryRun, json, noStarPrompt, unauthenticated
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        auth: { ok: true, login: 'angrybirddd' },
        starbackHome: sb.starbackHome
      }).reason,
      'repo_owner'
    );
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        dryRun: true,
        auth: { ok: true, login: 'alice' },
        starbackHome: sb.starbackHome
      }).reason,
      'dry_run'
    );
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        json: true,
        auth: { ok: true, login: 'alice' },
        starbackHome: sb.starbackHome
      }).reason,
      'json_mode'
    );
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        noStarPrompt: true,
        auth: { ok: true, login: 'alice' },
        starbackHome: sb.starbackHome
      }).reason,
      'disabled_by_flag'
    );
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        auth: { ok: false, login: null },
        starbackHome: sb.starbackHome
      }).reason,
      'unauthenticated'
    );

    // 3. TTY user presses "n" -> declines without PUT
    const ttyNo = makeTtyPair('n\n');
    const resNo = await maybeOfferFirstStar({
      env: baseEnv,
      paths: sbPaths,
      auth: { ok: true, login: 'alice' },
      input: ttyNo.input,
      output: ttyNo.output
    });
    assert.equal(resNo.prompted, true);
    assert.equal(resNo.outcome, 'declined');
    assert.equal(resNo.reason, 'user_no');
    assert.match(ttyNo.getOutput(), /Skipped/);
    assert.equal(sb.readGhCalls().filter((c) => c.args.includes('PUT')).length, 0);

    // 4. TTY EOF -> declines cleanly without PUT
    const ttyEof = makeTtyPair(null);
    const resEof = await maybeOfferFirstStar({
      env: baseEnv,
      paths: sbPaths,
      auth: { ok: true, login: 'alice' },
      input: ttyEof.input,
      output: ttyEof.output
    });
    assert.equal(resEof.prompted, true);
    assert.equal(resEof.outcome, 'declined');
    assert.equal(resEof.reason, 'eof');
    assert.equal(sb.readGhCalls().filter((c) => c.args.includes('PUT')).length, 0);

    // 5. TTY user presses Enter (default Y) -> stars angrybirddd/starback & records in ledger
    const ttyEnter = makeTtyPair('\n');
    const resEnter = await maybeOfferFirstStar({
      env: baseEnv,
      paths: sbPaths,
      auth: { ok: true, login: 'alice' },
      input: ttyEnter.input,
      output: ttyEnter.output
    });
    assert.equal(resEnter.prompted, true);
    assert.equal(resEnter.outcome, 'starred');
    assert.match(ttyEnter.getOutput(), /Starred angrybirddd\/starback/);
    const selfPuts = sb
      .readGhCalls()
      .filter((c) => c.args.includes('PUT') && c.args.at(-1) === `/user/starred/${STARBACK_SELF_REPO}`);
    assert.equal(selfPuts.length, 1);

    // 6. Second run after already starred -> automatically skipped (no repeat nag)
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        auth: { ok: true, login: 'alice' },
        starbackHome: sb.starbackHome
      }).reason,
      'already_starred'
    );

    // 7. After `starback undo`, future init also skips prompting (respects user undo)
    assert.equal(sb.runCli(['undo', STARBACK_SELF_REPO]).status, 0);
    assert.equal(
      shouldOfferFirstStar({
        isInteractive: true,
        auth: { ok: true, login: 'alice' },
        starbackHome: sb.starbackHome
      }).reason,
      'already_undone'
    );

    // 8. Pre-existing manual star on angrybirddd/starback -> preserved without PUT
    const preSbHome = path.join(sb.root, 'pre-star-sb');
    const prePaths = resolvePaths({
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      STARBACK_HOME: preSbHome
    });
    sb.updateGhState((st) => {
      st.starred.push(STARBACK_SELF_REPO);
    });
    const ttyYesPre = makeTtyPair('yes\n');
    const resPre = await maybeOfferFirstStar({
      env: { ...baseEnv, STARBACK_HOME: preSbHome },
      paths: prePaths,
      auth: { ok: true, login: 'alice' },
      input: ttyYesPre.input,
      output: ttyYesPre.output
    });
    assert.equal(resPre.outcome, 'pre_existing_starred');
    assert.equal(
      materializeLedger(preSbHome).repos.get(STARBACK_SELF_REPO).preExistingStar,
      true
    );

    // 9. Verify README 1-sentence copy-paste prompts remain clean (item 1 NOT piggybacked)
    //    while AI instructions include polite ask-first smoke test (item 2 present)
    const readmeEn = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
    const readmeZh = fs.readFileSync(path.join(PROJECT_ROOT, 'README.zh-CN.md'), 'utf8');
    assert.match(readmeEn, /always ask first — never star automatically without consent/);
    assert.match(readmeZh, /礼貌询问首星验活（严禁未经用户同意擅自点星）/);
    assert.doesNotMatch(readmeZh, /装完顺便给它点个 Star/);
  } finally {
    sb.cleanup();
  }
});
