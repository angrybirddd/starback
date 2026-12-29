#!/usr/bin/env node

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import {
  getAgentDefinitions,
  installForAgents,
  uninstallFromAgents
} from '../src/agents.mjs';
import { maybeOfferFirstStar } from '../src/first-star.mjs';
import {
  getAuthenticatedUser,
  inspectRepository,
  isRepositoryStarred,
  resolveGhBinary,
  starRepository,
  unstarRepository
} from '../src/github.mjs';
import {
  appendLedgerEvent,
  buildAttributionTimeline,
  countRecentWindowStars,
  formatMarkdownExport,
  isReadOnlyFsError,
  loadConfig,
  materializeLedger,
  purgeRepoFromLedger,
  resolveLedgerRepoEntry,
  resolvePaths,
  saveConfig,
  scopeStarredEntriesForExport,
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
  'log',
  'sync',
  'drop',
  'export',
  'mode',
  'uninstall',
  'help'
]);

const SUPPORTED_AGENTS_LIST =
  'claude,codex,cursor,antigravity,gemini-cli,windsurf,opencode,cline,roo,trae,copilot,all';

function printHelp() {
  console.log(`Starback — Open-source gratitude habit for AI coding agents

Usage:
  starback init [--mode auto|ask] [--agents <list|all>] [--no-permissions] [--no-star-prompt]
                                                          Install habit & skill into your AI agents
  starback <owner/repo|url> --why "<what helped>"         Star a helpful public GitHub repo (idempotent)
  starback undo [owner/repo]                              Undo the latest active star or queued item
  starback stats                                          Show gratitude stats card & pending queue
  starback log [--limit 20] [--project <name>]            List chronological attribution history
  starback sync                                           Verify & star all queued repos
  starback drop <owner/repo|--all>                        Dismiss queued repo(s) without starring
  starback export [--project <name>|--all] [--format md|json]
                                                          Export project acknowledgments
  starback mode [auto|ask]                                Inspect or switch default starring mode
  starback uninstall [--purge]                            Cleanly remove AI rules, skills & permissions

Options:
  --why, -m <text>       1-line summary of what was learned or borrowed
  --project, -p <name>   Override detected current project name
  --agent <name>         Optional agent identifier for ledger attribution
  --agents <list|all>    Target specific agents (${SUPPORTED_AGENTS_LIST})
  --no-permissions       Skip writing Codex/Claude execution allow-rules during init
  --no-star-prompt       Skip the interactive TTY first-star verification prompt during init
  --force                Bypass previously-undone/dropped or window rate guard
  --allow-self           Allow starring repositories owned by your own GitHub account/org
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
  ['--project', '--project'],
  ['-p', '--project'],
  ['--agent', '--agent'],
  ['--mode', '--mode'],
  ['--agents', '--agents'],
  ['--limit', '--limit'],
  ['--format', '--format']
]);

function isBlockedAsImplicitFlagValue(token) {
  if (typeof token !== 'string') return false;
  if (token === '--') return true;
  if (token.startsWith('--')) return true;
  if (STRING_FLAG_CANONICAL.has(token)) return true;
  if (token === '-v') return true;
  return false;
}

function normalizeFlagArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      out.push(...args.slice(i));
      break;
    }
    const canonical = STRING_FLAG_CANONICAL.get(arg);
    if (canonical && i + 1 < args.length && !isBlockedAsImplicitFlagValue(args[i + 1])) {
      out.push(`${canonical}=${args[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function detectCliEnvelope(argv) {
  let hasHelp = false;
  let hasJson = false;
  let hasVersion = false;
  let firstPositionalIdx = -1;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      if (firstPositionalIdx === -1 && i + 1 < argv.length) {
        firstPositionalIdx = i + 1;
      }
      break;
    }
    if (STRING_FLAG_CANONICAL.has(arg)) {
      const next = argv[i + 1];
      if (arg === '--format' && next === 'json') {
        hasJson = true;
      }
      if (i + 1 < argv.length && !isBlockedAsImplicitFlagValue(next)) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--format=')) {
      if (arg.slice('--format='.length) === 'json') {
        hasJson = true;
      }
      continue;
    }
    if (arg.includes('=') && STRING_FLAG_CANONICAL.has(arg.slice(0, arg.indexOf('=')))) {
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      hasHelp = true;
      continue;
    }
    if (arg === '--json') {
      hasJson = true;
      continue;
    }
    if (arg === '--version' || arg === '-v') {
      hasVersion = true;
      continue;
    }
    if (!arg.startsWith('-') && firstPositionalIdx === -1) {
      firstPositionalIdx = i;
    }
  }

  return {
    hasHelp,
    hasJson,
    hasVersion,
    firstPositionalIdx,
    firstPositional: firstPositionalIdx !== -1 ? argv[firstPositionalIdx] : null
  };
}

function outputResult(jsonMode, payload, textMessage) {
  if (jsonMode) {
    console.log(JSON.stringify(payload));
  } else if (textMessage) {
    console.log(textMessage);
  }
}

function emitError(jsonMode, message, code = 'ERROR') {
  console.error(`Starback error: ${message}`);
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, code, error: message }));
  }
}

