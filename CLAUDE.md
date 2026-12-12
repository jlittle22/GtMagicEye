# CLAUDE.md

@AGENTS.md

## Tool-Specific Pointer (Single Source of Truth in `.agents/`)
- All project instructions live canonically in `AGENTS.md` and `docs/sdlc/WORKFLOW.md`.
- All skills, hooks, and isolated parallel worktrees live under `.agents/` (`.claude/skills` symlinks to `../.agents/skills`; `.claude/settings.json` delegates hooks to `.agents/scripts/`).
- Isolate all parallel builds/edits in `.agents/worktrees/<slug>` (not `.claude/worktrees/`).
