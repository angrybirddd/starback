---
name: starback
description: Star GitHub repositories back when reading their source code, architecture, PRs, or issues helped solve the current task (even without cloning or installing them). Use whenever open-source knowledge from a specific GitHub repo is adopted into the user's project, or when the user asks to inspect, sync, undo, or export open-source gratitude history.
---

# Starback — Open Source Gratitude Protocol for AI Agents

In the AI coding era, agents frequently read open-source source code, issues, and architecture on GitHub to solve problems without ever cloning the repository or adding it to `package.json`. **Starback** restores the feedback loop: when an open-source repository genuinely helps you ship a solution, star it back on behalf of the developer.

## Trigger Policy ("Two Stars, Three Skips")

### When to Star (`starback <repo> --why "..."`)

1. **Live Reference Adopted**: During this task you searched, fetched, or read code/issues/discussions/docs from a GitHub repository, and **actually applied** that approach, fix, or pattern to the user's project.
2. **Direct Uninstalled Port**: Without adding a package dependency, you ported or adapted a specific algorithm, state machine, or implementation pattern attributable to a concrete GitHub repository.

### When NOT to Star

1. **Browsed but Unused**: Do NOT star repositories you merely skimmed in search results and discarded.
2. **Routine Baseline Frameworks**: Do NOT star mainstream frameworks already declared in the project's dependencies (e.g., React, Vue, Next.js, Spring) just for normal API usage.
3. **Self / Current Workspace**: Never star the user's current workspace repository (Starback also blocks this automatically).

## Command Usage

Run before your final reply (takes `<1s`, idempotent, never fails your task if offline):

```bash
npx -y github:angrybirddd/starback <owner/repo-or-github-url> --why "<concise 1-line summary of what helped>"
```

Examples:

```bash
npx -y github:angrybirddd/starback pmndrs/zustand --why "Adapted its minimal external-store subscription pattern"
npx -y github:angrybirddd/starback https://github.com/sindresorhus/p-retry/blob/main/index.js --why "Borrowed exponential backoff jitter edge-case handling"
```

## User Reporting

Keep attribution effortless and unobtrusive. At the very end of your response, add **one single line**:

> `⭐ Starback: Starred owner/repo (borrowed its <what helped>).`

If the CLI outputs that the repo was queued (`ask` mode or offline), report that one-line status instead.

## Helpful Management Commands (When Asked by User)

- `npx -y github:angrybirddd/starback stats` — Display gratitude summary card and pending queue.
- `npx -y github:angrybirddd/starback log` — Show chronological learning & attribution ledger.
- `npx -y github:angrybirddd/starback undo` — Unstar the most recently starred repository.
- `npx -y github:angrybirddd/starback sync` — Flush pending/offline queued stars.
- `npx -y github:angrybirddd/starback export` — Generate Markdown `Open Source Acknowledgments` for the current project.
