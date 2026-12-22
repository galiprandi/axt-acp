# axt-acp

> [Agent Client Protocol](https://agentclientprotocol.com/) stdio bridge for configurable JSON-RPC backends.

<div align="center">
  <p>
    <a href="https://www.npmjs.com/package/axt-acp">
      <img src="https://img.shields.io/npm/v/axt-acp?style=for-the-badge&logo=npm&color=CB3837" alt="npm version"/>
    </a>
    <a href="https://github.com/galiprandi/axt-acp/actions">
      <img src="https://img.shields.io/github/actions/workflow/status/galiprandi/axt-acp/ci.yml?style=for-the-badge&logo=githubactions&color=2088FF" alt="CI status"/>
    </a>
    <a href="https://github.com/galiprandi/axt-acp/blob/main/LICENSE">
      <img src="https://img.shields.io/npm/l/axt-acp?style=for-the-badge&color=blue" alt="License"/>
    </a>
  </p>
</div>

`axt-acp` lets ACP clients talk to an external backend CLI through JSON-RPC over stdio. It translates sessions, prompts, streamed message snapshots, tool calls, permissions, questions, models, agents, workspaces and session history.

This package does **not** include or install a backend CLI. Compatibility depends on the backend `serve` interface and can vary across backend versions.

## Requirements

- Node.js 20 or later.
- A backend CLI installed separately and signed in. It must provide compatible `codex-token` and `serve` commands. By default, the bridge uses `axet-code` from `PATH`; set `BRIDGE_BACKEND_BIN` to use another executable or path.
- Authorization to use the configured backend. The bridge obtains tokens in memory and does not write them to disk.

### Backend contract

The configured executable must provide two commands:

- `<backend> codex-token`: print the current access token to stdout and exit successfully when signed in.
- `<backend> serve`: start the compatible JSON-RPC service over stdio. The bridge may pass `--cwd` and additional configured arguments.

## Quick start

```bash
# Inspect the CLI
npx -y axt-acp --help

# Use it where an ACP agent command is expected
npx -y axt-acp

# Optional: use a different backend executable or path
BRIDGE_BACKEND_BIN=/path/to/backend-cli npx -y axt-acp
```

For Orca/Goose, configure the agent command as:

```bash
npx -y axt-acp
```

Leave the arguments field empty if the client adds `acp` itself. Restart the client and open a new chat.

The bridge interprets the `acp` argument as Goose-compatible permission mode. In that mode, **Ask** requests tool approval and **Full access** auto-approves tools for the connection. The intermediate `smart_approve` mode is not supported. The bridge starts in auto-approval mode by default; set `BRIDGE_YOLO=0` to ask before running tools.

## Configuration

| Variable | Description |
|---|---|
| `BRIDGE_BACKEND_BIN` | Backend executable name or path. Defaults to `axet-code` on `PATH`. |
| `BRIDGE_CWD` | Initial workspace; defaults to the process working directory. |
| `BRIDGE_PROJECT_ID` | Project identifier; defaults to the first available project. |
| `BRIDGE_MODEL` | Default model as `provider/model`. |
| `BRIDGE_YOLO` | Tool approval mode. Defaults to `1` (automatic approval). Set `0`, `false`, `no` or `off` to ask before running tools. |
| `BRIDGE_GOOSE_COMPAT=1` | Explicitly enable Goose compatibility mode. The `acp` argument enables it automatically. |
| `BRIDGE_SERVE_ARGS` | Extra arguments passed to the backend `serve` command. Shell-like quoting is supported for values containing spaces. |
| `BRIDGE_TOKEN` | Fixed token for tests. Avoid exposing it in logs or shared configuration. |
| `BRIDGE_DEBUG=1` | Write diagnostics, including backend output, to stderr; output may contain sensitive data. |

**Default permission behavior:** tools are auto-approved unless `BRIDGE_YOLO=0` (or another false value) is set. This is convenient for trusted local workspaces, but it is not the safest mode for untrusted repositories or shared machines.

Legacy `AXET_*` environment variables are still accepted for compatibility; `BRIDGE_*` variables take precedence when both forms are set.

`LIVE_CWD` and `LIVE_DECISION` are development-only variables used by `scripts/live.mjs`; they do not affect normal bridge operation.

## Scope and limits

The client communicates with the bridge through JSON-RPC over stdio. The bridge translates ACP operations to the backend; tools execute in the backend, not in the client. MCP servers sent by the client are not propagated. Authentication, models and permission enforcement belong to the backend.

`npm test` runs against a fake backend. `npm run test:live` uses a real configured backend, consumes resources, and creates then deletes a test session; review the script before running it.

## Release process

Releases are manual, following the same model as `acp-connector`:

1. Ensure unit and live verification pass with `npm run release:check`. This requires a configured backend because `test:live` exercises the real service.
2. Bump `package.json` and update `CHANGELOG.md`.
3. Commit and tag the release.
4. Create a GitHub release. The publish workflow uses npm provenance/OIDC trusted publishing.
5. Verify with `npm view axt-acp version`.

npm cannot create a brand-new package through trusted publishing. The first release of a new package must be published manually once; after that, configure the trusted publisher and use GitHub releases normally. The publish workflow skips versions that are already present in the registry, which keeps this bootstrap path compatible with the same release flow.

## License

MIT. The bridge is independent; third-party names, interfaces and trademarks remain the property of their respective owners.