function tryAppendLedgerInStar(starbackHome, event) {
  try {
    appendLedgerEvent(starbackHome, event);
    return { persisted: true, warning: null };
  } catch (err) {
    if (isReadOnlyFsError(err)) {
      return {
        persisted: false,
        warning: `Read-only sandbox (${err.code}); ledger write skipped.`
      };
    }
    throw err;
  }
}

function attachSandboxPersistence(payload, textMessage, persistRes) {
  if (persistRes.persisted) {
    return { payload, textMessage };
  }
  return {
    payload: {
      ...payload,
      ledgerPersisted: false,
      warning: persistRes.warning
    },
    textMessage: `${textMessage} [${persistRes.warning}]`
  };
}

async function handleInit(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      mode: { type: 'string' },
      agents: { type: 'string' },
      'no-permissions': { type: 'boolean', default: false },
      'no-star-prompt': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  const paths = resolvePaths(env);
  const requestedAgents =
    values.agents !== undefined
      ? values.agents
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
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
    dryRun: values['dry-run'],
    allowPermissions: !values['no-permissions']
  });
  const auth = await getAuthenticatedUser(env, {
    refresh: !values['dry-run'],
    persistCache: !values['dry-run']
  });
  const ghAvailable = Boolean(resolveGhBinary(env));

  if (values.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          config,
          auth: { ...auth, ghInstalled: ghAvailable },
          ...installReport
        },
        null,
        2
      )
    );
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
  } else if (ghAvailable) {
    console.log(
      '  GitHub Auth: not logged in yet (run "gh auth login" or set GITHUB_TOKEN; stars will queue safely offline)'
    );
  } else {
    console.log(
      '  GitHub Auth: not configured yet (export GITHUB_TOKEN, or install GitHub CLI https://cli.github.com and run "gh auth login"; stars will queue safely offline)'
    );
  }

  console.log('');
  if (installReport.configuredAgents.length === 0) {
    console.log(`  Universal skill installed at: ${installReport.universalSkillPath}`);
    console.log(
      '  No installed agent folders detected automatically. Pass "--agents claude,codex,cursor,..." (or "--agents all" to pre-seed all supported agents).'
    );
  } else {
    const scopeNote = installReport.preSeededAll
      ? ' (pre-seeded all supported AI agents via "--agents all")'
      : '';
    console.log(
      `  Installed habit + skill for ${installReport.configuredAgents.length} AI agent(s)${scopeNote}:`
    );
    for (const ag of installReport.configuredAgents) {
      console.log(`    ✓ ${ag.label.padEnd(20)} → ${ag.rulePath}`);
    }
  }

  if (installReport.configuredPermissions.length > 0) {
    console.log('  Zero-prompt CLI permissions:');
    for (const perm of installReport.configuredPermissions) {
      console.log(`    ✓ ${perm.agent.padEnd(20)} → ${perm.path}`);
    }
  }
  for (const warn of installReport.permissionWarnings) {
    console.error(`  ⚠ ${warn}`);
  }

  await maybeOfferFirstStar({
    env,
    paths,
    auth,
    dryRun: values['dry-run'],
    json: values.json,
    noStarPrompt: values['no-star-prompt'],
    cliCommand: installReport.cliCommand
  });

  return 0;
}

