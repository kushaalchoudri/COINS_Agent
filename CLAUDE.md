# COINS Agent — Project Context

## What this is
**COINS Agent** is an AI-powered web chat application for creating SAP COINS tickets. It runs as a Node.js server on SAP BTP Cloud Foundry with a static frontend served separately.

**CF Apps:**
- `coins-agent-ui` — static frontend (staticfile buildpack) → `coins-agent-ui.cfapps.eu01-canary.hana.ondemand.com`
- `coins-agent` (or similar) — Node.js backend (`server.js`)

## Architecture

| Layer | Technology |
|---|---|
| Frontend | Static HTML/JS (`index.html`) — SAP Fiori style |
| Backend | Node.js (`server.js`, `coins-agent.js`) |
| Auth | SAP XSUAA (`xs-security.json`) |
| Routing | `@sap/approuter` (`approuter/`) |

## Key files
- `index.html` — chat UI
- `server.js` — Express server, API endpoints
- `coins-agent.js` — AI agent logic (ticket creation)
- `manifest.yml` — CF deployment manifest
- `xs-security.json` — XSUAA OAuth2 config

## Core feature
Chat-based interface where users describe a problem → AI interprets it → creates/drafts a COINS support ticket automatically.

## Deployment
```bash
cf push          # push from project root
```

## Additional context files
Drop `.md` files into `.claude/context/` and add an `@.claude/context/<filename>.md` line below — Claude will read them at the start of every session.

@.claude/context/README.md
