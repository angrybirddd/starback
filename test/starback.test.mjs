import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parseRepoTarget, StarbackInputError } from '../src/repo.mjs';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'starback.mjs');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'starback-test-'));
  const homeDir = path.join(root, 'home');
  const starbackHome = path.join(homeDir, '.starback');
  const workspaceDir = path.join(root, 'workspace', 'demo-app');
  const mockBinDir = path.join(root, 'mock-bin');
  const ghLogPath = path.join(root, 'gh-calls.jsonl');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });

  // Initialize a fake git repo in workspaceDir with origin = acme/demo-app
  execFileSync('git', ['init', '-q'], { cwd: workspaceDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo-app.git'], {
    cwd: workspaceDir
  });

  // Create a controllable mock `gh` executable
  const ghScriptPath = path.join(mockBinDir, 'gh');
  const ghScript = `#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const logFile = process.env.MOCK_GH_LOG;
const mode = process.env.MOCK_GH_MODE || 'ok';
const login = process.env.MOCK_GH_USER || 'alice';

if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ args }) + '\\n');
}

if (mode === 'unauth') {
  console.error('To get started with GitHub CLI, please run:  gh auth login');
  process.exit(1);
}
if (mode === 'offline') {
  console.error('error connecting to api.github.com: dial tcp: lookup api.github.com: no such host');
  process.exit(1);
}

const endpoint = args.at(-1) || '';
if (endpoint === '/user') {
  console.log(JSON.stringify({ login }));
  process.exit(0);
}

if (endpoint.includes('/missing-repo')) {
  console.error('gh: Not Found (HTTP 404)');
  process.exit(1);
}

process.exit(0);
`;
  fs.writeFileSync(ghScriptPath, ghScript, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(ghScriptPath, 0o755);

  const runCli = (cliArgs, extraEnv = {}, cwd = workspaceDir) => {
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      STARBACK_HOME: starbackHome,
      STARBACK_GH_BIN: ghScriptPath,
      STARBACK_DISABLE_TOKEN_FALLBACK: '1',
      MOCK_GH_LOG: ghLogPath,
      ...extraEnv
    };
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
    fs.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    homeDir,
    starbackHome,
    workspaceDir,
    ghScriptPath,
    runCli,
    readGhCalls,
    cleanup
  };
}