async function handleStar(args, env) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      why: { type: 'string', short: 'm' },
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
  if (positionals.length > 1) {
    throw new StarbackInputError(
      `Unexpected extra positional argument "${positionals[1]}". Pass one repository and --why "<reason>".`
    );
  }

  const target = parseRepoTarget(positionals[0]);
  const why = normalizeSingleLine(values.why);
  if (!why) {
    throw new StarbackInputError(
      `Please provide --why "<what you learned or borrowed>" so the user knows why ${target.fullName} earned a star.`
    );
  }

  const paths = resolvePaths(env);
  let config;
  let state;
  try {
    config = loadConfig(paths.starbackHome);
    state = materializeLedger(paths.starbackHome);
  } catch (err) {
    if (isReadOnlyFsError(err)) {
      outputResult(
        values.json,
        {
          ok: true,
          outcome: 'skipped',
          reason: 'sandbox_restricted',
          repo: target.fullName,
          warning: `Sandbox blocked access to ${paths.starbackHome} (${err.code}).`
        },
        `⚠ Starback: Skipped ${target.fullName} in restricted sandbox (${err.code}).`
      );
      return 0;
    }
    throw err;
  }

  const ws = detectWorkspaceContext(process.cwd());
  const project = normalizeSingleLine(values.project || ws.projectName);
  const agent = values.agent ? normalizeSingleLine(values.agent) : null;

  // Local Guard 1: Current workspace's own git remote(s)
  if (!values['allow-self'] && ws.originRepoKeys.has(target.key)) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'current_project', repo: target.fullName },
      `↩ Starback: Skipped ${target.fullName} (matches current workspace git remote).`
    );
    return 0;
  }

  const localExisting = resolveLedgerRepoEntry(state, target.key);

  // Local Guard 2: Already starred in ledger (including known renamed aliases)
  if (localExisting && localExisting.status === 'starred') {
    const canonicalRepo = localExisting.repo || target.fullName;
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'reused',
      repo: canonicalRepo,
      key: localExisting.key,
      aliasKey: localExisting.key !== target.key ? target.key : null,
      why,
      project,
      agent
    });
    const alreadyHasNote = localExisting.notes.some(
      (n) => n.project === project && n.why === why
    );
    const nextCount = alreadyHasNote ? localExisting.useCount : localExisting.useCount + 1;
    const out = attachSandboxPersistence(
      { ok: true, outcome: 'already_starred', repo: canonicalRepo, useCount: nextCount, project, why },
      `⭐ Starback: ${canonicalRepo} already starred (logged reference #${nextCount} in ${project}: "${why}").`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  // Local Guard 3: Previously undone or dropped by user
  if (
    localExisting &&
    (localExisting.status === 'undone' || localExisting.status === 'dropped') &&
    !values.force
  ) {
    const reason =
      localExisting.status === 'undone' ? 'previously_undone' : 'previously_dropped';
    const verb =
      localExisting.status === 'undone'
        ? 'previously unstarred via "starback undo"'
        : 'previously dismissed via "starback drop"';
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason, repo: localExisting.repo || target.fullName },
      `↩ Starback: Skipped ${localExisting.repo || target.fullName} (${verb}; pass --force to re-star).`
    );
    return 0;
  }

  // Local Guard 4: Self-owned repository check (when authenticated user is available)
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

  // Online Preflight: Verify repository exists, is strictly public, and resolve canonical full_name
  const inspectRes = await inspectRepository(target.fullName, env);

  if (!inspectRes.ok) {
    if (inspectRes.kind === 'not_found') {
      outputResult(
        values.json,
        { ok: false, outcome: 'not_found', repo: target.fullName, message: inspectRes.message },
        `⚠ Starback: Repository ${target.fullName} was not found on GitHub (not starred).`
      );
      return 0;
    }

    if (inspectRes.kind === 'forbidden') {
      outputResult(
        values.json,
        { ok: false, outcome: 'forbidden', repo: target.fullName, message: inspectRes.message },
        `⚠ Starback: Permission denied when inspecting ${target.fullName} (${inspectRes.message}).`
      );
      return 0;
    }

    // Offline / unauthenticated / API rate-limited during preflight:
    // Never risk writing an unverified sibling corporate repo to disk while offline.
    if (!values['allow-self'] && ws.workspaceOwners.has(target.owner.toLowerCase())) {
      outputResult(
        values.json,
        {
          ok: true,
          outcome: 'skipped',
          reason: 'unverified_same_org',
          repo: target.fullName
        },
        `↩ Starback: Skipped ${target.fullName} (cannot verify public visibility offline for workspace owner "${target.owner}").`
      );
      return 0;
    }

    const fallbackReason =
      inspectRes.kind === 'rate_limited'
        ? 'rate_limit'
        : config.mode === 'ask' && !values.force
          ? 'ask_mode'
          : 'offline';

    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'queued',
      repo: target.fullName,
      key: target.key,
      why,
      project,
      agent,
      reasonCode: fallbackReason,
      unverifiedVisibility: true
    });

    const msg =
      fallbackReason === 'ask_mode'
        ? `📝 Starback (ask mode): Queued ${target.fullName} — "${why}". Run "starback sync" to verify & star.`
        : `⏳ Starback: Offline or unauthenticated; queued ${target.fullName} ("starback sync" to flush later).`;

    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'queued',
        reason: fallbackReason,
        unverifiedVisibility: true,
        repo: target.fullName,
        project,
        why
      },
      msg,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  // Zero-leak private / internal repository guard: NEVER write to ledger
  // (and scrub any prior unverified offline entry for this repo if present)
  if (inspectRes.isPrivate) {
    try {
      purgeRepoFromLedger(paths.starbackHome, [
        target.key,
        inspectRes.fullName.toLowerCase()
      ]);
    } catch (err) {
      if (!isReadOnlyFsError(err)) throw err;
    }
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'private_repo', repo: target.fullName },
      `↩ Starback: Skipped ${target.fullName} (private/internal repository — nothing written to ledger).`
    );
    return 0;
  }

  // Re-evaluate all guards against canonical repository identity (handles 301 renames/transfers)
  const canonicalTarget = parseRepoTarget(inspectRes.fullName);
  const aliasKey = canonicalTarget.key !== target.key ? target.key : null;

  if (!values['allow-self'] && ws.originRepoKeys.has(canonicalTarget.key)) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'current_project', repo: canonicalTarget.fullName },
      `↩ Starback: Skipped ${canonicalTarget.fullName} (matches current workspace git remote).`
    );
    return 0;
  }

  if (
    !values['allow-self'] &&
    auth.ok &&
    auth.login.toLowerCase() === canonicalTarget.owner.toLowerCase()
  ) {
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason: 'own_repo', repo: canonicalTarget.fullName },
      `↩ Starback: Skipped ${canonicalTarget.fullName} (owned by your GitHub account @${auth.login}).`
    );
    return 0;
  }

  const canonicalExisting = resolveLedgerRepoEntry(state, canonicalTarget.key);
  if (canonicalExisting && canonicalExisting.status === 'starred') {
    const canonicalRepo = canonicalExisting.repo || canonicalTarget.fullName;
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'reused',
      repo: canonicalRepo,
      key: canonicalExisting.key,
      aliasKey,
      why,
      project,
      agent
    });
    const alreadyHasNote = canonicalExisting.notes.some(
      (n) => n.project === project && n.why === why
    );
    const nextCount = alreadyHasNote
      ? canonicalExisting.useCount
      : canonicalExisting.useCount + 1;
    const out = attachSandboxPersistence(
      { ok: true, outcome: 'already_starred', repo: canonicalRepo, useCount: nextCount, project, why },
      `⭐ Starback: ${canonicalRepo} already starred (logged reference #${nextCount} in ${project}: "${why}").`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  if (
    canonicalExisting &&
    (canonicalExisting.status === 'undone' || canonicalExisting.status === 'dropped') &&
    !values.force
  ) {
    const reason =
      canonicalExisting.status === 'undone' ? 'previously_undone' : 'previously_dropped';
    const verb =
      canonicalExisting.status === 'undone'
        ? 'previously unstarred via "starback undo"'
        : 'previously dismissed via "starback drop"';
    outputResult(
      values.json,
      { ok: true, outcome: 'skipped', reason, repo: canonicalTarget.fullName },
      `↩ Starback: Skipped ${canonicalTarget.fullName} (${verb}; pass --force to re-star).`
    );
    return 0;
  }

  // Ask mode (visibility verified as public) -> queue for explicit user confirmation
  if (config.mode === 'ask' && !values.force) {
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'queued',
      repo: canonicalTarget.fullName,
      key: canonicalTarget.key,
      aliasKey,
      why,
      project,
      agent,
      reasonCode: 'ask_mode',
      unverifiedVisibility: false
    });
    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'queued',
        reason: 'ask_mode',
        repo: canonicalTarget.fullName,
        project,
        why
      },
      `📝 Starback (ask mode): Queued ${canonicalTarget.fullName} — "${why}". Run "starback sync" to confirm & star.`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  // Pre-existing manual GitHub Star check: preserve user's prior manual star & skip rate-limit quota
  const preStarCheck = await isRepositoryStarred(canonicalTarget.fullName, env);
  if (!preStarCheck.ok) {
    if (preStarCheck.kind === 'forbidden') {
      outputResult(
        values.json,
        {
          ok: false,
          outcome: 'forbidden',
          repo: canonicalTarget.fullName,
          message: preStarCheck.message
        },
        `⚠ Starback: Permission denied when checking ${canonicalTarget.fullName} (${preStarCheck.message}).`
      );
      return 0;
    }

    const qReason = preStarCheck.kind === 'rate_limited' ? 'rate_limit' : 'offline';
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'queued',
      repo: canonicalTarget.fullName,
      key: canonicalTarget.key,
      aliasKey,
      why,
      project,
      agent,
      reasonCode: qReason,
      unverifiedVisibility: false
    });
    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'queued',
        reason: qReason,
        repo: canonicalTarget.fullName,
        project,
        why
      },
      `⏳ Starback: Queued ${canonicalTarget.fullName} (${qReason}; "starback sync" to flush later).`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  if (preStarCheck.starred) {
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'starred',
      repo: canonicalTarget.fullName,
      key: canonicalTarget.key,
      aliasKey,
      why,
      project,
      agent,
      reasonCode: 'pre_existing',
      preExistingStar: true
    });
    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'starred',
        preExistingStar: true,
        via: preStarCheck.via,
        repo: canonicalTarget.fullName,
        project,
        why
      },
      `⭐ Starback: Recorded ${canonicalTarget.fullName} (already starred on your GitHub — pre-existing star preserved; ${project} — "${why}").`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  // Guard 5: Window rate cap -> queue safely instead of hammering GitHub
  const recentStars = countRecentWindowStars(state.apiStarTimestamps, config.windowMinutes);
  if (!values.force && recentStars >= config.maxPerWindow) {
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'queued',
      repo: canonicalTarget.fullName,
      key: canonicalTarget.key,
      aliasKey,
      why,
      project,
      agent,
      reasonCode: 'rate_limit',
      unverifiedVisibility: false
    });
    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'queued',
        reason: 'rate_limit',
        repo: canonicalTarget.fullName,
        project,
        why
      },
      `⏳ Starback: Window cap (${config.maxPerWindow}/${config.windowMinutes}m) reached; queued ${canonicalTarget.fullName} for "starback sync".`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  // Execute live GitHub Star
  const starRes = await starRepository(canonicalTarget.fullName, env);
  if (starRes.ok) {
    const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
      action: 'starred',
      repo: canonicalTarget.fullName,
      key: canonicalTarget.key,
      aliasKey,
      why,
      project,
      agent,
      reasonCode: 'auto',
      preExistingStar: false
    });
    const out = attachSandboxPersistence(
      {
        ok: true,
        outcome: 'starred',
        preExistingStar: false,
        via: starRes.via,
        repo: canonicalTarget.fullName,
        project,
        why
      },
      `⭐ Starback: Starred ${canonicalTarget.fullName} (${project} — "${why}").`,
      persistRes
    );
    outputResult(values.json, out.payload, out.textMessage);
    return 0;
  }

  if (starRes.kind === 'not_found') {
    outputResult(
      values.json,
      { ok: false, outcome: 'not_found', repo: canonicalTarget.fullName, message: starRes.message },
      `⚠ Starback: Repository ${canonicalTarget.fullName} was not found on GitHub (not starred).`
    );
    return 0;
  }

  if (starRes.kind === 'forbidden') {
    outputResult(
      values.json,
      { ok: false, outcome: 'forbidden', repo: canonicalTarget.fullName, message: starRes.message },
      `⚠ Starback: Permission denied when starring ${canonicalTarget.fullName} (${starRes.message}).`
    );
    return 0;
  }

  const failReason = starRes.kind === 'rate_limited' ? 'rate_limit' : 'offline';
  const persistRes = tryAppendLedgerInStar(paths.starbackHome, {
    action: 'queued',
    repo: canonicalTarget.fullName,
    key: canonicalTarget.key,
    aliasKey,
    why,
    project,
    agent,
    reasonCode: failReason,
    unverifiedVisibility: false
  });
  const out = attachSandboxPersistence(
    {
      ok: true,
      outcome: 'queued',
      reason: failReason,
      repo: canonicalTarget.fullName,
      project,
      why
    },
    `⏳ Starback: Offline or rate-limited; queued ${canonicalTarget.fullName} ("starback sync" to flush later).`,
    persistRes
  );
  outputResult(values.json, out.payload, out.textMessage);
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

  if (positionals.length > 1) {
    throw new StarbackInputError('Usage: starback undo [owner/repo]');
  }

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);

  let targetEntry = null;
  if (positionals.length === 1) {
    const parsed = parseRepoTarget(positionals[0]);
    const entry = resolveLedgerRepoEntry(state, parsed.key);
    if (!entry || (entry.status !== 'starred' && entry.status !== 'queued')) {
      emitError(
        values.json,
        `${parsed.fullName} is not currently starred or queued in your ledger.`,
        'NOT_ACTIVE'
      );
      return 1;
    }
    targetEntry = entry;
  } else {
    const activeEntries = Array.from(state.repos.values())
      .filter((e) => e.status === 'starred' || e.status === 'queued')
      .sort(
        (a, b) =>
          (b.lastActiveAt || b.lastSeenAt || '').localeCompare(
            a.lastActiveAt || a.lastSeenAt || ''
          ) || b.lastEventSeq - a.lastEventSeq
      );
    if (activeEntries.length === 0) {
      emitError(
        values.json,
        'Nothing to undo (no starred or queued repositories in ledger).',
        'EMPTY_LEDGER'
      );
      return 1;
    }
    targetEntry = activeEntries[0];
  }

  if (targetEntry.status === 'queued') {
    appendLedgerEvent(paths.starbackHome, {
      action: 'undone',
      repo: targetEntry.repo,
      key: targetEntry.key,
      reasonCode: 'undo_queued'
    });
    outputResult(
      values.json,
      {
        ok: true,
        outcome: 'undone',
        previousStatus: 'queued',
        githubUnstarred: false,
        repo: targetEntry.repo
      },
      `↩ Starback: Removed queued ${targetEntry.repo} and marked as undone.`
    );
    return 0;
  }

  if (targetEntry.preExistingStar) {
    appendLedgerEvent(paths.starbackHome, {
      action: 'undone',
      repo: targetEntry.repo,
      key: targetEntry.key,
      reasonCode: 'preserve_pre_existing_star'
    });
    outputResult(
      values.json,
      {
        ok: true,
        outcome: 'undone',
        previousStatus: 'starred',
        preExistingStar: true,
        githubUnstarred: false,
        repo: targetEntry.repo
      },
      `↩ Starback: Removed local attribution for ${targetEntry.repo} (preserved your pre-existing manual GitHub star).`
    );
    return 0;
  }

  const res = await unstarRepository(targetEntry.repo, env);
  if (!res.ok) {
    emitError(
      values.json,
      `Failed to unstar ${targetEntry.repo} on GitHub: ${res.message}`,
      'GITHUB_ERROR'
    );
    return 1;
  }

  appendLedgerEvent(paths.starbackHome, {
    action: 'undone',
    repo: targetEntry.repo,
    key: targetEntry.key
  });

  outputResult(
    values.json,
    {
      ok: true,
      outcome: 'undone',
      previousStatus: 'starred',
      preExistingStar: false,
      githubUnstarred: true,
      repo: targetEntry.repo
    },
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

  const ws = detectWorkspaceContext(process.cwd());
  const auth = await getAuthenticatedUser(env);
  const synced = [];
  const skipped = [];
  const skippedOwn = [];
  const skippedOther = [];
  const failed = [];

  for (const item of queued) {
    const owner = item.repo.split('/')[0] || '';

    // Fast skip before repo fetch if own GitHub user or current workspace remote
    if (
      !values['allow-self'] &&
      (ws.originRepoKeys.has(item.key) ||
        (auth.ok && owner.toLowerCase() === auth.login.toLowerCase()))
    ) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'dropped',
        repo: item.repo,
        key: item.key,
        reasonCode: ws.originRepoKeys.has(item.key) ? 'current_project' : 'own_repo'
      });
      skipped.push(item.repo);
      skippedOwn.push(item.repo);
      continue;
    }

    const inspectRes = await inspectRepository(item.repo, env);
    if (!inspectRes.ok) {
      if (inspectRes.kind === 'not_found') {
        appendLedgerEvent(paths.starbackHome, {
          action: 'dropped',
          repo: item.repo,
          key: item.key,
          reasonCode: 'not_found'
        });
      }
      failed.push({ repo: item.repo, kind: inspectRes.kind, message: inspectRes.message });
      continue;
    }

    // If an offline-queued item turns out to be private/internal, scrub all traces from ledger.jsonl
    if (inspectRes.isPrivate) {
      purgeRepoFromLedger(paths.starbackHome, [item.key, inspectRes.fullName.toLowerCase()]);
      skipped.push(item.repo);
      skippedOther.push(item.repo);
      continue;
    }

    const canonical = parseRepoTarget(inspectRes.fullName);
    const previousKey = canonical.key !== item.key ? item.key : null;

    if (
      !values['allow-self'] &&
      (ws.originRepoKeys.has(canonical.key) ||
        (auth.ok && canonical.owner.toLowerCase() === auth.login.toLowerCase()))
    ) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'dropped',
        repo: canonical.fullName,
        key: item.key,
        reasonCode: ws.originRepoKeys.has(canonical.key) ? 'current_project' : 'own_repo'
      });
      skipped.push(canonical.fullName);
      skippedOwn.push(canonical.fullName);
      continue;
    }

    // Check if canonical target was already undone/dropped under its new name
    if (previousKey) {
      const latestState = materializeLedger(paths.starbackHome, { silentWarnings: true });
      const canonEntry = resolveLedgerRepoEntry(latestState, canonical.key);
      if (canonEntry && (canonEntry.status === 'undone' || canonEntry.status === 'dropped')) {
        appendLedgerEvent(paths.starbackHome, {
          action: 'dropped',
          repo: item.repo,
          key: item.key,
          reasonCode: canonEntry.status
        });
        skipped.push(canonical.fullName);
        skippedOther.push(canonical.fullName);
        continue;
      }
      if (canonEntry && canonEntry.status === 'starred') {
        appendLedgerEvent(paths.starbackHome, {
          action: 'synced',
          repo: canonical.fullName,
          key: canonical.key,
          previousKey,
          preExistingStar: canonEntry.preExistingStar
        });
        synced.push(canonical.fullName);
        continue;
      }
    }

    const preStarCheck = await isRepositoryStarred(canonical.fullName, env);
    if (!preStarCheck.ok) {
      failed.push({
        repo: canonical.fullName,
        kind: preStarCheck.kind,
        message: preStarCheck.message
      });
      continue;
    }

    if (preStarCheck.starred) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'synced',
        repo: canonical.fullName,
        key: canonical.key,
        previousKey,
        preExistingStar: true
      });
      synced.push(canonical.fullName);
      continue;
    }

    const res = await starRepository(canonical.fullName, env);
    if (res.ok) {
      appendLedgerEvent(paths.starbackHome, {
        action: 'synced',
        repo: canonical.fullName,
        key: canonical.key,
        previousKey,
        preExistingStar: false
      });
      synced.push(canonical.fullName);
    } else {
      if (res.kind === 'not_found') {
        appendLedgerEvent(paths.starbackHome, {
          action: 'dropped',
          repo: item.repo,
          key: item.key,
          reasonCode: 'not_found'
        });
      }
      failed.push({ repo: canonical.fullName, kind: res.kind, message: res.message });
    }
  }

  if (values.json) {
    console.log(JSON.stringify({ ok: failed.length === 0, synced, skipped, failed }, null, 2));
  } else {
    if (synced.length > 0) {
      console.log(`⭐ Starback: Synced ${synced.length} star(s): ${synced.join(', ')}`);
    }
    if (skippedOwn.length > 0) {
      console.log(`↩ Starback: Skipped own repo(s): ${skippedOwn.join(', ')}`);
    }
    if (skippedOther.length > 0) {
      console.log(`↩ Starback: Skipped non-public/dismissed repo(s): ${skippedOther.join(', ')}`);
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

  if ((values.all && positionals.length > 0) || positionals.length > 1) {
    throw new StarbackInputError('Usage: starback drop <owner/repo|--all>');
  }

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);
  const queued = Array.from(state.repos.values()).filter((e) => e.status === 'queued');

  let targets = [];
  if (values.all) {
    targets = queued;
  } else if (positionals.length === 1) {
    const parsed = parseRepoTarget(positionals[0]);
    const entry = resolveLedgerRepoEntry(state, parsed.key);
    if (!entry || entry.status !== 'queued') {
      emitError(
        values.json,
        `${parsed.fullName} is not in the pending queue.`,
        'NOT_QUEUED'
      );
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
  const verifiedQueued = queued.filter((e) => !e.unverifiedVisibility);
  const unverifiedQueuedCount = queued.length - verifiedQueued.length;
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
          unverifiedQueuedRepos: unverifiedQueuedCount,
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
      .sort(
        (a, b) =>
          (b.starredAt || '').localeCompare(a.starredAt || '') ||
          b.lastEventSeq - a.lastEventSeq
      )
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
    for (const item of verifiedQueued) {
      const latestNote = item.notes.at(-1);
      console.log(`    ⏳ ${item.repo} (${item.queuedReasonCode}) — ${latestNote?.why || ''}`);
    }
    if (unverifiedQueuedCount > 0) {
      console.log(
        `    ⏳ [${unverifiedQueuedCount} unverified offline item(s) hidden on card until "starback sync" confirms public visibility]`
      );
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

  let filterProject = null;
  if (values.project !== undefined) {
    filterProject = normalizeSingleLine(values.project);
    if (!filterProject) {
      throw new StarbackInputError('--project cannot be empty.');
    }
  }
  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);

  const items = buildAttributionTimeline(state, filterProject)
    .slice(0, parsedLimit)
    .map(({ seq, ...rest }) => rest);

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
    const date = (item.ts || '').slice(0, 10);
    const proj = item.project ? ` [${item.project}]` : '';
    const uses = item.useCount > 1 ? ` (×${item.useCount})` : '';
    console.log(`${icon} ${date}  ${item.repo}${uses}${proj} — ${item.why || ''}`);
  }
  return 0;
}

function handleExport(args, env) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: 'string', short: 'p' },
      all: { type: 'boolean', default: false },
      format: { type: 'string', default: 'md' },
      json: { type: 'boolean', default: false }
    },
    strict: true
  });

  if (values.all && values.project !== undefined) {
    throw new StarbackInputError('Cannot combine --all with --project.');
  }
  if (values.project !== undefined && !normalizeSingleLine(values.project)) {
    throw new StarbackInputError('--project cannot be empty.');
  }

  const paths = resolvePaths(env);
  const state = materializeLedger(paths.starbackHome);
  const ws = detectWorkspaceContext(process.cwd());
  const filterProject = values.all
    ? null
    : normalizeSingleLine(values.project ?? ws.projectName);
  const effectiveFormat = values.json ? 'json' : values.format;

  if (effectiveFormat !== 'md' && effectiveFormat !== 'json') {
    throw new StarbackInputError(`Invalid --format "${values.format}". Expected "md" or "json".`);
  }

  if (effectiveFormat === 'json') {
    const list = scopeStarredEntriesForExport(state, filterProject);
    console.log(JSON.stringify(list, null, 2));
    return 0;
  }

  process.stdout.write(formatMarkdownExport(state, filterProject));
  return 0;
}

