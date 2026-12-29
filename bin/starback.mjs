#!/usr/bin/env node

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import {
  getAgentDefinitions,
  installForAgents,
  uninstallFromAgents
} from '../src/agents.mjs';
import {
  getAuthenticatedUser,
  starRepository,
  unstarRepository
} from '../src/github.mjs';
import {
  appendLedgerEvent,
  countRecentWindowStars,
  formatMarkdownExport,
  loadConfig,
  materializeLedger,
  resolvePaths,
  saveConfig,
  validateConfig
} from '../src/ledger.mjs';
import {
  detectWorkspaceContext,
  parseRepoTarget,
  StarbackInputError
} from '../src/repo.mjs';

const PKG_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
).version;

const SUBCOMMANDS = new Set([
  'init',
  'star',
  'undo',
  'stats',
  'status',
  'log',
  'sync',
  'drop',
  'export',
  'mode',
  'config',
  'uninstall',
  'help'
]);

function printHelp() {
  console.log(`Starback — Open-source gratitude habit for AI coding agents

Usage:
  starback init [--mode auto|ask] [--agents <list|all>]   Install habit & skill into your AI agents
  starback <owner/repo|url> --why "<what helped>"         Star a helpful GitHub repo (idempotent)
  starback undo [owner/repo]                              Unstar the latest (or specified) repo
  starback stats                                          Show gratitude stats card & pending queue
  starback log [--limit 20] [--project <name>]            List attribution history
  starback sync                                           Star all queued repos (ask/offline backlog)
  starback drop <owner/repo|--all>                        Dismiss queued repo(s) without starring
  starback export [--project <name>]                      Export Markdown acknowledgments
  starback mode <auto|ask>                                Switch default starring mode
  starback uninstall [--purge]                            Cleanly remove AI rules & skills

Options:
  --why, -m <text>       1-line summary of what was learned or borrowed
  --project, -p <name>   Override detected current project name
  --agent <name>         Optional agent identifier for ledger attribution
  --force                Bypass previously-undone or window rate guard
  --allow-self           Allow starring repositories owned by your own GitHub user
  --json                 Output machine-readable JSON
  --help, -h             Show this help message
`);
}

function normalizeSingleLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

const STRING_FLAG_CANONICAL = new Map([
  ['--why', '--why'],
  ['-m', '--why'],
  ['--reason', '--reason'],
  ['--project', '--project'],
  ['-p', '--project'],
  ['--agent', '--agent'],
  ['--mode', '--mode'],
  ['--agents', '--agents'],
  ['--limit', '--limit'],
  ['--format', '--format']
]);

function normalizeFlagArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      out.push(...args.slice(i));
      break;
    }
    const canonical = STRING_FLAG_CANONICAL.get(arg);
    if (canonical && i + 1 < args.length) {
      out.push(`${canonical}=${args[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function hasHelpFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') break;
    if (STRING_FLAG_CANONICAL.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}
function outputResult(jsonMode, payload, textMessage) {
  if (jsonMode) {
    console.log(JSON.stringify(payload));
  } else if (textMessage) {
    console.log(textMessage);
  }
}

async function handleInit(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      mode: { type: 'string' },
      agents: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const paths = resolvePaths(env);
  const requestedAgents = values.agents
    ? values.agents.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : null;

  let config = loadConfig(paths.starbackHome);
  if (values.mode) {
    config = validateConfig({ ...config, mode: values.mode });
    if (!values['dry-run']) {
      config = saveConfig(paths.starbackHome, { mode: values.mode });
    }
  } else if (!values['dry-run']) {
    config = saveConfig(paths.starbackHome, {});
  }

  const installReport = installForAgents({
    env,
    requestedAgents,
    dryRun: values['dry-run']
  });
  const auth = await getAuthenticatedUser(env, {
    refresh: !values['dry-run'],
    persistCache: !values['dry-run']
  });

  if (values.json) {
    console.log(JSON.stringify({ ok: true, config, auth, ...installReport }, null, 2));
    return 0;
  }

  console.log(
    values['dry-run']
      ? '⭐ Starback init (dry-run — no files written)\n'
      : '⭐ Starback initialized!\n'
  );
  console.log(`  Mode:        ${config.mode} (cap: ${config.maxPerWindow} stars / ${config.windowMinutes}m)`);
  console.log(`  Runtime CLI: ${installReport.cliCommand}`);
  if (auth.ok) {
    console.log(`  GitHub Auth: @${auth.login} (via ${auth.via})`);
  } else {
    console.log('  GitHub Auth: not logged in yet (run "gh auth login" or set GITHUB_TOKEN; stars will queue safely offline)');
  }

  console.log('');
  if (installReport.configuredAgents.length === 0) {
    console.log(`  Universal skill installed at: ${installReport.universalSkillPath}`);
    console.log('  No agent home folders detected automatically. Use "--agents claude,codex,cursor,..." to pre-seed.');
  } else {
    console.log(`  Installed habit + skill for ${installReport.configuredAgents.length} AI agent(s):`);
    for (const ag of installReport.configuredAgents) {
      console.log(`    ✓ ${ag.label.padEnd(20)} → ${ag.rulePath}`);
    }
  }
  return 0;
}

async function handleStar(args, env) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      why: { type: 'string', short: 'm' },
      reason: { type: 'string' },
      project: { type: 'string', short: 'p' },
      agent: { type: 'string' },
      force: { type: 'boolean', default: false },
      'allow-self': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    allowPositionals: true,
    strict: true
  });

  if (positionals.length === 0) {
    throw new StarbackInputError('Missing repository target. Usage: starback <owner/repo> --why "<reason>"');
  }

  const target = parseRepoTarget(positionals[0]);
  const why = normalizeSingleLine(values.why ?? values.reason ?? positionals.slice(1).join(' '));
  if (!why) {
    throw new StarbackInputError(
      `Please provide --why "<what you learned or borrowed>" so the user knows why ${target.fullName} earned a star.`
    );
  }

  const paths = resolvePaths(env);
  const config = loadConfig(paths.starbackHome);
  const ws = detectWorkspaceContext(process.cwd());
  const project = normalizeSingleLine(values.project || ws.projectName);
  const agent = values.agent ? normalizeSingleLine(values.agent) : null;

  // Guard 1: Current workspace's own origin repo
  if (!values['allow-self'] && ws.originRepoKeys.has(target.key)) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'current_project', repo: target.fullName },
      `↩ Starback: Skipped ${target.fullName} (matches current workspace git remote).`
    );
    return 0;
  }

  const state = materializeLedger(paths.starbackHome);
  const existing = state.repos.get(target.key);

  // Guard 2: Already starred -> idempotent reuse record without hitting GitHub API
  if (existing && existing.status === 'starred') {
    const canonicalRepo = existing.repo || target.fullName;
    appendLedgerEvent(paths.starbackHome, {
      action: 'reused',
      repo: canonicalRepo,
      key: target.key,
      why,
      project,
      agent
    });
    const nextCount = existing.useCount + 1;
    outputResult(
      values.json,
      { ok: true, outcome: 'already_starred', repo: canonicalRepo, useCount: nextCount, project, why },
      `⭐ Starback: ${canonicalRepo} already starred (logged reference #${nextCount} in ${project}: "${why}").`
    );
    return 0;
  }

  // Guard 3: Previously undone by user -> respect user decision unless --force
  if (existing && existing.status === 'undone' && !values.force) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'previously_undone', repo: target.fullName },
      `↩ Starback: Skipped ${target.fullName} (previously unstarred via "starback undo"; pass --force to re-star).`
    );
    return 0;
  }

  // Guard 4: Self-owned repository check (when authenticated user is available)
  const auth = await getAuthenticatedUser(env);
  if (
    !values['allow-self'] &&
    auth.ok &&
    auth.login.toLowerCase() === target.owner.toLowerCase()
  ) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'own_repo', repo: target.fullName },
      `↩ Starback: Skipped ${target.fullName} (owned by your GitHub account @${auth.login}).`
    );
    return 0;
  }

  // Ask mode -> queue for explicit user confirmation
  if (config.mode === 'ask' && !values.force) {
    appendLedgerEvent(paths.starbackHome, {
      action: 'queued',
      repo: target.fullName,
      key: target.key,
      why,
      project,
      agent,
      reasonCode: 'ask_mode'
    });
    outputResult(
      values.json,
      { ok: true, outcome: 'queued', reason: 'ask_mode', repo: target.fullName, project, why },
      `📝 Starback (ask mode): Queued ${target.fullName} — "${why}". Run "starback sync" to confirm & star.`
    );
    return 0;
  }

  // Guard 5: Window rate cap -> queue safely instead of hammering GitHub
  const recentStars = countRecentWindowStars(state.apiStarTimestamps, config.windowMinutes);
  if (!values.force && recentStars >= config.maxPerWindow) {
    appendLedgerEvent(paths.starbackHome, {
      action: 'queued',
      repo: target.fullName,
      key: target.key,
      why,
      project,
      agent,
      reasonCode: 'rate_limit'
    });
    outputResult(
      values.json,
      { ok: true, outcome: 'queued', reason: 'rate_limit', repo: target.fullName, project, why },
      `⏳ Starback: Window cap (${config.maxPerWindow}/${config.windowMinutes}m) reached; queued ${target.fullName} for "starback sync".`
    );
    return 0;
  }

  // Execute live GitHub Star
  const starRes = await starRepository(target.fullName, env);
  if (starRes.ok) {
    appendLedgerEvent(paths.starbackHome, {
      action: 'starred',
      repo: target.fullName,
      key: target.key,
      why,
      project,
      agent,
      reasonCode: 'auto'
    });
    outputResult(
      values.json,
      { ok: true, outcome: 'starred', via: starRes.via, repo: target.fullName, project, why },
      `⭐ Starback: Starred ${target.fullName} (${project} — "${why}").`
    );
    return 0;
  }

  // Do not queue hallucinated / nonexistent 404 repos or 403 forbidden targets
  if (starRes.kind === 'not_found') {
    outputResult(
      values.json,
      { ok: false, outcome: 'not_found', repo: target.fullName, message: starRes.message },
      `⚠ Starback: Repository ${target.fullName} was not found on GitHub (not starred).`
    );
    return 0;
  }

  if (starRes.kind === 'forbidden') {
    outputResult(
      values.json,
      { ok: false, outcome: 'forbidden', repo: target.fullName, message: starRes.message },
      `⚠ Starback: Permission denied when starring ${target.fullName} (${starRes.message}).`
    );
    return 0;
  }

  // Offline / unauthenticated fail-safe: queue locally without breaking AI's main workflow
  appendLedgerEvent(paths.starbackHome, {
    action: 'queued',
    repo: target.fullName,
    key: target.key,
    why,
    project,
    agent,
    reasonCode: 'offline'
  });
  outputResult(
    values.json,
    { ok: true, outcome: 'queued', reason: 'offline', repo: target.fullName, project, why },
    `⏳ Starback: Offline or unauthenticated; queued ${target.fullName} ("starback sync" to flush later).`
  );
  return 0;
}

