# Changelog

## 0.3.0 — 2026-12-27

DSH 0.4.0-rc.1 compatibility (workspace storage v3) plus the mobile navigation work that was pending in the working tree.

### Compatibility

- Read a workspace's main directory through `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`; fall back to legacy `Workspace.path` on DSH 0.3.
- Derive the workspace directory status from `fs.stat` now that `Workspace.status()` is removed.
- Allow duplicate workspace titles: DSH 0.4 removed the workspace name-conflict rule.
- Resolve `send_file` and `send_feishu_message` registration through `ctx.inject(['tools'], …)` so the late-activated DSH 0.4 tool registry is not missed.
- Accept DSH 0.4: `engines.dsh` is `>=0.3.0-rc.3 <0.5.0-0`.
- Fix mobile test transports leaving an undestroyed interval, so `node --test tests/*.test.mjs` exits after the suite.

### Added

- Mobile-first Feishu navigation: home/workspace/session/history cards, read-only session detail and history paging, workspace search/favorite/rename/remove, live progress.
- `session-browser`, `mobile-live`, `telemetry`, `workspace-actions` modules plus their regression tests and the 2026-12-20 acceptance record (`docs/mobile-e2e-acceptance-2026-12-20.md`).
