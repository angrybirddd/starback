import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StarbackInputError } from './repo.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto',
  maxPerWindow: 3,
  windowMinutes: 10
});

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function resolvePaths(env = process.env) {
  const homeDir = env.HOME || env.USERPROFILE || os.homedir();
  const starbackHome = env.STARBACK_HOME
    ? path.resolve(env.STARBACK_HOME)
    : path.join(homeDir, '.starback');

  return {
    homeDir,
    starbackHome,
    configPath: path.join(starbackHome, 'config.json'),
    cachePath: path.join(starbackHome, 'cache.json'),
    ledgerPath: path.join(starbackHome, 'ledger.jsonl'),
    runtimeDir: path.join(starbackHome, 'runtime'),
    binDir: path.join(starbackHome, 'bin')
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
  writeJsonAtomic(path.join(starbackHome, 'config.json'), next);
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
  writeJsonAtomic(path.join(starbackHome, 'cache.json'), cacheEntry);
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
  fs.mkdirSync(starbackHome, { recursive: true });
  fs.appendFileSync(
    path.join(starbackHome, 'ledger.jsonl'),
    JSON.stringify(record) + '\n',
    'utf8'
  );
  return record;
}

export function readLedgerEvents(starbackHome) {
  const ledgerPath = path.join(starbackHome, 'ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }
  const content = fs.readFileSync(ledgerPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (err) {
      throw new Error(`Corrupted ledger JSONL at ${ledgerPath}:${i + 1}: ${err.message}`);
    }
  }
  return events;
}

export function materializeLedger(starbackHome) {
  const events = readLedgerEvents(starbackHome);
  const repos = new Map();
  const apiStarTimestamps = [];

  for (const ev of events) {
    const key = (ev.key || ev.repo || '').toLowerCase();
    if (!key) continue;

    let entry = repos.get(key);
    if (!entry) {
      entry = {
        key,
        repo: ev.repo,
        status: 'unknown', // 'starred' | 'queued' | 'undone' | 'dropped'
        useCount: 0,
        firstSeenAt: ev.ts,
        lastSeenAt: ev.ts,
        starredAt: null,
        queuedReasonCode: null,
        projects: [],
        notes: []
      };
      repos.set(key, entry);
    }

    if (!entry.repo || ev.action === 'starred' || ev.action === 'synced') {
      entry.repo = ev.repo || entry.repo;
    }
    entry.lastSeenAt = ev.ts;

    const addNote = () => {
      if (ev.project && !entry.projects.includes(ev.project)) {
        entry.projects.push(ev.project);
      }
      if (ev.why) {
        const duplicate = entry.notes.some(
          (n) => n.project === ev.project && n.why === ev.why
        );
        if (!duplicate) {
          entry.notes.push({
            ts: ev.ts,
            project: ev.project || '',
            why: ev.why
          });
        }
      }
    };

    switch (ev.action) {
      case 'starred': {
        entry.status = 'starred';
        entry.starredAt = ev.ts;
        entry.queuedReasonCode = null;
        entry.useCount += 1;
        addNote();
        apiStarTimestamps.push(Date.parse(ev.ts));
        break;
      }
      case 'reused': {
        entry.status = 'starred';
        entry.useCount += 1;
        addNote();
        break;
      }
      case 'queued': {
        const alreadyQueuedSameNote =
          entry.status === 'queued' &&
          entry.notes.some((n) => n.project === ev.project && n.why === ev.why);
        if (entry.status !== 'starred') {
          entry.status = 'queued';
          entry.queuedReasonCode = ev.reasonCode || 'ask_mode';
        }
        if (!alreadyQueuedSameNote) {
          entry.useCount += 1;
        }
        addNote();
        break;
      }
      case 'synced': {
        entry.status = 'starred';
        entry.starredAt = ev.ts;
        entry.queuedReasonCode = null;
        if (entry.useCount === 0) {
          entry.useCount = 1;
        }
        addNote();
        apiStarTimestamps.push(Date.parse(ev.ts));
        break;
      }
      case 'undone': {
        entry.status = 'undone';
        entry.starredAt = null;
        entry.queuedReasonCode = null;
        entry.useCount = 0;
        entry.projects = [];
        entry.notes = [];
        break;
      }
      case 'dropped': {
        if (entry.status === 'queued') {
          entry.status = 'dropped';
          entry.queuedReasonCode = null;
          entry.useCount = 0;
          entry.projects = [];
          entry.notes = [];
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
    apiStarTimestamps: apiStarTimestamps.filter((n) => Number.isFinite(n))
  };
}

export function countRecentWindowStars(apiStarTimestamps, windowMinutes, nowMs = Date.now()) {
  const cutoff = nowMs - windowMinutes * 60 * 1000;
  return apiStarTimestamps.filter((ts) => ts >= cutoff).length;
}

export function formatMarkdownExport(state, filterProject = null) {
  const starred = Array.from(state.repos.values())
    .filter((entry) => entry.status === 'starred')
    .filter((entry) => !filterProject || entry.projects.includes(filterProject))
    .sort((a, b) => (a.starredAt || '').localeCompare(b.starredAt || ''));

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
    const relevantNotes = filterProject
      ? item.notes.filter((n) => !n.project || n.project === filterProject)
      : item.notes;
    const summary =
      relevantNotes.map((n) => n.why).filter(Boolean).join('; ') ||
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
