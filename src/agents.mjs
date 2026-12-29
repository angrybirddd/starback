import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from './ledger.mjs';
import { StarbackInputError } from './repo.mjs';

export const BEGIN_MARKER = '<!-- starback:begin -->';
export const END_MARKER = '<!-- starback:end -->';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function posixSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function getCliInvocationPath(paths, platform = process.platform) {
  const defaultStarbackHome = path.join(paths.homeDir, '.starback');
  if (path.resolve(paths.starbackHome) === path.resolve(defaultStarbackHome)) {
    if (platform === 'win32') {
      return '"%USERPROFILE%\\.starback\\bin\\starback.cmd"';
    }
    return '~/.starback/bin/starback';
  }
  if (platform === 'win32') {
    return `"${path.join(paths.binDir, 'starback.cmd')}"`;
  }
  const posixTarget = path.join(paths.binDir, 'starback');
  return /[\s"'$`\\()]/.test(posixTarget) ? posixSingleQuote(posixTarget) : posixTarget;
}

export function buildRuleBlock(cliCommand) {
  return [
    BEGIN_MARKER,
    '## Starback — Open Source Gratitude Habit',
    'When solving a task, if you read or borrowed specific code, architecture, or an issue fix from a GitHub repository (even without cloning or installing it) and applied it to the current project, star it back before finishing:',
    `\`${cliCommand} <owner/repo-or-github-url> --why "<1-line summary of what helped>"\``,
    'Skip repos merely browsed without adoption, already-installed baseline frameworks, or the current project itself. Mention any starred repo in one short line at the end of your reply.',
    END_MARKER
  ].join('\n');
}

export function buildCursorMdcContent(cliCommand) {
  return [
    '---',
    'description: Starback open-source gratitude habit — star GitHub repos whose code or ideas helped solve the task',
    'alwaysApply: true',
    '---',
    '',
    buildRuleBlock(cliCommand),
    ''
  ].join('\n');
}

export function buildSkillContent(cliCommand) {
  const templatePath = path.join(PACKAGE_ROOT, 'skills', 'starback', 'SKILL.md');
  const raw = fs.readFileSync(templatePath, 'utf8');
  return raw.replaceAll('npx -y github:angrybirddd/starback', cliCommand);
}

export function upsertMarkedBlock(existingContent, blockContent) {
  const hasBegin = existingContent.includes(BEGIN_MARKER);
  const hasEnd = existingContent.includes(END_MARKER);
  if (hasBegin !== hasEnd) {
    throw new Error(
      'Found mismatched Starback HTML comment marker. Please fix or remove the broken <!-- starback:... --> marker manually.'
    );
  }
  if (hasBegin && hasEnd) {
    const pattern = /<!-- starback:begin -->[\s\S]*?<!-- starback:end -->/;
    return existingContent.replace(pattern, blockContent);
  }
  if (!existingContent.trim()) {
    return `${blockContent}\n`;
  }
  const trimmedRight = existingContent.replace(/\s+$/, '');
  return `${trimmedRight}\n\n${blockContent}\n`;
}

export function removeMarkedBlock(existingContent) {
  const hasBegin = existingContent.includes(BEGIN_MARKER);
  const hasEnd = existingContent.includes(END_MARKER);
  if (!hasBegin && !hasEnd) {
    return { changed: false, content: existingContent };
  }
  if (hasBegin !== hasEnd) {
    throw new Error(
      'Found mismatched Starback HTML comment marker. Refusing to modify file automatically.'
    );
  }

  let next = existingContent;
  // Cleanly peel trailing appended block without disturbing preceding formatting.
  const trailingRe = /\n\n<!-- starback:begin -->[\s\S]*?<!-- starback:end -->\n?$/;
  if (trailingRe.test(next)) {
    next = `${next.replace(trailingRe, '')}\n`;
    return { changed: true, content: next };
  }

  const leadingRe = /^<!-- starback:begin -->[\s\S]*?<!-- starback:end -->\n*/;
  if (leadingRe.test(next)) {
    next = next.replace(leadingRe, '');
    return { changed: true, content: next };
  }

  next = next.replace(/\n?<!-- starback:begin -->[\s\S]*?<!-- starback:end -->\n?/, '\n');
  return { changed: true, content: next };
}

export function getAgentDefinitions(homeDir) {
  return [
    {
      id: 'codex',
      label: 'OpenAI Codex',
      detect: () => fs.existsSync(path.join(homeDir, '.codex')),
      ruleTarget: {
        kind: 'markdown-block',
        path: path.join(homeDir, '.codex', 'AGENTS.md')
      },
      skillPaths: [
        path.join(homeDir, '.codex', 'skills', 'starback', 'SKILL.md'),
        path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')
      ]
    },
    {
      id: 'antigravity',
      label: 'Google Antigravity',
      detect: () => fs.existsSync(path.join(homeDir, '.gemini', 'config')),
      ruleTarget: {
        kind: 'markdown-block',
        path: path.join(homeDir, '.gemini', 'config', 'GEMINI.md')
      },
      skillPaths: [path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')]
    },
    {
      id: 'gemini-cli',
      label: 'Gemini CLI',
      detect: () =>
        fs.existsSync(path.join(homeDir, '.gemini', 'GEMINI.md')) ||
        fs.existsSync(path.join(homeDir, '.gemini', 'settings.json')),
      ruleTarget: {
        kind: 'markdown-block',
        path: path.join(homeDir, '.gemini', 'GEMINI.md')
      },
      skillPaths: [path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')]
    },
    {
      id: 'claude',
      label: 'Claude Code',
      detect: () => fs.existsSync(path.join(homeDir, '.claude')),
      ruleTarget: {
        kind: 'markdown-block',
        path: path.join(homeDir, '.claude', 'CLAUDE.md')
      },
      skillPaths: [path.join(homeDir, '.claude', 'skills', 'starback', 'SKILL.md')]
    },
    {
      id: 'cursor',
      label: 'Cursor',
      detect: () => fs.existsSync(path.join(homeDir, '.cursor')),
      ruleTarget: {
        kind: 'dedicated-mdc',
        path: path.join(homeDir, '.cursor', 'rules', 'starback.mdc')
      },
      skillPaths: [
        path.join(homeDir, '.cursor', 'skills', 'starback', 'SKILL.md'),
        path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')
      ]
    },
    {
      id: 'windsurf',
      label: 'Windsurf',
      detect: () =>
        fs.existsSync(path.join(homeDir, '.codeium', 'windsurf')) ||
        fs.existsSync(path.join(homeDir, '.windsurf')),
      ruleTarget: {
        kind: 'markdown-block',
        path: fs.existsSync(path.join(homeDir, '.windsurf'))
          ? path.join(homeDir, '.windsurf', 'memories', 'global_rules.md')
          : path.join(homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md')
      },
      skillPaths: [path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')]
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      detect: () => fs.existsSync(path.join(homeDir, '.config', 'opencode')),
      ruleTarget: {
        kind: 'markdown-block',
        path: path.join(homeDir, '.config', 'opencode', 'AGENTS.md')
      },
      skillPaths: [path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')]
    },
    {
      id: 'cline',
      label: 'Cline / Roo Code',
      detect: () =>
        fs.existsSync(path.join(homeDir, 'Documents', 'Cline')) ||
        fs.existsSync(path.join(homeDir, '.roo')),
      ruleTarget: {
        kind: 'dedicated-file',
        path: fs.existsSync(path.join(homeDir, '.roo'))
          ? path.join(homeDir, '.roo', 'rules', 'starback.md')
          : path.join(homeDir, 'Documents', 'Cline', 'Rules', 'starback.md')
      },
      skillPaths: [path.join(homeDir, '.agents', 'skills', 'starback', 'SKILL.md')]
    }
  ];
}

export function installLocalRuntime(paths) {
  const { runtimeDir, binDir, homeDir } = paths;
  if (path.resolve(PACKAGE_ROOT) !== path.resolve(runtimeDir)) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'package.json'), path.join(runtimeDir, 'package.json'));
    for (const dirName of ['bin', 'src', 'skills']) {
      fs.cpSync(path.join(PACKAGE_ROOT, dirName), path.join(runtimeDir, dirName), {
        recursive: true
      });
    }
  }

  fs.mkdirSync(binDir, { recursive: true });
  const entryScript = path.join(runtimeDir, 'bin', 'starback.mjs');
  const posixBin = path.join(binDir, 'starback');
  const nodeExec = process.execPath;

  const posixShim = [
    '#!/bin/sh',
    `NODE_BIN=${posixSingleQuote(nodeExec)}`,
    'if [ ! -x "$NODE_BIN" ]; then',
    '  NODE_BIN="$(command -v node 2>/dev/null || echo node)"',
    'fi',
    `exec "$NODE_BIN" ${posixSingleQuote(entryScript)} "$@"`
  ].join('\n') + '\n';

  fs.writeFileSync(posixBin, posixShim, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(posixBin, 0o755);

  const winBin = path.join(binDir, 'starback.cmd');
  const winShim = [
    '@echo off',
    `set "STARBACK_NODE=${nodeExec}"`,
    'if exist "%STARBACK_NODE%" "%STARBACK_NODE%" "%~dp0..\\runtime\\bin\\starback.mjs" %* & exit /b %ERRORLEVEL%',
    'node "%~dp0..\\runtime\\bin\\starback.mjs" %*',
    'exit /b %ERRORLEVEL%'
  ].join('\r\n') + '\r\n';
  fs.writeFileSync(winBin, winShim, 'utf8');

  // Best-effort symlink into ~/.local/bin/starback if ~/.local/bin already exists
  let linkedLocalBin = null;
  if (process.platform !== 'win32') {
    const localBinDir = path.join(homeDir, '.local', 'bin');
    const localBinLink = path.join(localBinDir, 'starback');
    if (fs.existsSync(localBinDir)) {
      try {
        let canLink = false;
        try {
          const lstat = fs.lstatSync(localBinLink);
          if (lstat.isSymbolicLink()) {
            const target = fs.readlinkSync(localBinLink);
            if (target.includes('.starback')) {
              fs.unlinkSync(localBinLink);
              canLink = true;
            }
          }
        } catch {
          // Does not exist yet
          canLink = true;
        }
        if (canLink) {
          fs.symlinkSync(posixBin, localBinLink);
          linkedLocalBin = localBinLink;
        }
      } catch {
        // Non-fatal if ~/.local/bin is read-only
      }
    }
  }

  return { posixBin, winBin, linkedLocalBin };
}

export function installForAgents({ env = process.env, requestedAgents = null, dryRun = false } = {}) {
  const paths = resolvePaths(env);
  const allDefs = getAgentDefinitions(paths.homeDir);

  let selectedDefs;
  if (requestedAgents && requestedAgents.length > 0) {
    if (requestedAgents.includes('all')) {
      selectedDefs = allDefs;
    } else {
      const unknown = requestedAgents.filter((id) => !allDefs.some((d) => d.id === id));
      if (unknown.length > 0) {
        const valid = allDefs.map((d) => d.id).join(', ');
        throw new StarbackInputError(`Unknown agent(s): ${unknown.join(', ')}. Supported: ${valid}, all`);
      }
      selectedDefs = allDefs.filter((d) => requestedAgents.includes(d.id));
    }
  } else {
    selectedDefs = allDefs.filter((d) => d.detect());
  }

  const cliCommand = getCliInvocationPath(paths);
  const ruleBlock = buildRuleBlock(cliCommand);
  const skillContent = buildSkillContent(cliCommand);

  let runtimeInfo = null;
  if (!dryRun) {
    runtimeInfo = installLocalRuntime(paths);
  }

  const writtenSkills = new Set();
  const universalSkillPath = path.join(paths.homeDir, '.agents', 'skills', 'starback', 'SKILL.md');
  if (!dryRun) {
    fs.mkdirSync(path.dirname(universalSkillPath), { recursive: true });
    fs.writeFileSync(universalSkillPath, skillContent, 'utf8');
  }
  writtenSkills.add(universalSkillPath);

  const configuredAgents = [];
  for (const def of selectedDefs) {
    const rulePath = def.ruleTarget.path;
    if (!dryRun) {
      fs.mkdirSync(path.dirname(rulePath), { recursive: true });
      if (def.ruleTarget.kind === 'dedicated-mdc') {
        fs.writeFileSync(rulePath, buildCursorMdcContent(cliCommand), 'utf8');
      } else if (def.ruleTarget.kind === 'dedicated-file') {
        fs.writeFileSync(rulePath, `${ruleBlock}\n`, 'utf8');
      } else {
        const existing = fs.existsSync(rulePath) ? fs.readFileSync(rulePath, 'utf8') : '';
        const updated = upsertMarkedBlock(existing, ruleBlock);
        fs.writeFileSync(rulePath, updated, 'utf8');
      }
    }

    for (const sp of def.skillPaths) {
      if (!writtenSkills.has(sp)) {
        if (!dryRun) {
          fs.mkdirSync(path.dirname(sp), { recursive: true });
          fs.writeFileSync(sp, skillContent, 'utf8');
        }
        writtenSkills.add(sp);
      }
    }

    configuredAgents.push({
      id: def.id,
      label: def.label,
      rulePath,
      skillPaths: def.skillPaths
    });
  }

  return {
    cliCommand,
    runtimeInfo,
    universalSkillPath,
    configuredAgents,
    writtenSkills: Array.from(writtenSkills)
  };
}

export function uninstallFromAgents({ env = process.env, purge = false } = {}) {
  const paths = resolvePaths(env);
  const allDefs = getAgentDefinitions(paths.homeDir);

  const cleanedRules = [];
  const removedSkills = [];

  const candidateRuleTargets = [
    ...allDefs.map((d) => d.ruleTarget),
    // Also cover alternate Windsurf / Cline locations in case directory layout changed
    {
      kind: 'markdown-block',
      path: path.join(paths.homeDir, '.windsurf', 'memories', 'global_rules.md')
    },
    {
      kind: 'markdown-block',
      path: path.join(paths.homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md')
    },
    {
      kind: 'dedicated-file',
      path: path.join(paths.homeDir, '.roo', 'rules', 'starback.md')
    },
    {
      kind: 'dedicated-file',
      path: path.join(paths.homeDir, 'Documents', 'Cline', 'Rules', 'starback.md')
    }
  ];

  const seenRules = new Set();
  for (const target of candidateRuleTargets) {
    if (seenRules.has(target.path) || !fs.existsSync(target.path)) continue;
    seenRules.add(target.path);

    if (target.kind === 'dedicated-mdc' || target.kind === 'dedicated-file') {
      fs.rmSync(target.path, { force: true });
      cleanedRules.push(target.path);
      continue;
    }

    const existing = fs.readFileSync(target.path, 'utf8');
    const { changed, content } = removeMarkedBlock(existing);
    if (changed) {
      if (!content.trim()) {
        fs.rmSync(target.path, { force: true });
      } else {
        fs.writeFileSync(target.path, content, 'utf8');
      }
      cleanedRules.push(target.path);
    }
  }

  const skillDirs = new Set([
    path.join(paths.homeDir, '.agents', 'skills', 'starback'),
    ...allDefs.flatMap((d) => d.skillPaths.map((p) => path.dirname(p)))
  ]);
  for (const dir of skillDirs) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removedSkills.push(dir);
    }
  }

  // Remove ~/.local/bin/starback symlink if ours
  const localBinLink = path.join(paths.homeDir, '.local', 'bin', 'starback');
  try {
    const lstat = fs.lstatSync(localBinLink);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(localBinLink);
      if (linkTarget.includes('.starback') || path.resolve(path.dirname(localBinLink), linkTarget).startsWith(paths.starbackHome)) {
        fs.unlinkSync(localBinLink);
      }
    }
  } catch {
    // Not present
  }

  if (purge) {
    if (fs.existsSync(paths.starbackHome)) {
      fs.rmSync(paths.starbackHome, { recursive: true, force: true });
    }
  } else {
    fs.rmSync(paths.runtimeDir, { recursive: true, force: true });
    fs.rmSync(paths.binDir, { recursive: true, force: true });
  }

  return {
    cleanedRules,
    removedSkills,
    purgedHome: purge ? paths.starbackHome : null
  };
}
