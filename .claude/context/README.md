# COINS Agent — Additional Context

Drop `.md` files in this folder to have Claude automatically include them at the start of every session.

**Examples of useful files to add here:**
- `bugs.md` — known bugs / open issues
- `decisions.md` — architectural decisions and reasons
- `sprint-notes.md` — current sprint goals / in-progress work
- `api-endpoints.md` — COINS API endpoints, authentication notes
- `ticket-schema.md` — COINS ticket field structure / required fields

Each file should be plain Markdown. To activate a file, add `@.claude/context/<filename>.md` to CLAUDE.md.