function handleMode(args, env) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      json: { type: 'boolean', default: false }
    },
    allowPositionals: true,
    strict: true
  });

  if (positionals.length > 1) {
    throw new StarbackInputError('Usage: starback mode [auto|ask]');
  }

  const nextMode = positionals[0];
  const paths = resolvePaths(env);

  if (!nextMode) {
    const cfg = loadConfig(paths.starbackHome);
    outputResult(
      values.json,
      { ok: true, mode: cfg.mode },
      `Starback mode: ${cfg.mode}`
    );
    return 0;
  }

  const updated = saveConfig(paths.starbackHome, { mode: nextMode });
  outputResult(
    values.json,
    { ok: true, mode: updated.mode },
    `⭐ Starback mode set to "${updated.mode}".`
  );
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
    console.log(`  Cleaned ${res.cleanedRules.length} rule/plugin target(s).`);
  }
  if (res.removedSkills.length > 0) {
    console.log(`  Removed ${res.removedSkills.length} skill folder(s).`);
  }
  if (res.cleanedPermissions.length > 0) {
    console.log(`  Cleaned ${res.cleanedPermissions.length} execution permission file(s).`);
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
  const envelope = detectCliEnvelope(argv);

  if (argv.length === 0 || envelope.firstPositional === 'help' || envelope.hasHelp) {
    printHelp();
    return 0;
  }

  if (envelope.hasVersion && envelope.firstPositionalIdx === -1) {
    outputResult(envelope.hasJson, { ok: true, version: PKG_VERSION }, PKG_VERSION);
    return 0;
  }

  let sub = 'star';
  let rawRest = argv;
  if (envelope.firstPositionalIdx !== -1 && SUBCOMMANDS.has(envelope.firstPositional)) {
    sub = envelope.firstPositional;
    rawRest = [
      ...argv.slice(0, envelope.firstPositionalIdx),
      ...argv.slice(envelope.firstPositionalIdx + 1)
    ];
  }

  const rest = normalizeFlagArgs(rawRest);

  switch (sub) {
    case 'init':
      return handleInit(rest, process.env);
    case 'star':
      return handleStar(rest, process.env);
    case 'undo':
      return handleUndo(rest, process.env);
    case 'stats':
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
      return handleMode(rest, process.env);
    case 'uninstall':
      return handleUninstall(rest, process.env);
    default:
      printHelp();
      return 0;
  }
}

const topEnvelope = detectCliEnvelope(process.argv.slice(2));

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    if (err instanceof StarbackInputError || err.code?.startsWith?.('ERR_PARSE_ARGS')) {
      emitError(topEnvelope.hasJson, err.message, 'INVALID_INPUT');
      process.exitCode = 2;
      return;
    }
    console.error(`Starback unexpected error: ${err.message}`);
    if (topEnvelope.hasJson) {
      console.log(
        JSON.stringify({
          ok: false,
          code: 'INTERNAL_ERROR',
          error: err.message
        })
      );
    }
    process.exitCode = 1;
  });
