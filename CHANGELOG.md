# Changelog

## [1.42.1] - 2026-12-19

### Changed

- Tool permissions now auto-approve by default. Set `BRIDGE_YOLO=0` (or `false`, `no`, `off`) to require explicit approval.
- Documented all runtime environment variables, including `BRIDGE_SERVE_ARGS`, legacy `AXET_*` aliases and development-only live-test variables.

## [1.42.0] - 2026-12-19

### Added

- First public npm release as `axt-acp`.
- ACP stdio bridge for `axet-code` with sessions, prompts, streamed updates, tools, permissions, questions, model/agent selection, workspace routing and session history.
- Goose compatibility mode for Orca-style `acp` invocation.
