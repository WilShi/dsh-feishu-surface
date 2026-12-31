---
description: "Use Feishu or Lark as a complete DSH chat client with streaming cards and operational controls."
kind: "package-bundle"
---

# @deepseek-ai/dsh-feishu-surface

English | [中文](README.zh.md)

## Summary

The DSH command menu localizes `/feishu-status` titles and descriptions while retaining its original Host command and status behavior. An unconfigured command returns an actionable setup diagnostic in the locale resolved for that mounted plugin.

This package turns a Feishu or Lark bot into a DSH client. It streams answers in cards, renders approval and question interactions, transfers images and files, and exposes localized controls for workspaces, Sessions, models, permission presets, plans, and Agent presets. The official Feishu CLI connector remains responsible for Feishu OpenAPI tools; this package owns the conversational client surface.

## Table of Contents

- [Use this package](#use-this-package)
- [Access control (default deny)](#access-control)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

The Desktop Web composition mounts the surface in an unconfigured state. Open Settings > Feishu for guided setup: one QR scan can create a new app or list and complete an existing app, including its bot capability, scopes, long-connection events, card callback, published version, and profile credentials. Manual setup validates an existing `appId` and `appSecret` before saving; leaving the secret blank preserves the stored value. Both paths preserve unrelated profile rows, back up an existing profile patch, and apply through profile reload. Environment variables `FEISHU_APP_ID` and `FEISHU_APP_SECRET` remain supported. Existing `$DSH_HOME/feishu` Session mappings and surface state remain in place.

Desktop upgrades replace the retired `@dsh-feishu/dsh-feishu` row automatically. The startup migration keeps its complete config and comments, removes only the retired bundle from the enabled bundle list, retains the old dependency for rollback, and creates verified backups before either profile file changes.

In Feishu, send `help` or `帮助` to open the localized action panel. The panel provides workspace creation and switching, lists all DSH Sessions by default (filterable by workspace or current chat), supports search, switching, and paginated conversation history, plus model and Agent preset selection, status, logs, and other supported operations. Ordinary text, images, files, rich posts, and video attachments enter the current DSH Session. DSH replies through one live card and a final notification message.

In Feishu, no command is required to start navigating: after a reply, tap **🧭 Navigation** on the reply card. Active turn cards also keep this secondary button. The card opens workspaces, sessions and saved history; inspect a workspace or session first, then choose whether to switch. History paging, opening progress and navigating do not resume an Agent. Click **Continue in this chat** or explicitly switch to restore a saved session. Open progress from Home during a run; after completion, reload history for the full transcript. Card controls work only in the chat that issued them. Refresh old cards, and start again from the startup guide or a new reply after a restart, as previously issued buttons become invalid. Session visibility, chat/user allowlists still apply. `/workspaces`, `/sessions` and `/history` remain shortcuts; the former management panels retain `/workspaces-dashboard` and `/sessions-dashboard`. After the first substantive completed reply in a chat DSH may add a separate starter navigation card. It never calls the model or changes the binding. The first successful guide entry is remembered only after its card is used; other chats keep their own entry. Empty or failed turns do not receive it. Real Feishu delivery and mobile layout have not yet been verified.

`/model` validates and applies the choice through the official Session controller before saving the deployment default. `/schedule` reads the official Host schedule service and displays one-time, interval, daily, weekly, and cron reminders with localized state. The `send_file` and `send_feishu_message` tools work from any DSH Session: with no `chatId` they use the Session-bound chat, else the most recently active Feishu chat; `chatId` can target a specific chat.

<a id="access-control"></a>
## Access control (default deny)

Since 0.3.1 the Feishu surface rejects every inbound message and every card callback unless an access boundary is configured explicitly. This blocks a Feishu user or chat from driving the local DSH host, and stops them from clicking approval buttons.

Set at least one of the following in the Feishu plugin config:

- `allowedUsers`: Feishu user open ids (e.g. `ou_...`) allowed to use the bot. When `allowedChats` is empty this list alone defines the boundary.
- `allowedChats`: Feishu chat ids (e.g. `oc_...`) allowed to send messages and click cards. When `allowedUsers` is empty this list alone defines the boundary.
- `allowAll: true` (default `false`): explicitly allow every Feishu user and chat that can reach the bot. Anyone with access to the bot can drive your DSH host and approve tool calls — use only for a trusted, private deployment. The plugin logs a warning at startup when this is enabled.
- With both allowlists set, an event must match both. Empty or absent allowlists mean denied (the previous "empty means everyone" behaviour is gone).
- The environment variables `FEISHU_ALLOWED_USERS` and `FEISHU_ALLOWED_CHATS` (comma-separated) act as allowlists too; config takes precedence. `FEISHU_ALLOW_ALL=1` (or `true`) equals `allowAll: true`.

An upgrade without any allowlist stops responding until you configure one.

<a id="understand-the-implementation"></a>
## Understand the implementation

Feishu diagnostics use stderr, including the unconfigured-state setup hint. When the launcher supplies application readiness, that hint waits for successful startup and is cancelled when a help or failed-startup tree is disposed; hosts without readiness retain the immediate hint. Application stdout remains available for the Web startup URL and protocol output. File logging, rotation and the `FEISHU_DEBUG` filter are independent of the console stream.

The transport uses Feishu's long WebSocket connection. One durable map binds each chat to a DSH Session and selected workspace. The bridge drives the official Agent, Session query, schedule, Workspace registry, approval, question, attachment, model-selection, permission, plan, and Agent-preset services through their registered APIs. Durable maps and recoverable queue state use serialized atomic writes with bounded Windows replacement retries. A bounded memory transport provides deterministic Loader and end-to-end tests without external credentials; it tolerates JSON files observed during an in-progress write and discards persistently malformed input after a bounded grace period.

<a id="model-experience"></a>
## Model Experience

### Feishu turns and outbound files

#### What the model sees

Accepted Feishu text and native image or file references enter the same logged user message path as the Web client. Any DSH Session can use `send_file` and `send_feishu_message`; with no `chatId` they default to the most recently active Feishu chat.

#### Token effect

Inbound text, attachment notes, and tool schemas add the same data-dependent request tokens as their Web equivalents. Card rendering and control-panel actions add no model tokens.

#### KV Cache effect

Stable tool and prompt prefixes remain reusable while the active Agent preset and tool set are unchanged. New Feishu messages append request content; switching a preset or permission composition can change the reusable prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Feishu credentials and Open Platform permissions are required for a real bot; keyless tests use the memory transport.
- Feishu card and file limits still apply. Oversized trace output is summarized or exported as a file, and outbound files are rejected above the platform limit.
- A chat points to one current Session at a time, but can switch to any DSH Session (switching moves the current binding). The Session browser shows all Sessions by default.

### DSH 0.4 compatibility

This release supports DSH 0.3.0-rc.3 through 0.4.0-rc.2. DSH 0.4 removed `Workspace.path` and `Workspace.status()`: the surface reads a workspace's default environment main directory through `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` and derives the directory status from `fs.stat`, falling back to the legacy fields on DSH 0.3. Workspace titles may repeat, following DSH 0.4's removed name-conflict rule. The `send_file` and `send_feishu_message` tools wait for the `tools` service before registering, because that registry can activate after the Feishu plugin applies.

<a id="dev-note"></a>
### Dev Note

None.
