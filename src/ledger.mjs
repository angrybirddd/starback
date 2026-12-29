import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StarbackInputError } from './repo.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto',
  maxPerWindow: 3,
  windowMinutes: 10
});

export function isReadOnlyFsError(err) {
  return Boolean(
    err &&
      (err.code === 'EACCES' ||
        err.code === 'EPERM' ||
        err.code === 'EROFS')
  );
}

export function ensurePrivateDir(dirPath) {
  const existed = fs.existsSync(dirPath);
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (!existed && process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // Ignore chmod issues on special filesystems
    }
  }
}

function writeJsonAtomic(filePath, data, { privateFile = true } = {}) {
  const dir = path.dirname(filePath);
  if (privateFile) {
    ensurePrivateDir(dir);
  } else {
    fs.mkdirSync(dir, { recursive: true });
  }
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', {
      encoding: 'utf8',
      mode: privateFile ? 0o600 : 0o644
    });
    if (privateFile && process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod issues on special filesystems
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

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

export function safeRealpath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let current = resolved;
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function isSamePath(pathA, pathB, platform = process.platform) {
  if (platform === process.platform) {
    const realA = safeRealpath(pathA);
    const realB = safeRealpath(pathB);
    return platform === 'win32'
      ? realA.toLowerCase() === realB.toLowerCase()
      : realA === realB;
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  const normA = p.resolve(pathA);
  const normB = p.resolve(pathB);
  return platform === 'win32'
    ? normA.toLowerCase() === normB.toLowerCase()
    : normA === normB;
}

export function resolvePaths(env = process.env, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const userProfile = getEnvVar(env, 'USERPROFILE', platform);
  const home = getEnvVar(env, 'HOME', platform);
  const starbackHomeEnv = getEnvVar(env, 'STARBACK_HOME', platform);
  const agentHomeEnv = getEnvVar(env, 'STARBACK_AGENT_HOME', platform);

  const fallbackHome =
    platform === process.platform
      ? os.homedir()
      : platform === 'win32'
        ? 'C:\\Users\\Default'
        : '/home/default';

  const systemHome =
    platform === 'win32'
      ? userProfile || fallbackHome
      : home || userProfile || fallbackHome;

  const defaultStarbackHome = p.join(systemHome, '.starback');

  let starbackHome;
  if (starbackHomeEnv) {
    starbackHome = p.resolve(starbackHomeEnv);
  } else if (agentHomeEnv) {
    starbackHome = p.join(p.resolve(agentHomeEnv), '.starback');
  } else {
    starbackHome = defaultStarbackHome;
  }

  let homeDir;
  if (agentHomeEnv) {
    homeDir = p.resolve(agentHomeEnv);
  } else if (
    starbackHomeEnv &&
    !isSamePath(starbackHome, defaultStarbackHome, platform)
  ) {
    // Isolate AI agent config writes inside STARBACK_HOME when a custom
    // STARBACK_HOME is set without an explicit STARBACK_AGENT_HOME, preventing
    // accidental pollution of real user home agent configs or ~/.local/bin.
    homeDir = p.join(starbackHome, 'agent-home');
  } else {
    homeDir = systemHome;
  }

  return {
    homeDir,
    systemHome,
    starbackHome,
    configPath: p.join(starbackHome, 'config.json'),
    cachePath: p.join(starbackHome, 'cache.json'),
    ledgerPath: p.join(starbackHome, 'ledger.jsonl'),
    runtimeDir: p.join(starbackHome, 'runtime'),
    binDir: p.join(starbackHome, 'bin')
  };
}

export function loadConfig(starbackHome) {
  const configPath = path.join(starbackHome, 'config.json');
  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupted Starback config at ${configPath}: ${err.message}`);
  }
  return validateConfig({ ...DEFAULT_CONFIG, ...parsed });
}

export function validateConfig(cfg) {
  if (cfg.mode !== 'auto' && cfg.mode !== 'ask') {
    throw new StarbackInputError(`Invalid mode "${cfg.mode}". Expected "auto" or "ask".`);
  }
  const maxPerWindow = Number(cfg.maxPerWindow);
  if (!Number.isInteger(maxPerWindow) || maxPerWindow < 1 || maxPerWindow > 50) {
    throw new StarbackInputError(`Invalid maxPerWindow "${cfg.maxPerWindow}". Expected integer 1..50.`);
  }
  const windowMinutes = Number(cfg.windowMinutes);
  if (!Number.isFinite(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
    throw new StarbackInputError(`Invalid windowMinutes "${cfg.windowMinutes}". Expected 1..1440.`);
  }
  return {
    mode: cfg.mode,
    maxPerWindow,
    windowMinutes
  };
}

export function saveConfig(starbackHome, updates) {
  const current = loadConfig(starbackHome);
  const next = validateConfig({ ...current, ...updates });
  writeJsonAtomic(path.join(starbackHome, 'config.json'), next, { privateFile: true });
  return next;
}

export function loadAuthCache(starbackHome) {
  const cachePath = path.join(starbackHome, 'cache.json');
  if (!fs.existsSync(cachePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
}

export function saveAuthCache(starbackHome, cacheEntry) {
  writeJsonAtomic(path.join(starbackHome, 'cache.json'), cacheEntry, { privateFile: true });
}

function ledgerEndsWithNewline(ledgerPath) {
  try {
    const stat = fs.statSync(ledgerPath);
    if (stat.size === 0) return true;
    const fd = fs.openSync(ledgerPath, 'r');
    try {
      const buf = Buffer.alloc(1);
      fs.readSync(fd, buf, 0, 1, stat.size - 1);
      return buf[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return true;
  }
}

export function appendLedgerEvent(starbackHome, event) {
  if (!event || !event.action || !event.repo || !event.key) {
    throw new Error('Ledger event requires action, repo, and key.');
  }
  const record = {
    ts: event.ts || new Date().toISOString(),
    action: event.action,
    repo: event.repo,
    key: event.key,
    why: event.why || '',
    project: event.project || '',
    agent: event.agent || null,
    reasonCode: event.reasonCode || null
  };
  if (event.preExistingStar) {
    record.preExistingStar = true;
  }
  if (event.unverifiedVisibility) {
    record.unverifiedVisibility = true;
  }
  if (event.aliasKey && event.aliasKey.toLowerCase() !== event.key.toLowerCase()) {
    record.aliasKey = event.aliasKey.toLowerCase();
  }
  if (event.previousKey && event.previousKey.toLowerCase() !== event.key.toLowerCase()) {
    record.previousKey = event.previousKey.toLowerCase();
  }

  ensurePrivateDir(starbackHome);
  const ledgerPath = path.join(starbackHome, 'ledger.jsonl');
  const prefix = fs.existsSync(ledgerPath) && !ledgerEndsWithNewline(ledgerPath) ? '\n' : '';
  fs.appendFileSync(ledgerPath, `${prefix}${JSON.stringify(record)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(ledgerPath, 0o600);
    } catch {
      // Ignore chmod issues on special filesystems
    }
  }
  return record;
}

export function purgeRepoFromLedger(starbackHome, keysToPurge) {
  const ledgerPath = path.join(starbackHome, 'ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) return false;

  const purgeSet = new Set(
    Array.from(keysToPurge || [])
      .filter(Boolean)
      .map((k) => String(k).toLowerCase())
  );
  if (purgeSet.size === 0) return false;

  const raw = fs.readFileSync(ledgerPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let removed = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      const candidates = [
        parsed?.key,
        parsed?.repo,
        parsed?.aliasKey,
        parsed?.previousKey
      ]
        .filter(Boolean)
        .map((v) => String(v).toLowerCase());
      if (candidates.some((c) => purgeSet.has(c))) {
        removed = true;
        continue;
      }
    } catch {
      // Preserve or skip malformed lines independently
      continue;
    }
    kept.push(line);
  }

  if (!removed) return false;

  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const tmpPath = `${ledgerPath}.${nonce}.tmp`;
  try {
    const nextContent = kept.length > 0 ? `${kept.join('\n')}\n` : '';
    fs.writeFileSync(tmpPath, nextContent, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore
      }
    }
    fs.renameSync(tmpPath, ledgerPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore
    }
    throw err;
  }
  return true;
}