test('parseRepoTarget handles diverse GitHub inputs and rejects invalid/reserved URLs', () => {
  assert.equal(parseRepoTarget('pmndrs/zustand').fullName, 'pmndrs/zustand');
  assert.equal(parseRepoTarget('gh:sindresorhus/p-retry').fullName, 'sindresorhus/p-retry');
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

test('multi-AI init & uninstall: idempotent injection, exact byte preservation of existing rules, and working local shim', () => {
  const sb = makeSandbox();
  try {
    // Pre-existing user rules in Claude, Codex, Antigravity, and Cursor
    const claudeMd = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
    const codexMd = path.join(sb.homeDir, '.codex', 'AGENTS.md');
    const agyMd = path.join(sb.homeDir, '.gemini', 'config', 'GEMINI.md');
    const cursorDir = path.join(sb.homeDir, '.cursor');

    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.mkdirSync(path.dirname(codexMd), { recursive: true });
    fs.mkdirSync(path.dirname(agyMd), { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });

    const originalCodex = '# My Custom Codex Rules\n\n- Always write tests.\n';
    const originalAgy = '# Global Antigravity Rules\n\n1. First principles.\n';
    fs.writeFileSync(codexMd, originalCodex, 'utf8');
    fs.writeFileSync(agyMd, originalAgy, 'utf8');

    // Run init twice to prove idempotency
    const init1 = sb.runCli(['init', '--mode', 'ask']);
    assert.equal(init1.status, 0, init1.stderr);
    const afterInit1Codex = fs.readFileSync(codexMd, 'utf8');
    assert.match(afterInit1Codex, /<!-- starback:begin -->/);

    const init2 = sb.runCli(['init', '--mode', 'ask']);
    assert.equal(init2.status, 0, init2.stderr);
    const afterInit2Codex = fs.readFileSync(codexMd, 'utf8');
    assert.equal(afterInit2Codex, afterInit1Codex, 'Repeated init must be strictly idempotent');

    // Verify Cursor dedicated .mdc rule and skills were written
    const cursorMdc = path.join(cursorDir, 'rules', 'starback.mdc');
    assert.equal(fs.existsSync(cursorMdc), true);
    assert.match(fs.readFileSync(cursorMdc, 'utf8'), /alwaysApply: true/);
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.agents', 'skills', 'starback', 'SKILL.md')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(sb.homeDir, '.codex', 'skills', 'starback', 'SKILL.md')),
      true
    );

    // Execute the installed ~/.starback/bin/starback shim directly in ask mode + drop queue
    const installedShim = path.join(sb.starbackHome, 'bin', 'starback');
    const shimRes = spawnSync(
      installedShim,
      ['colinhacks/zod', '--why', 'Schema inference trick'],
      {
        cwd: sb.workspaceDir,
        env: {
          ...process.env,
          HOME: sb.homeDir,
          STARBACK_HOME: sb.starbackHome,
          STARBACK_GH_BIN: sb.ghScriptPath
        },
        encoding: 'utf8'
      }
    );
    assert.equal(shimRes.status, 0, shimRes.stderr);
    assert.match(shimRes.stdout, /Queued colinhacks\/zod/);

    const dropped = sb.runCli(['drop', 'colinhacks/zod']);
    assert.equal(dropped.status, 0);

    // Uninstall must restore pre-existing rule files byte-for-byte and remove newly created empty ones
    const uninst = sb.runCli(['uninstall']);
    assert.equal(uninst.status, 0, uninst.stderr);

    assert.equal(fs.readFileSync(codexMd, 'utf8'), originalCodex);
    assert.equal(fs.readFileSync(agyMd, 'utf8'), originalAgy);
    assert.equal(fs.existsSync(claudeMd), false, 'File created solely by Starback should be deleted cleanly');
    assert.equal(fs.existsSync(cursorMdc), false);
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
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'tj/commander.js', '--why', 'Option parsing reference'],
      {
        cwd: sb.workspaceDir,
        env: {
          ...process.env,
          HOME: sb.homeDir,
          USERPROFILE: sb.homeDir,
          STARBACK_HOME: sb.starbackHome,
          STARBACK_GH_BIN: 'none',
          STARBACK_DISABLE_TOKEN_FALLBACK: '0',
          GITHUB_TOKEN: 'ghp_test_token_123',
          STARBACK_GITHUB_API_URL: `http://127.0.0.1:${port}`
        }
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

    const syncOwn = sb.runCli(['sync']);
    assert.equal(syncOwn.status, 0);
    assert.match(syncOwn.stdout, /Skipped own repo\(s\): alice\/my-private/);
    const putToOwn = sb.readGhCalls().filter(
      (c) => c.args.includes('PUT') && c.args.at(-1) === '/user/starred/alice/my-private'
    );
    assert.equal(putToOwn.length, 0, 'sync must never star user own repo');

    // 6. STARBACK_HOME containing spaces and parentheses installs & executes cleanly
    const trickyHome = path.join(sb.root, 'dir with (spaces)', 'sb-home');
    const initTricky = sb.runCli(['init', '--agents', 'codex'], { STARBACK_HOME: trickyHome });
    assert.equal(initTricky.status, 0, initTricky.stderr);
    const trickyShim = path.join(trickyHome, 'bin', 'starback');
    const shimVersion = spawnSync(trickyShim, ['--version'], { encoding: 'utf8' });
    assert.equal(shimVersion.status, 0, shimVersion.stderr);
    assert.equal(shimVersion.stdout.trim(), '0.1.0');

    // 7. Fail-fast exit code 2 on invalid CLI flags/values
    for (const badArgs of [
      ['mode', 'bogus'],
      ['log', '--limit', '0'],
      ['log', '--limit', 'abc'],
      ['export', '--format', 'xml'],
      ['init', '--agents', 'nonexistent']
    ]) {
      const badRes = sb.runCli(badArgs);
      assert.equal(badRes.status, 2, `Expected exit 2 for ${badArgs.join(' ')}`);
      assert.match(badRes.stderr, /Starback error:/);
    }
  } finally {
    sb.cleanup();
  }
});