async function handleUndo(args, env) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      json: { type: 'boolean', default: false }
    },
    allowPositionals: true,
    strict: true
  });

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);

  let targetEntry = null;
  if (positionals.length > 0) {
    const parsed = parseRepoTarget(positionals[0]);
    const entry = state.repos.get(parsed.key);
    if (!entry || entry.status !== 'starred') {
      console.error(`Starback: ${parsed.fullName} is not currently marked as starred in your ledger.`);
      return 1;
    }
    targetEntry = entry;
  } else {
    const starredEntries = Array.from(state.repos.values())
      .filter((e) => e.status === 'starred')
      .sort((a, b) => (b.starredAt || '').localeCompare(a.starredAt || ''));
    if (starredEntries.length === 0) {
      console.error('Starback: Nothing to undo (no starred repositories in ledger).');
      return 1;
    }
    targetEntry = starredEntries[0];
  }

  const res = await unstarRepository(targetEntry.repo, env);
  if (!res.ok) {
    console.error(`Starback: Failed to unstar ${targetEntry.repo} on GitHub: ${res.message}`);
    return 1;
  }

  appendLedgerEvent(paths.starbackHome, {
    action: 'undone',
    repo: targetEntry.repo,
    key: targetEntry.key
  });

  outputResult(
    values.json,
    { ok: true, outcome: 'undone', repo: targetEntry.repo },
    `↩ Starback: Unstarred ${targetEntry.repo} and marked as undone.`
  );
  return 0;
}

