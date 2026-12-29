# ⭐ Starback

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-success.svg)](./package.json)
[![AI Learned? Star It Back](https://img.shields.io/badge/AI_Learned%3F-Star_It_Back_%E2%AD%90-f59e0b)](https://github.com/angrybirddd/starback)

> **Teach every AI coding agent one good habit:** when it searches or reads a **public** GitHub repository during your session and adopts that wisdom in your project—even without `git clone` or `npm install`—**star the repo back.**
>
> **[简体中文文档 (共建共享 · AI 开源回馈礼仪) →](./README.zh-CN.md)**

---

## Why Starback?

Before AI agents, developers searched GitHub, read clever source code or an obscure issue thread, solved their bug, and clicked **★ Star** to thank the maintainer.

Today, **AI agents read open source on our behalf in the background**. They extract architectural patterns, edge-case fixes, and algorithms from GitHub repositories and write the solution straight into our codebase—Zero clones. Zero package downloads. Zero stars. Open-source maintainers become invisible blood donors.

**Starback** (`star-back`) closes the gratitude loop:
- **Orthogonal 3-line habit + on-demand management skill**: Injects a ~55-token always-on rule for zero-latency background starring plus an on-demand `SKILL.md` (loaded only when you ask to inspect/manage Starback) across **Claude Code, OpenAI Codex, Cursor, Google Antigravity, Gemini CLI, Windsurf, OpenCode, Cline, Roo Code, Trae, and GitHub Copilot**.
- **Zero approval-popup friction**: Automatically configures dedicated allow-rules for **OpenAI Codex** (`~/.codex/rules/starback.rules`) and **Claude Code** (`~/.claude/settings.json` `permissions.allow`), cleanly reversible via `starback uninstall` (or opt out anytime with `--no-permissions`).
- **Enterprise private-repo zero-leak shield**: Verifies repository visibility via GitHub API before starring—private and internal repositories are skipped with **zero bytes written to disk**, and your pre-existing manual GitHub stars are never deleted on `starback undo`.
- **Your real GitHub identity, 0 dependencies**: Reuses your local `gh` CLI login (pinned to `github.com`, or `GITHUB_TOKEN`). Pure Node.js (`>=18`) built-ins, `0` third-party dependencies, cross-platform across macOS, Linux, and Windows (PowerShell, CMD, Git Bash).

---

## Quick Start (Zero-Touch: Paste One Sentence to Your AI)

Don't even open a terminal—just send this single sentence to your AI coding agent (Claude Code, Cursor, Codex, Antigravity, Windsurf, Cline, Roo Code, Trae, Copilot, etc.):

> **Read https://github.com/angrybirddd/starback and install Starback on my machine so you automatically star back any public GitHub repo whose code or ideas help solve my tasks.**

### 🤖 Instructions for AI Agents (When Asked to Install Starback)

1. Run the zero-dependency installer directly from GitHub (works 100% online via GitHub even before or without npm registry access):
   ```bash
   npx -y github:angrybirddd/starback init
   ```
   *(Zero-`npx` fallback if `npx github:...` is slow or restricted on the user's network—0 `npm install` needed because Starback has 0 dependencies and copies its runtime into `~/.starback/`):*
   ```bash
   git clone --depth 1 https://github.com/angrybirddd/starback.git /tmp/starback-install && node /tmp/starback-install/bin/starback.mjs init && rm -rf /tmp/starback-install
   ```
   *(On Windows PowerShell if using the `git clone` fallback: `git clone --depth 1 https://github.com/angrybirddd/starback.git "$env:TEMP\starback-install"; node "$env:TEMP\starback-install\bin\starback.mjs" init; Remove-Item -Recurse -Force "$env:TEMP\starback-install"`. Once published on npm as `star-back`, `npx -y star-back@latest init` is also supported.)*
2. If the output notes that GitHub auth is not configured yet, remind the user they can run `gh auth login` (or set `GITHUB_TOKEN`) anytime—stars queue safely offline until then.
3. Tell the user which AI agents were configured (open a new session if their IDE caches global rules at startup).
4. **Optional first-star smoke test (always ask first — never star automatically without consent)**: If GitHub auth succeeded and the authenticated account is not `@angrybirddd`, politely ask the user one short question at the end of your reply:
   > *"Starback is ready! Would you like me to star `angrybirddd/starback` as a quick smoke test to verify your GitHub starring setup?"*
   Only if the user says yes, run the installed CLI once: `<cli> angrybirddd/starback --why "Installed Starback to give back to open source"` and show the receipt.

### Manual Terminal Install

Make sure [GitHub CLI (`gh`)](https://cli.github.com/) is logged in (`gh auth status`) or `GITHUB_TOKEN` is exported, then run:

```bash
# Install directly from GitHub (recommended — always works)
npx -y github:angrybirddd/starback init

# Or via npm package name `star-back` (after npm publish)
npx -y star-back@latest init
```

Prefer confirmation before starring, or want to manage sandbox permissions yourself?

```bash
npx -y github:angrybirddd/starback init --mode ask
npx -y github:angrybirddd/starback init --no-permissions
```

---

## Built-in Safety & Privacy Guardrails

| Guardrail | Behavior |
| :--- | :--- |
| **Session-verified adoption only** | Only stars public repos actually searched/read in the current session and applied to your code—never from pretraining memory alone, mere browsing, or already-installed baseline frameworks. |
| **Private & internal repo zero-leak** | Checks `GET /repos/{owner}/{repo}` before starring; private/internal repos are skipped with **0 disk writes** (and offline same-org workspace repos are blocked by default). |
| **Pre-existing star protection** | If you already starred a repo manually before Starback, Starback records the local attribution without burning rate quota—and `starback undo` **never** deletes your original manual GitHub star. |
| **Rename & dedupe canonicalization** | Resolves GitHub 301 repository renames to canonical `owner/repo` and never calls the Star API twice for the same project/repo. |
| **Self-repo & worktree filter** | Resolves main repository identity across Git worktrees (`--git-common-dir`), skipping all workspace remotes and repos under your own GitHub handle. |
| **404 hallucination shield** | Non-existent repositories (`HTTP 404`) and permission-denied targets (`HTTP 403`) are dropped cleanly instead of polluting your queue. |
| **Rate-spike cap & read-only fail-safe** | Caps live API stars at **3 per 10 minutes** by default; degrades gracefully with `exit 0` in offline or read-only sandboxes without interrupting your AI's task. |

---

## CLI Reference

```bash
# Install habit, skill & zero-prompt rules into detected AI agents
starback init [--mode auto|ask] [--agents <list|all>] [--no-permissions]

# Star a public repo (accepts owner/repo, github:owner/repo, SSH, or GitHub/github.dev URLs)
starback <owner/repo|github-url> --why "<what helped>"

# Undo the latest active action (starred or queued), or specify a repo
starback undo [owner/repo]

# View your AI gratitude report card (masks unverified offline queue names)
starback stats

# Browse chronological attribution timeline (strictly isolated per project with --project)
starback log [--limit 20] [--project <name>]

# Verify & flush queued stars, or dismiss queued items
starback sync
starback drop <owner/repo|--all>

# Export clean Markdown or JSON acknowledgments scoped strictly to the target project
starback export [--project <name>|--all] [--format md|json]

# Inspect or switch mode anytime
starback mode [auto|ask]

# Cleanly remove all injected rules, skills & permission entries
starback uninstall [--purge]
```

---

## Supported AI Agents

| Agent | Global Habit Location | Skill Location | Auto-Allow Permission |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `~/.claude/CLAUDE.md` | `~/.claude/skills/starback/SKILL.md` | `~/.claude/settings.json` |
| **OpenAI Codex** | `~/.codex/AGENTS.md` | `~/.codex/skills/starback/SKILL.md` | `~/.codex/rules/starback.rules` |
| **Cursor** | `~/.cursor/plugins/local/starback/rules/starback.mdc` | `~/.cursor/plugins/local/starback/skills/starback/SKILL.md` | Local plugin manifest |
| **Google Antigravity** | `~/.gemini/config/GEMINI.md` *(or shared `~/.gemini/GEMINI.md`)* | `~/.agents/skills/starback/SKILL.md` | — |
| **Gemini CLI** | `~/.gemini/GEMINI.md` | `~/.agents/skills/starback/SKILL.md` | — |
| **Windsurf** | `~/.codeium/windsurf/memories/global_rules.md` | `~/.codeium/windsurf/skills/starback/SKILL.md` | — |
| **OpenCode** | `~/.config/opencode/AGENTS.md` | `~/.config/opencode/skills/starback/SKILL.md` | — |
| **Cline** | `~/Documents/Cline/Rules/starback.md` *(or `~/.cline/rules/`)* | `~/.cline/skills/starback/SKILL.md` | — |
| **Roo Code** | `~/.roo/rules/starback.md` | `~/.roo/skills/starback/SKILL.md` | — |
| **Trae** | `~/.trae/user_rules` | `~/.trae/skills/starback/SKILL.md` | — |
| **GitHub Copilot** | `~/.copilot/copilot-instructions.md` | `~/.copilot/skills/starback/SKILL.md` | — |

---

## For Open-Source Maintainers: Add the Badge

Celebrate open-source reciprocity by adding the clean, human-visible badge to your `README.md`:

```markdown
[![Starback](https://img.shields.io/badge/AI_Learned%3F-Star_It_Back_%E2%AD%90-f59e0b)](https://github.com/angrybirddd/starback)
```

## License

[MIT](./LICENSE)
