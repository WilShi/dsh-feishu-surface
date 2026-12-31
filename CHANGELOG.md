# Changelog

## 0.3.1 — 2026-12-31

Security: inbound access is now default-deny (awesome-dsh-plugin PR #27147 review feedback).

### Security

- When neither `allowedUsers` nor `allowedChats` is configured (or both are empty) and `allowAll` is not `true`, every inbound message and card callback is rejected. Previously an empty allowlist meant "allow everybody and any chat".
- Added the explicit `allowAll: true` opt-in (default `false`); `FEISHU_ALLOW_ALL=1|true` is the environment equivalent. Startup logs warn when allowAll is enabled and when the default-deny state is active.
- `allowedUsers` / `allowedChats` remain enforced on their dimension; when both are set both must match. Environment fallbacks `FEISHU_ALLOWED_USERS` / `FEISHU_ALLOWED_CHATS` keep the same semantics.
- The gate is shared by message `shouldRespond`, card `cardActionDeniedBy`, and the mobile-runtime card dispatch gate.
- README / README.zh: new "Access control (default deny)" section with configuration and risk notes.

### Compatibility

- Verified against DSH 0.4.0-rc.2; the only rc.2 upgrade guide item (text files created with mode 0644) does not affect this plugin.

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
