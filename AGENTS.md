# AGENTS.md

## Verification

- Run `npm test` after code changes.
- Run `npm run release:check` before any release. It runs unit tests and the live backend verification; a configured backend is required.
- Run `git diff --check` before committing.

## Operational constraints

- Do not push, publish or create releases without explicit user confirmation.
- Keep package branding neutral. The backend executable may be referenced factually as configuration, but vendor names must not become product branding.
- `BRIDGE_*` environment variables take precedence over legacy compatibility aliases.