async function handleSync(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      'allow-self': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);
  const queued = Array.from(state.repos.values()).filter((e) => e.status === 'queued');

  if (queued.length === 0) {
    outputResult(
      values.json,
      { ok: true, synced: [], skipped: [], failed: [] },
      '⭐ Starback: Pending queue is empty — all gratitude is up to date.'
    );
    return 0;
  }

  if (values['dry-run']) {
    outputResult(
      values.json,
      { ok: true, dryRun: true, queued: queued.map((q) => q.repo) },
      queued.map((q) => `  [queued] ${q.repo} — ${q.notes.at(-1)?.why || ''}`).join('\n')
    );
    return 0;
  }

  const auth = await getAuthenticatedUser(env);
  const synced = [];
  const skipped = [];
  const failed = [];
  for (const item of queued) {
    const owner = item.repo.split('/')[0] || '';
    if (!values['allow-self'] && auth.ok && owner.toLowerCase() === auth.login.toLowerCase()) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'dropped',
        repo: item.repo,
        key: item.key,
        reasonCode: 'own_repo'
      });
      skipped.push(item.repo);
      continue;
    }

    const res = await starRepository(item.repo, env);
    if (res.ok) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'synced',
        repo: item.repo,
        key: item.key,
        why: item.notes.at(-1)?.why || '',
        project: item.projects.at(-1) || ''
      });
      synced.push(item.repo);
    } else {
      if (res.kind === 'not_found') {
        appendLedgerEvent(paths.starbackHome, {
          action: 'dropped',
          repo: item.repo,
          key: item.key,
          reasonCode: 'not_found'
        });
      }
      failed.push({ repo: item.repo, kind: res.kind, message: res.message });
    }
  }

  if (values.json) {
    console.log(JSON.stringify({ ok: failed.length === 0, synced, skipped, failed }, null, 2));
  } else {
    if (synced.length > 0) {
      console.log(`⭐ Starback: Synced ${synced.length} star(s): ${synced.join(', ')}`);
    }
    if (skipped.length > 0) {
      console.log(`↩ Starback: Skipped own repo(s): ${skipped.join(', ')}`);
    }
    for (const f of failed) {
      console.error(`⚠ Failed ${f.repo}: ${f.message}`);
    }
  }
  return failed.length === 0 ? 0 : 1;
}

