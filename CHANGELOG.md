# Changelog

## [2.1.0] - 2026-12-22

### Changed

- Restore `axet-code` as the default backend executable. `BRIDGE_BACKEND_BIN` remains available as an override.
- Restore legacy `AXET_*` environment variable aliases for compatibility. `BRIDGE_*` variables take precedence.
- Return an actionable ACP error when the backend executable is not installed or cannot be found.
- Parse boolean environment variables consistently across debug, compatibility and approval settings.
- Detect Goose-compatible `acp` invocations in any argument position.
- Support shell-like quoting in `BRIDGE_SERVE_ARGS`.
- Improve backend executable resolution and invocation on Windows, including command shims.
- Document the backend `codex-token`/`serve` contract and require live verification before releases.

## [2.0.0] - 2026-12-22

### Changed

- `BRIDGE_BACKEND_BIN` is now required; no backend executable is bundled or assumed by default.

### Removed

- Legacy vendor-specific environment variable aliases.
- Generated backend RPC schema documentation.

## [1.42.1] - 2026-12-19

### Changed

- Tool permissions now auto-approve by default. Set `BRIDGE_YOLO=0` (or `false`, `no`, `off`) to require explicit approval.
- Documented all runtime environment variables, including `BRIDGE_SERVE_ARGS` and development-only live-test variables.

## [1.42.0] - 2026-12-19

### Added

- First public npm release as `axt-acp`.
- ACP stdio bridge for a configurable backend CLI with sessions, prompts, streamed updates, tools, permissions, questions, model/agent selection, workspace routing and session history.
- Goose compatibility mode for Orca-style `acp` invocation.
