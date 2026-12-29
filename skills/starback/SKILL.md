---
name: starback
description: Manage Starback open-source gratitude ledger and settings when explicitly requested by the user: view gratitude stats or attribution log, sync or drop queued stars, undo a star, switch auto/ask mode, export Markdown acknowledgments, or uninstall Starback. Do NOT load this skill for routine background repo starring (use the global Starback rule command directly).
---

# Starback — Ledger & Configuration Management Skill

Use this skill **only** when the user explicitly asks to inspect, sync, undo, export, configure, or uninstall **Starback**. Routine background starring during coding tasks is already covered directly by the 3-line global Starback rule without loading this skill.

## Management Commands

- `npx -y github:angrybirddd/starback stats` — Display the gratitude summary card and pending queue count.
- `npx -y github:angrybirddd/starback log [--limit 20] [--project <name>]` — Show chronological learning & attribution events (strictly scoped when `--project` is passed).
- `npx -y github:angrybirddd/starback sync` — Flush pending/offline queued stars to GitHub after verifying public visibility.
- `npx -y github:angrybirddd/starback drop <owner/repo|--all>` — Dismiss queued items without starring (prevents future auto re-queuing unless `--force`).
- `npx -y github:angrybirddd/starback undo [owner/repo]` — Undo the most recent active action (unstar on GitHub or remove from queue; preserves pre-existing manual GitHub stars).
- `npx -y github:angrybirddd/starback export [--project <name>|--all] [--format md|json]` — Export `Open Source Acknowledgments` for the specified or current project.
- `npx -y github:angrybirddd/starback mode [auto|ask]` — Inspect or switch between `auto` starring and `ask` queue mode.
- `npx -y github:angrybirddd/starback init [--mode auto|ask] [--agents <list|all>] [--no-permissions] [--no-star-prompt]` — Re-run or update agent rules, skills, and execution permissions.
- `npx -y github:angrybirddd/starback uninstall [--purge]` — Cleanly remove all Starback rules, skills, and execution permission entries (pass `--purge` to also delete `~/.starback`).