export function readLedgerEvents(starbackHome, { silentWarnings = false } = {}) {
  const ledgerPath = path.join(starbackHome, 'ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }
  const content = fs.readFileSync(ledgerPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const events = [];
  const badLineNumbers = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof parsed.action === 'string' &&
        (typeof parsed.key === 'string' || typeof parsed.repo === 'string')
      ) {
        events.push(parsed);
      } else {
        badLineNumbers.push(i + 1);
      }
    } catch {
      badLineNumbers.push(i + 1);
    }
  }

  if (badLineNumbers.length > 0 && !silentWarnings) {
    console.error(
      `⚠ Starback warning: Ignored ${badLineNumbers.length} corrupted/truncated line(s) in ${ledgerPath} (line ${badLineNumbers.join(', ')}).`
    );
  }

  return events;
}

export function resolveLedgerRepoEntry(state, rawKey) {
  const normalized = String(rawKey || '').toLowerCase();
  if (!normalized) return null;
  const canonicalKey = state.aliases.get(normalized) || normalized;
  return state.repos.get(canonicalKey) || state.repos.get(normalized) || null;
}

export function materializeLedger(starbackHome, options = {}) {
  const events = readLedgerEvents(starbackHome, options);
  const repos = new Map();
  const aliases = new Map();
  const apiStarTimestamps = [];

  for (let seq = 0; seq < events.length; seq += 1) {
    const ev = events[seq];
    const rawKey = (ev.key || ev.repo || '').toLowerCase();
    if (!rawKey) continue;

    if (ev.aliasKey) {
      aliases.set(String(ev.aliasKey).toLowerCase(), rawKey);
    }
    if (ev.previousKey) {
      aliases.set(String(ev.previousKey).toLowerCase(), rawKey);
    }

    const key =
      ev.action === 'starred' || ev.action === 'synced'
        ? rawKey
        : aliases.get(rawKey) || rawKey;

    let entry = repos.get(key);
    if (!entry) {
      entry = {
        key,
        repo: ev.repo || rawKey,
        status: 'unknown', // 'starred' | 'queued' | 'undone' | 'dropped'
        useCount: 0,
        firstSeenAt: ev.ts,
        lastSeenAt: ev.ts,
        lastActiveAt: null,
        lastEventSeq: seq,
        starredAt: null,
        queuedReasonCode: null,
        preExistingStar: false,
        unverifiedVisibility: false,
        projects: [],
        notes: [],
        history: []
      };
      repos.set(key, entry);
    }

    // Merge queued history if repository was renamed before/during sync or live star
    const migrateKeys = [ev.previousKey, ev.aliasKey]
      .filter(Boolean)
      .map((k) => String(k).toLowerCase());
    for (const prevKey of migrateKeys) {
      if (prevKey !== key && repos.has(prevKey)) {
        const prevEntry = repos.get(prevKey);
        if (entry.status === 'unknown' && prevEntry.status !== 'unknown') {
          entry.status = prevEntry.status;
          entry.queuedReasonCode = prevEntry.queuedReasonCode;
          entry.unverifiedVisibility = prevEntry.unverifiedVisibility;
          entry.starredAt = entry.starredAt || prevEntry.starredAt;
          entry.lastActiveAt = entry.lastActiveAt || prevEntry.lastActiveAt;
          entry.preExistingStar = entry.preExistingStar || prevEntry.preExistingStar;
        }
        for (const p of prevEntry.projects) {
          if (p && !entry.projects.includes(p)) {
            entry.projects.push(p);
          }
        }
        for (const n of prevEntry.notes) {
          const dup = entry.notes.some((en) => en.project === n.project && en.why === n.why);
          if (!dup) {
            entry.notes.push({ ...n });
            entry.useCount += 1;
          }
        }
        for (const h of prevEntry.history) {
          const dupH = entry.history.some(
            (eh) => eh.project === h.project && eh.why === h.why
          );
          if (!dupH) {
            entry.history.push({ ...h });
          }
        }
        if (prevEntry.notes.length === 0 && prevEntry.useCount > 0 && entry.useCount === 0) {
          entry.useCount = prevEntry.useCount;
        }
        repos.delete(prevKey);
      }
    }

    if (!entry.repo || ev.action === 'starred' || ev.action === 'synced') {
      entry.repo = ev.repo || entry.repo;
    }
    entry.lastSeenAt = ev.ts;

    const recordNoteAndHistory = (dedupeSameQueuedNote = false) => {
      const proj = ev.project || '';
      const why = ev.why || '';
      if (proj && !entry.projects.includes(proj)) {
        entry.projects.push(proj);
      }
      if (why) {
        const duplicateNote = entry.notes.some(
          (n) => n.project === proj && n.why === why
        );
        if (!duplicateNote) {
          entry.notes.push({
            ts: ev.ts,
            project: proj,
            why
          });
        }
        if (dedupeSameQueuedNote) {
          const existingHist = entry.history.find(
            (h) => h.project === proj && h.why === why
          );
          if (existingHist) {
            existingHist.ts = ev.ts;
            existingHist.seq = seq;
            existingHist.action = ev.action;
            return;
          }
        }
        entry.history.push({
          ts: ev.ts,
          seq,
          action: ev.action,
          project: proj,
          why,
          agent: ev.agent || null
        });
      }
    };

    switch (ev.action) {
      case 'starred': {
        const proj = ev.project || '';
        const why = ev.why || '';
        const wasQueuedWithSameNote =
          entry.status === 'queued' &&
          entry.notes.some((n) => n.project === proj && n.why === why);

        entry.status = 'starred';
        entry.starredAt = ev.ts;
        entry.lastActiveAt = ev.ts;
        entry.lastEventSeq = seq;
        entry.queuedReasonCode = null;
        entry.preExistingStar = Boolean(ev.preExistingStar);
        entry.unverifiedVisibility = false;
        if (!wasQueuedWithSameNote) {
          entry.useCount += 1;
        }
        recordNoteAndHistory(wasQueuedWithSameNote);
        if (!ev.preExistingStar) {
          apiStarTimestamps.push(Date.parse(ev.ts));
        }
        break;
      }
      case 'reused': {
        const proj = ev.project || '';
        const why = ev.why || '';
        const alreadyRecordedSameNote = entry.notes.some(
          (n) => n.project === proj && n.why === why
        );
        entry.status = 'starred';
        entry.lastActiveAt = ev.ts;
        entry.lastEventSeq = seq;
        if (!alreadyRecordedSameNote) {
          entry.useCount += 1;
        }
        recordNoteAndHistory(alreadyRecordedSameNote);
        break;
      }
      case 'queued': {
        const proj = ev.project || '';
        const why = ev.why || '';
        const alreadyQueuedSameNote =
          entry.status === 'queued' &&
          entry.notes.some((n) => n.project === proj && n.why === why);

        if (entry.status !== 'starred') {
          if (entry.status !== 'queued') {
            entry.unverifiedVisibility = Boolean(ev.unverifiedVisibility);
          } else {
            entry.unverifiedVisibility =
              entry.unverifiedVisibility && Boolean(ev.unverifiedVisibility);
          }
          entry.status = 'queued';
          entry.queuedReasonCode = ev.reasonCode || 'ask_mode';
          entry.lastActiveAt = ev.ts;
          entry.lastEventSeq = seq;
        }
        if (!alreadyQueuedSameNote) {
          entry.useCount += 1;
        }
        recordNoteAndHistory(alreadyQueuedSameNote);
        break;
      }
      case 'synced': {
        entry.status = 'starred';
        entry.starredAt = ev.ts;
        entry.lastActiveAt = ev.ts;
        entry.lastEventSeq = seq;
        entry.queuedReasonCode = null;
        entry.preExistingStar = Boolean(ev.preExistingStar || entry.preExistingStar);
        entry.unverifiedVisibility = false;
        if (entry.useCount === 0) {
          entry.useCount = Math.max(1, entry.notes.length);
        }
        if (!entry.preExistingStar) {
          apiStarTimestamps.push(Date.parse(ev.ts));
        }
        break;
      }
      case 'undone': {
        entry.status = 'undone';
        entry.starredAt = null;
        entry.lastActiveAt = null;
        entry.lastEventSeq = seq;
        entry.queuedReasonCode = null;
        entry.preExistingStar = false;
        entry.unverifiedVisibility = false;
        entry.useCount = 0;
        entry.projects = [];
        entry.notes = [];
        entry.history = [];
        break;
      }
      case 'dropped': {
        if (entry.status === 'queued' || entry.status === 'unknown') {
          entry.status = 'dropped';
          entry.starredAt = null;
          entry.lastActiveAt = null;
          entry.lastEventSeq = seq;
          entry.queuedReasonCode = null;
          entry.preExistingStar = false;
          entry.unverifiedVisibility = false;
          entry.useCount = 0;
          entry.projects = [];
          entry.notes = [];
          entry.history = [];
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    events,
    repos,
    aliases,
    apiStarTimestamps: apiStarTimestamps.filter((n) => Number.isFinite(n))
  };
}

export function buildAttributionTimeline(state, filterProject = null) {
  const items = [];
  for (const entry of state.repos.values()) {
    if (entry.status !== 'starred' && entry.status !== 'queued') continue;
    const matchingHistory = filterProject
      ? entry.history.filter((h) => h.project === filterProject)
      : entry.history;

    if (matchingHistory.length === 0) {
      if (!filterProject) {
        items.push({
          ts: entry.starredAt || entry.lastSeenAt,
          seq: entry.lastEventSeq,
          status: entry.status,
          repo: entry.repo,
          key: entry.key,
          project: '',
          why: '',
          agent: null,
          useCount: entry.useCount,
          unverifiedVisibility: entry.unverifiedVisibility
        });
      }
      continue;
    }

    for (const h of matchingHistory) {
      items.push({
        ts: h.ts,
        seq: h.seq,
        status: entry.status,
        repo: entry.repo,
        key: entry.key,
        project: h.project,
        why: h.why,
        agent: h.agent,
        useCount: filterProject ? matchingHistory.length : entry.useCount,
        unverifiedVisibility: entry.unverifiedVisibility
      });
    }
  }

  items.sort((a, b) => (b.ts || '').localeCompare(a.ts || '') || b.seq - a.seq);
  return items;
}

export function countRecentWindowStars(apiStarTimestamps, windowMinutes, nowMs = Date.now()) {
  const cutoff = nowMs - windowMinutes * 60 * 1000;
  return apiStarTimestamps.filter((ts) => ts >= cutoff).length;
}

export function scopeStarredEntriesForExport(state, filterProject = null) {
  const starred = Array.from(state.repos.values())
    .filter((entry) => entry.status === 'starred')
    .filter((entry) => !filterProject || entry.projects.includes(filterProject))
    .sort((a, b) => (a.starredAt || '').localeCompare(b.starredAt || ''));

  return starred.map((entry) => {
    const notes = filterProject
      ? entry.notes.filter((n) => n.project === filterProject)
      : entry.notes.map((n) => ({ ...n }));
    const projects = filterProject ? [filterProject] : [...entry.projects];
    const useCount = filterProject ? Math.max(1, notes.length) : entry.useCount;

    return {
      key: entry.key,
      repo: entry.repo,
      status: entry.status,
      useCount,
      firstSeenAt: notes[0]?.ts || entry.firstSeenAt,
      lastSeenAt: notes.at(-1)?.ts || entry.lastSeenAt,
      starredAt: entry.starredAt,
      preExistingStar: entry.preExistingStar,
      projects,
      notes
    };
  });
}

export function formatMarkdownExport(state, filterProject = null) {
  const starred = scopeStarredEntriesForExport(state, filterProject);

  const heading = filterProject
    ? `## Open Source Acknowledgments (${filterProject})`
    : '## Open Source Acknowledgments';

  if (starred.length === 0) {
    return `${heading}\n\n_No starred open-source references recorded yet._\n`;
  }

  const lines = [
    heading,
    '',
    'Repositories whose code, architecture, or discussions inspired solutions in this project:',
    ''
  ];

  for (const item of starred) {
    const summary =
      item.notes.map((n) => n.why).filter(Boolean).join('; ') ||
      'Referenced during AI-assisted development';
    lines.push(`- [${item.repo}](https://github.com/${item.repo}) — ${summary}`);
  }

  lines.push(
    '',
    '_Attributed and starred back automatically via [Starback](https://github.com/angrybirddd/starback)._',
    ''
  );
  return lines.join('\n');
}