function handleDrop(args, env) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      all: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    allowPositionals: true,
    strict: true
  });

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);
  const queued = Array.from(state.repos.values()).filter((e) => e.status === 'queued');

  let targets = [];
  if (values.all) {
    targets = queued;
  } else if (positionals.length > 0) {
    const parsed = parseRepoTarget(positionals[0]);
    const entry = state.repos.get(parsed.key);
    if (!entry || entry.status !== 'queued') {
      console.error(`Starback: ${parsed.fullName} is not in the pending queue.`);
      return 1;
    }
    targets = [entry];
  } else {
    throw new StarbackInputError('Specify <owner/repo> or --all to drop queued items.');
  }

  for (const item of targets) {
    appendLedgerEvent(paths.starbackHome, {
      action: 'dropped',
      repo: item.repo,
      key: item.key
    });
  }

  const droppedNames = targets.map((t) => t.repo);
  outputResult(
    values.json,
    { ok: true, dropped: droppedNames },
    `↩ Starback: Dropped ${droppedNames.length} queued item(s): ${droppedNames.join(', ')}`
  );
  return 0;
}

async function handleStats(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const paths = resolvePaths(env);
  const config = loadConfig(paths.starbackHome);
  const state = materializeLedger(paths.starbackHome);
  const entries = Array.from(state.repos.values());

  const starred = entries.filter((e) => e.status === 'starred');
  const queued = entries.filter((e) => e.status === 'queued');
  const totalLearnings = starred.reduce((sum, e) => sum + e.useCount, 0);
  const uniqueProjects = new Set(starred.flatMap((e) => e.projects)).size;
  const detectedAgents = getAgentDefinitions(paths.homeDir)
    .filter((d) => d.detect())
    .map((d) => d.label);

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          mode: config.mode,
          starredRepos: starred.length,
          totalLearnings,
          projectsBenefited: uniqueProjects,
          queuedRepos: queued.length,
          detectedAgents
        },
        null,
        2
      )
    );
    return 0;
  }

  console.log('╭──────────────────────────────────────────────────────╮');
  console.log('│  ⭐ Starback — AI & Open Source Gratitude Report     │');
  console.log('╰──────────────────────────────────────────────────────╯');
  console.log(`  Repos Starred Back : ${starred.length}`);
  console.log(`  Wisdom Borrowed    : ${totalLearnings} time(s) across ${uniqueProjects} project(s)`);
  console.log(`  Pending Queue      : ${queued.length} (${config.mode} mode)`);
  console.log(`  Detected AI Agents : ${detectedAgents.length > 0 ? detectedAgents.join(', ') : 'none'}`);

  if (starred.length > 0) {
    const recent = [...starred]
      .sort((a, b) => (b.starredAt || '').localeCompare(a.starredAt || ''))
      .slice(0, 5);
    console.log('\n  Recent Stars:');
    for (const item of recent) {
      const latestNote = item.notes.at(-1);
      const tag = latestNote?.project ? `[${latestNote.project}] ` : '';
      console.log(`    ★ ${item.repo} — ${tag}${latestNote?.why || ''}`);
    }
  }

  if (queued.length > 0) {
    console.log('\n  Queued (run "starback sync" to star, or "starback drop" to skip):');
    for (const item of queued) {
      const latestNote = item.notes.at(-1);
      console.log(`    ⏳ ${item.repo} (${item.queuedReasonCode}) — ${latestNote?.why || ''}`);
    }
  }
  return 0;
}

function handleLog(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      limit: { type: 'string', default: '20' },
      project: { type: 'string', short: 'p' },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const parsedLimit = Number(values.limit);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
    throw new StarbackInputError(`Invalid --limit "${values.limit}". Expected a positive integer.`);
  }
  const limit = parsedLimit;
  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);

  let items = Array.from(state.repos.values()).filter(
    (e) => e.status === 'starred' || e.status === 'queued'
  );
  if (values.project) {
    items = items.filter((e) => e.projects.includes(values.project));
  }
  items.sort((a, b) => (b.lastSeenAt || '').localeCompare(a.lastSeenAt || ''));
  items = items.slice(0, limit);

  if (values.json) {
    console.log(JSON.stringify(items, null, 2));
    return 0;
  }

  if (items.length === 0) {
    console.log('Starback: No attribution entries recorded yet.');
    return 0;
  }

  for (const item of items) {
    const icon = item.status === 'starred' ? '★' : '⏳';
    const date = (item.starredAt || item.lastSeenAt || '').slice(0, 10);
    const note = item.notes.at(-1);
    const proj = note?.project ? ` [${note.project}]` : '';
    const uses = item.useCount > 1 ? ` (×${item.useCount})` : '';
    console.log(`${icon} ${date}  ${item.repo}${uses}${proj} — ${note?.why || ''}`);
  }
  return 0;
}

function handleExport(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: 'string', short: 'p' },
      all: { type: 'boolean', default: false },
      format: { type: 'string', default: 'md' }
    },
    strict: true
  });

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);
  const ws = detectWorkspaceContext(process.cwd());
  const filterProject = values.all ? null : values.project || ws.projectName;

  if (values.format !== 'md' && values.format !== 'json') {
    throw new StarbackInputError(`Invalid --format "${values.format}". Expected "md" or "json".`);
  }

  if (values.format === 'json') {
    const list = Array.from(state.repos.values())
      .filter((e) => e.status === 'starred')
      .filter((e) => !filterProject || e.projects.includes(filterProject));
    console.log(JSON.stringify(list, null, 2));
    return 0;
  }

  process.stdout.write(formatMarkdownExport(state, filterProject));
  return 0;
}

function handleMode(args, env) {
  const cleaned = args[0] === 'mode' ? args.slice(1) : args;
  if (cleaned.length > 1) {
    throw new StarbackInputError('Usage: starback mode [auto|ask]');
  }
  const nextMode = cleaned[0];
  const paths = resolvePaths(env);

  if (!nextMode) {
    const cfg = loadConfig(paths.starbackHome);
    console.log(`Starback mode: ${cfg.mode}`);
    return 0;
  }

  const updated = saveConfig(paths.starbackHome, { mode: nextMode });
  console.log(`⭐ Starback mode set to "${updated.mode}".`);
  return 0;
}

function handleUninstall(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      purge: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const res = uninstallFromAgents({ env, purge: values.purge });
  if (values.json) {
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return 0;
  }

  console.log('✓ Starback uninstalled from AI agent configurations.');
  if (res.cleanedRules.length > 0) {
    console.log(`  Cleaned ${res.cleanedRules.length} rule file(s).`);
  }
  if (res.removedSkills.length > 0) {
    console.log(`  Removed ${res.removedSkills.length} skill folder(s).`);
  }
  if (res.purgedHome) {
    console.log(`  Purged ledger & config directory: ${res.purgedHome}`);
  } else {
    console.log('  Preserved your gratitude ledger in ~/.starback/ledger.jsonl (pass --purge to delete).');
  }
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === 'help' || hasHelpFlag(argv)) {
    printHelp();
    return 0;
  }

  const first = argv[0];
  if (first === '--version' || first === '-v') {
    console.log(PKG_VERSION);
    return 0;
  }

  const sub = SUBCOMMANDS.has(first) ? first : 'star';
  const rest = normalizeFlagArgs(SUBCOMMANDS.has(first) ? argv.slice(1) : argv);

  switch (sub) {
    case 'init':
      return handleInit(rest, process.env);
    case 'star':
      return handleStar(rest, process.env);
    case 'undo':
      return handleUndo(rest, process.env);
    case 'stats':
    case 'status':
      return handleStats(rest, process.env);
    case 'log':
      return handleLog(rest, process.env);
    case 'sync':
      return handleSync(rest, process.env);
    case 'drop':
      return handleDrop(rest, process.env);
    case 'export':
      return handleExport(rest, process.env);
    case 'mode':
    case 'config':
      return handleMode(rest, process.env);
    case 'uninstall':
      return handleUninstall(rest, process.env);
    default:
      printHelp();
      return 0;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    if (err instanceof StarbackInputError || err.code?.startsWith?.('ERR_PARSE_ARGS')) {
      console.error(`Starback error: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`Starback unexpected error: ${err.message}`);
    process.exitCode = 1;
  });
