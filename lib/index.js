// src/plugin.js
import { createReadStream as createReadStream2, createWriteStream, existsSync as existsSync5, mkdirSync as mkdirSync3, readdirSync as readdirSync2, readFileSync as readFileSync5, rmSync as rmSync3 } from "node:fs";
import { homedir } from "node:os";
import { basename as basename5, join as join5 } from "node:path";
import { pipeline } from "node:stream/promises";
import z from "@deepseek-ai/schemastery";

// src/attachment-naming.js
import { closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
var UNSAFE_CHARS = /[/\\<>:"|?*]/g;
var CONTROL_CHARS = /[\p{Cc}]/gu;
var DANGEROUS_SEGMENTS = /^(\.|\.\.)$/;
var MAX_NAME_BYTES = 200;
function sanitizeFileName(name3) {
  const cleaned = name3.replace(UNSAFE_CHARS, "_").replace(CONTROL_CHARS, "_").replace(/_+/g, "_").trim();
  if (cleaned === "" || DANGEROUS_SEGMENTS.test(cleaned))
    return void 0;
  let result = cleaned;
  while (Buffer.byteLength(result, "utf8") > MAX_NAME_BYTES && result.length > 0) {
    result = result.slice(0, -1);
  }
  return result === "" ? void 0 : result;
}
function pickAttachmentFileName(dir, name3, key, ext, exists) {
  const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "_");
  const raw = sanitizeFileName(name3 ?? "");
  let stem;
  let useExt;
  const dot = raw === void 0 ? -1 : raw.lastIndexOf(".");
  if (raw !== void 0 && dot > 0 && dot < raw.length - 1) {
    stem = raw.slice(0, dot);
    useExt = raw.slice(dot + 1);
  } else {
    stem = raw ?? safeKey;
    useExt = ext;
  }
  const base = `${stem}.${useExt}`;
  if (!exists(join(dir, base)))
    return base;
  for (let n = 1; ; n++) {
    const candidate = `${stem}(${n}).${useExt}`;
    if (!exists(join(dir, candidate)))
      return candidate;
  }
}
function reserveAttachmentFile(dir, name3, key, ext) {
  for (; ; ) {
    const fileName = pickAttachmentFileName(dir, name3, key, ext, existsSync);
    const path = join(dir, fileName);
    try {
      const descriptor = openSync(path, "wx");
      closeSync(descriptor);
      return { fileName, path };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        continue;
      throw error;
    }
  }
}

// src/agent-preset.js
async function resolveAgentComposition(ctx, requestedPreset) {
  const presets = ctx.get("agentPresets");
  if (presets === void 0) return {};
  const resolved = await presets.resolve(requestedPreset);
  return {
    agentPreset: resolved.id,
    setup: async (agentCtx) => {
      await presets.mount(agentCtx, resolved.id);
    }
  };
}
async function storedAgentPreset(ctx, sessionId, logger) {
  const sessionQuery = ctx.get("sessionQuery");
  if (sessionQuery?.observeSession === void 0) return void 0;
  let observation;
  try {
    observation = await sessionQuery.observeSession(sessionId);
    const value = observation.projections?.values?.agentPreset;
    return typeof value === "string" && value.length > 0 ? value : void 0;
  } catch (error) {
    logger?.debug(`[feishu] could not inspect preset for session ${String(sessionId)}: ${String(error)}`);
    return void 0;
  } finally {
    try {
      observation?.[Symbol.dispose]?.();
    } catch (error) {
      logger?.debug(`[feishu] could not release preset observation for session ${String(sessionId)}: ${String(error)}`);
    }
  }
}

// src/bridge.js
import { Readable } from "node:stream";

// src/user-message.js
import { randomUUID } from "node:crypto";
function deepFreeze(value) {
  const pending = [value];
  const seen = /* @__PURE__ */ new WeakSet();
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== "object" || seen.has(node))
      continue;
    seen.add(node);
    Object.freeze(node);
    pending.push(...Object.values(node));
  }
  return value;
}
function createSurfaceUserMessage(input) {
  return deepFreeze(structuredClone({
    ...input,
    id: randomUUID(),
    role: "user"
  }));
}

// src/cards/interactions.js
var INTERACTION_TIMEOUT_MS = 5 * 6e4;
var InteractionRegistry = class {
  pending = /* @__PURE__ */ new Map();
  /**
   * Register a pending interaction.
   * @param id - the request id (approval request id / question id).
   * @param chatId - the chat the card was posted to.
   * @param messageId - the posted card's message id.
   * @param onSettle - called exactly once with the outcome on resolve/timeout.
   * @param timeoutMs - how long to wait before settling `cancelled`.
   */
  register(id, chatId, messageId, ownerOpenId, onSettle, timeoutMs = INTERACTION_TIMEOUT_MS) {
    const previous = this.pending.get(id);
    if (previous !== void 0)
      clearTimeout(previous.timer);
    let settled = false;
    const settle = (outcome) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      this.pending.delete(id);
      onSettle(outcome);
    };
    const timer = setTimeout(() => settle("cancelled"), timeoutMs);
    this.pending.set(id, { chatId, messageId, ownerOpenId, resolve: settle, timer });
  }
  /**
   * Settle a pending interaction from a card callback. A callback from the
   * wrong chat/card or for an unknown/already-settled id is ignored.
   * @param id - the request id.
   * @param chatId - the chat the callback came from.
   * @param messageId - the card the callback came from.
   * @param outcome - the outcome to settle with.
   * @returns whether the interaction was settled (false = stale/unknown).
   */
  resolveOnce(id, chatId, messageId, operatorOpenId, outcome) {
    const entry = this.pending.get(id);
    if (entry === void 0)
      return false;
    if (entry.chatId !== chatId || entry.messageId !== messageId || entry.ownerOpenId !== void 0 && entry.ownerOpenId !== operatorOpenId)
      return false;
    entry.resolve(outcome);
    return true;
  }
  /** Abort a pending interaction (e.g. the agent's request was cancelled). */
  abort(id, outcome = "cancelled") {
    const entry = this.pending.get(id);
    if (entry === void 0)
      return false;
    entry.resolve(outcome);
    return true;
  }
  /**
   * Settle a pending interaction from a NON-card source (e.g. a free-text
   * question answered by the next chat message) — the message-id match is
   * skipped, but the chat scope is still enforced.
   * @param id - the request id.
   * @param chatId - the chat the answer came from.
   * @param outcome - the settlement value.
   * @returns whether the interaction was settled.
   */
  resolveDirect(id, chatId, operatorOpenId, outcome) {
    const entry = this.pending.get(id);
    if (entry === void 0)
      return false;
    if (entry.chatId !== chatId || entry.ownerOpenId !== void 0 && entry.ownerOpenId !== operatorOpenId)
      return false;
    entry.resolve(outcome);
    return true;
  }
  /**
   * Re-target a pending interaction to a freshly re-posted card (e.g. a
   * multi-select question card re-posted with checkmarks) — the callback
   * must come from the newest card.
   */
  retarget(id, newMessageId) {
    const entry = this.pending.get(id);
    if (entry === void 0)
      return false;
    this.pending.set(id, { ...entry, messageId: newMessageId });
    return true;
  }
  /** Whether a callback belongs to the pending card and its initiating user. */
  accepts(id, chatId, messageId, operatorOpenId) {
    const entry = this.pending.get(id);
    return entry !== void 0 && entry.chatId === chatId && entry.messageId === messageId && (entry.ownerOpenId === void 0 || entry.ownerOpenId === operatorOpenId);
  }
  /** Whether an interaction is still pending. */
  has(id) {
    return this.pending.has(id);
  }
  /** Clear every pending interaction (bridge disposal). */
  dispose() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve("cancelled");
    }
    this.pending.clear();
  }
};

// src/cards/render.js
import { basename } from "node:path";

// src/i18n/en-US.js
var enMessages = {
  // Shared fragments.
  "common.untitled": "(untitled)",
  // ── Streaming card buttons + pagination chrome ──────────────────────────
  "card.button.stopTurn": "\u23F9 Stop turn",
  "card.button.copy": "\u{1F4CB} Copy",
  "card.button.retry": "\u{1F501} Retry",
  "card.button.panel": "\u2699\uFE0F Panel",
  "card.button.expand": "\u25B8 Expand",
  "card.button.collapse": "\u25BE Collapse",
  "card.button.exportLog": "\u{1F4C4} Export log",
  "card.page.prev": "\u2039 Prev",
  "card.page.next": "Next \u203A",
  "card.page.prevFull": "\u25C0\uFE0F Prev",
  "card.page.nextFull": "Next \u25B6\uFE0F",
  // ── Card rows + stats line ──────────────────────────────────────────────
  "card.row.thinking": "\u2601\uFE0F Think \xB7 Thinking",
  "card.row.steerLine": "\u{1F4AC} Steer \xB7 {preview}",
  "card.sequence.think": "think",
  "card.sequence.steer": "steer",
  "card.stats.turns": "{count} turns",
  "card.stats.steps": "{count} steps",
  "card.stats.tools": "{count} tools",
  "card.stats.tokens": "input {input} \xB7 output {output}",
  "card.stats.cache": "cache {percent}% \xB7 {tokens}",
  "card.stats.context": "context {percent}%",
  // ── Repo picker ─────────────────────────────────────────────────────────
  "card.repo.title": "\u{1F4DA} Pick a project",
  "card.repo.pickedTitle": "\u{1F4DA} Project picked",
  "card.repo.note": "Run /repo again to change it.",
  "card.repo.placeholder": "Choose a project\u2026",
  "card.repo.pickerIntro": "**Pick a project directory** \u2014 choose one from the dropdown, or use `/cd <path>` for a custom directory.",
  "card.repo.pickedBody": "\u2705 Working directory set to\n\n`{path}`",
  // ── Workspace picker (ordinary directories; non-Git folders included) ────
  "card.workspace.title": "\u{1F5C2}\uFE0F Workspaces",
  "card.workspace.registryIntro": "**Choose a DSH workspace** \u2014 names and order match the desktop client.",
  "card.workspace.pickerIntro": "**Pick a workspace directory** \u2014 the workspace registry is unavailable, so this view has fallen back to directory discovery.",
  "card.workspace.placeholder": "Choose a workspace\u2026",
  "card.workspace.none": "DSH has no workspaces yet. Add one to continue.",
  "card.workspace.current": "Current workspace: {path}",
  "card.workspace.favorites": "**Favorites**",
  "card.workspace.recent": "**Recently used**",
  "card.workspace.find": "\u{1F50E} Find workspace",
  "card.workspace.add": "\u2795 Add workspace",
  "card.workspace.managePlaceholder": "Choose a workspace to manage\u2026",
  "card.workspace.otherPath": "\u{1F4C1} Enter another path",
  "card.workspace.favoriteCurrent": "\u2606 Favorite current",
  "card.workspace.unfavoriteCurrent": "\u2605 Unfavorite current",
  "card.workspace.noMatch": "No workspace matches `{query}` \u2014 try part of its name or path.",
  "card.workspace.detailTitle": "\u{1F5C2}\uFE0F Workspace details",
  "card.workspace.unknown": "This workspace no longer exists. Return to the list and refresh it.",
  "card.workspace.statusOk": "status: \u2705 directory available",
  "card.workspace.statusMissing": "status: \u26A0\uFE0F directory missing or temporarily unavailable",
  "card.workspace.switch": "\u25B6\uFE0F Switch here",
  "card.workspace.rename": "\u270F\uFE0F Rename",
  "card.workspace.remove": "\u{1F5D1}\uFE0F Remove workspace",
  "card.workspace.currentMark": "current",
  "card.workspace.sessionCount": "sessions: {count}",
  // ── Status markers on the streaming card + panel core buttons ───────────
  "card.status.line.working": "**\u2026 working**",
  "card.status.line.stopping": "**\u23F9 Stopping\u2026**",
  "card.status.note.done": "\u2705 Done",
  "card.status.note.error": "\u26A0\uFE0F Turn failed",
  "card.status.note.stopped": "\u23F9 Stopped",
  "card.panel.stopTurn": "\u23F9 Stop current turn",
  "card.panel.retryLast": "\u{1F501} Retry last",
  "card.panel.copyLast": "\u{1F4CB} Copy last",
  "card.panel.refresh": "\u{1F504} Refresh",
  // ── Row-details card ────────────────────────────────────────────────────
  "card.details.produced": "**\u{1F4CE} Produced**",
  "card.details.empty": "_(no recorded args or result)_",
  "card.details.title.steer": "\u{1F4AC} Steer",
  "card.details.title.think": "\u2601\uFE0F Think",
  "card.details.title.tool": "\u{1F527} {name}",
  "card.details.emptySteered": "_(empty steered message)_",
  "card.details.noReasoning": "_(no reasoning text)_",
  "card.details.input": "IN",
  "card.details.output": "OUT",
  // ── Shared "currently selected" note + multi-select mark ────────────────
  "card.currentNote": "\u2605 current: {label}",
  "card.question.selectedOption": "\u2705 {label}",
  "card.question.answeredNote": "Answer: {answer}",
  // ── Inbound file receipt card ───────────────────────────────────────────
  "card.file.receivedTitle": "\u{1F4CE} File received",
  "card.file.tellUnsaved": "**{name}**\n\nTell me what to do with it.",
  "card.file.tellSaved": "**{name}**\n\nSaved to `{path}` \u2014 tell me what to do with it.",
  "card.file.pending": "**{count} files awaiting your instruction.**",
  // ── Status card (/status) ───────────────────────────────────────────────
  "card.status.title": "\u{1F4CA} dsh-feishu status",
  "card.status.app": "**app:** `{appId}`",
  "card.status.connection": "**connection:** {state}",
  "card.status.sessions": "**sessions:** {count}",
  "card.status.lastInbound": "**last inbound:** {time}",
  "card.status.never": "never",
  "card.status.conn.ready": "\u2705 ready",
  "card.status.conn.reconnecting": "\u26A0\uFE0F reconnecting",
  "card.status.conn.error": "\u274C error",
  "card.status.conn.memory": "\u{1F9EA} memory (test transport)",
  "card.status.conn.unknown": "\u2753 unknown",
  // ── Approval / question interaction cards ───────────────────────────────
  "card.approval.neededTitle": "\u{1F510} Approval needed",
  "card.approval.allowOnce": "\u2705 Allow once",
  "card.approval.reject": "\u274C Reject",
  "card.approval.doneTitle": "\u{1F510} Approval",
  "card.approval.wantRunPlain": "**{tool}** wants to run.",
  "card.approval.wantRunReason": "**{tool}** wants to run:\n\n{reason}",
  "card.approval.outcome.allowedOnce": "\u2705 Allowed once",
  "card.approval.outcome.rejected": "\u274C Rejected",
  "card.approval.outcome.unavailable": "\u26A0\uFE0F Unavailable",
  "card.approval.outcome.cancelled": "\u23F9 Cancelled",
  "card.question.title": "\u2753 Question",
  "card.question.planReviewTitle": "\u{1F4CB} Plan review",
  "card.question.freeTextHint": "Reply with your answer as a message \u2014 no options to pick from.",
  "card.question.cancel": "\u2716 Cancel",
  "card.question.submit": "\u2705 Submit",
  // ── Message-queue card ──────────────────────────────────────────────────
  "card.queue.remove": "\u{1F5D1}\uFE0F Remove",
  "card.queue.edit": "\u270F\uFE0F Edit",
  "card.queue.editPlaceholder": "Edit queued text",
  "card.queue.submit": "\u270F\uFE0F Submit",
  "card.queue.cancel": "\u21A9\uFE0F Cancel",
  "card.queue.steerButton": "\u27A1\uFE0F Steer",
  "card.queue.steerUnavailable": "\u27A1\uFE0F Steer unavailable \u2014 no turn is running.",
  "card.queue.title.editing": "Editing",
  "card.queue.title.steering": "Steering\u2026",
  "card.queue.title.steered": "Steered",
  "card.queue.title.sent": "Sent",
  "card.queue.title.removed": "Removed",
  "card.queue.marker.steering": "\u{1F4AC} Steering\u2026",
  "card.queue.marker.steered": "\u2705 Steered",
  "card.queue.marker.sent": "\u{1F4E4} Sent",
  "card.queue.marker.removed": "\u{1F5D1}\uFE0F Removed",
  // ── Sessions (list, detail, ages, badges) ───────────────────────────────
  "sessions.list.intro": "**Saved sessions** \u2014 pick one to view details and act on it.",
  "sessions.list.archivedIntro": "**Archived sessions** \u2014 RC2 preserves their history, but does not currently support unarchiving.",
  "sessions.list.toggleArchived": "\u{1F5C4}\uFE0F Archived",
  "sessions.list.toggleActive": "\u25C0\uFE0F Active sessions",
  "sessions.list.find": "\u{1F50E} Find session",
  "sessions.list.title": "\u{1F5C2}\uFE0F Sessions",
  "sessions.list.placeholder": "Choose a session\u2026",
  "sessions.list.switchPlaceholder": "\u26A1 Switch session directly",
  "sessions.list.page": "page {current}/{total} \xB7 {count} sessions",
  "sessions.list.empty": "No sessions yet \u2014 send a message to start the first one.",
  "sessions.list.emptyArchived": "No archived sessions.",
  "sessions.list.moreFiltered": "{count} more \u2014 use \u{1F50E} Find session to reach any of them.",
  "sessions.list.noMatch": "No session matches `{query}` \u2014 try the id or part of the title.",
  "sessions.scope.title": "**Visible range**",
  "sessions.scope.all": "All sessions",
  "sessions.scope.workspace": "Current workspace",
  "sessions.scope.chat": "This Feishu chat",
  "sessions.scope.activeAll": "Showing every session available in DSH.",
  "sessions.scope.activeWorkspace": "Showing sessions from `{path}`.",
  "sessions.scope.workspaceFallback": "No workspace is selected, so sessions from this Feishu chat are shown.",
  "sessions.scope.activeChat": "Showing sessions previously used in this Feishu chat.",
  "sessions.degraded.thisChat": "This chat",
  "sessions.degraded.chat": "Chat {chat}",
  "sessions.age.justNow": "just now",
  "sessions.age.minutes": "{count}m ago",
  "sessions.age.hours": "{count}h ago",
  "sessions.age.days": "{count}d ago",
  "sessions.badge.current": "\u2605 current",
  "sessions.badge.currentMark": "\u2605",
  "sessions.badge.liveMark": "\u25CF",
  "sessions.badge.live": "\u25CF live",
  "sessions.badge.saved": "\u{1F4BE} saved",
  "sessions.detail.title": "\u{1F5C2}\uFE0F Session",
  "sessions.detail.cwd": "cwd: `{cwd}`",
  "sessions.detail.cwdNone": "cwd: \u2014",
  "sessions.detail.created": "created: {age}",
  "sessions.detail.createdNone": "created: \u2014",
  "sessions.detail.lastActivity": "last activity: {age}",
  "sessions.detail.lastActivityNone": "last activity: \u2014",
  "sessions.detail.messages": "messages: {count}",
  "sessions.detail.lastAnswer": "**Last answer**",
  "sessions.action.resume": "\u25B6\uFE0F Resume",
  "sessions.action.rename": "\u270F\uFE0F Rename",
  "sessions.action.archive": "\u{1F5C4}\uFE0F Archive",
  "sessions.action.fork": "\u2442 Fork",
  "sessions.action.export": "\u{1F4E4} Export",
  "sessions.action.history": "\u{1F4DC} View history",
  "sessions.history.title": "\u{1F4DC} Session history",
  "sessions.history.page": "Page {current}/{total} \xB7 {count} messages",
  "sessions.history.empty": "This session has no messages to show yet.",
  "sessions.history.user": "\u{1F9D1} You",
  "sessions.history.assistant": "\u{1F916} Assistant",
  "sessions.history.truncated": "\n\n\u2026 message truncated.",
  "sessions.history.newer": "\u2B05\uFE0F Newer",
  "sessions.history.older": "Older \u27A1\uFE0F",
  "sessions.detail.archived": "This session is archived. Its history is preserved, but RC2 cannot unarchive it yet.",
  // ── Panel chrome + views ────────────────────────────────────────────────
  "panel.title": "\u2699\uFE0F dsh-feishu panel",
  "panel.back": "\u2B05 Back",
  "panel.loading": "\u23F3 Loading\u2026",
  "panel.operating": "\u23F3 Operating\u2026",
  "panel.cardMenu.idle": "**Idle** \u2014 send a message to start a turn.",
  "panel.cardMenu.ready": "**Ready** \u2014 the last answer is in the card above; copy or retry it.",
  "panel.cardMenu.running": "**Running** \u2014 a turn is in progress.",
  "panel.cardMenu.stopped": "**Stopped** \u2014 the last turn was interrupted.",
  "panel.dashboard.current": "Current session",
  "panel.dashboard.recent": "Recent sessions",
  "panel.context.noCwd": "No working directory \u2014 pick one with /repo or /cd first",
  "panel.context.noSession": "No session yet \xB7 `{cwd}`",
  "panel.context.session": "session `{session}` \xB7 `{cwd}`",
  "panel.context.model": "model `{model}`",
  "panel.context.permission": "permission `{permission}`",
  "panel.context.agentPreset": "mode `{preset}`",
  "panel.context.planOn": "plan mode on",
  "panel.context.contextUsage": "context {percent}%",
  "panel.context.queue": "queued {count}",
  "panel.context.pendingAttachments": "pending attachments {count}",
  "panel.planMode.plan": "\u{1F5FA}\uFE0F Plan mode",
  "panel.planMode.leave": "\u{1F5FA}\uFE0F Leave plan mode",
  "panel.renderFailedView": "\u26A0\uFE0F The panel view could not be rendered \u2014 see the bot log.",
  "panel.renderFailedCard": "\u26A0\uFE0F The panel card could not be displayed \u2014 see the bot log.",
  "panel.permission.title": "\u{1F510} Permission presets",
  "panel.permission.placeholder": "Choose a preset\u2026",
  "panel.permission.noneConfigured": "No presets configured on this deployment.",
  "panel.permission.noneSelected": "No preset selected yet.",
  "panel.permission.serviceUnavailable": "Permission presets are unavailable on this deployment.",
  "panel.permission.intro": "**Choose a permission preset** \u2014 sandbox mode + approval policy for this chat\u2019s session.",
  "panel.model.title": "\u{1F916} Model",
  "panel.model.placeholder": "Choose a model\u2026",
  "panel.model.noneConfigured": "No models available on this deployment \u2014 use /model <provider>/<model> to set one.",
  "panel.model.noneSelected": "No model selected yet.",
  "panel.model.intro": "**Choose a model** \u2014 the pick switches THIS session\u2019s model immediately and saves the default for new sessions.",
  "panel.agentPreset.title": "\u{1F9E0} Agent mode",
  "panel.agentPreset.intro": "**Choose an Agent mode** \u2014 standard, Codex, Claude Code, and custom presets appear here. Switching starts a new conversation and keeps the current one.",
  "panel.agentPreset.noneConfigured": "No Agent modes are available on this deployment. Check the Agent preset configuration.",
  "panel.agentPreset.current": "Current mode",
  "panel.agentPreset.broken": "Unavailable",
  "panel.agentPreset.noDescription": "No description is available for this mode.",
  "panel.agentPreset.select": "Switch to this mode",
  "panel.category.session": "\u{1F9E9} Session",
  "panel.category.chat": "\u{1F4AC} Chat",
  "panel.category.config": "\u{1F39B}\uFE0F Config",
  "panel.category.diagnostics": "\u{1FA7A} Diagnostics",
  "panel.category.system": "\u2699\uFE0F System",
  "panel.menu.page": "Commands \xB7 page {current}/{total}",
  "panel.view.unknownSession": "(unknown)",
  "panel.input.fallback.title": "\u270F\uFE0F Input",
  "panel.input.fallback.hint": "Enter a value.",
  "panel.input.fallback.placeholder": "Value",
  "panel.input.fallback.submit": "Submit",
  "panel.confirm.fallback.title": "\u26A0\uFE0F Confirm",
  "panel.confirm.fallback.message": "Continue?",
  "panel.confirm.fallback.submit": "Confirm",
  // ── Panel input sub-view copy (per command) ─────────────────────────────
  "command.input.cd.title": "\u{1F4C1} Change working directory",
  "command.input.cd.hint": "Send the absolute (or `~`) path to the project directory.",
  "command.input.cd.placeholder": "e.g. /home/user/projects/demo",
  "command.input.cd.submit": "Set directory",
  "command.input.group.title": "\u{1F465} New group",
  "command.input.group.hint": "Send the group name to create and join.",
  "command.input.group.placeholder": "e.g. my team",
  "command.input.group.submit": "Create group",
  "command.input.goal.title": "\u{1F3AF} Goal",
  "command.input.goal.hint": "Send the goal text for the ongoing task.",
  "command.input.goal.placeholder": "e.g. fix the build",
  "command.input.goal.submit": "Set goal",
  "command.input.feedback.title": "\u{1F4AC} Feedback",
  "command.input.feedback.hint": "Send your feedback text.",
  "command.input.feedback.placeholder": "Type feedback\u2026",
  "command.input.feedback.submit": "Send feedback",
  "command.input.rename-session.title": "\u270F\uFE0F Rename session",
  "command.input.rename-session.hint": "Send the new title for this session.",
  "command.input.rename-session.placeholder": "New title",
  "command.input.rename-session.submit": "Rename",
  "command.input.add-workspace.title": "\u2795 Add workspace",
  "command.input.add-workspace.hint": "Enter an existing absolute directory path on the computer running DSH. The chat switches to it after registration.",
  "command.input.add-workspace.placeholder": "For example D:\\Projects\\my-app",
  "command.input.add-workspace.submit": "Add and switch",
  "command.input.rename-workspace.title": "\u270F\uFE0F Rename workspace",
  "command.input.rename-workspace.hint": "Enter a new display name. The directory path will not change.",
  "command.input.rename-workspace.placeholder": "New workspace name",
  "command.input.rename-workspace.submit": "Save name",
  "command.input.find-session.title": "\u{1F50E} Find session",
  "command.input.find-session.hint": "Send a session id or part of its title to filter the list.",
  "command.input.find-session.placeholder": 'e.g. feishu-session-1 or "old project"',
  "command.input.find-session.submit": "Find",
  "command.input.find-workspace.title": "\u{1F50E} Find workspace",
  "command.input.find-workspace.hint": "Enter part of a workspace name or path to filter the list.",
  "command.input.find-workspace.placeholder": "e.g. project name or D:\\workspace",
  "command.input.find-workspace.submit": "Find",
  // ── Panel confirm sub-view copy (per command) ───────────────────────────
  "command.confirm.clear.title": "\u2728 New chat",
  "command.confirm.clear.message": "Start a NEW conversation? The previous session stays saved (resumable via /sessions).",
  "command.confirm.clear.submit": "Start new chat",
  "command.confirm.compact.title": "\u{1F9F9} Compact",
  "command.confirm.compact.message": "Compact older conversation history into a summary? The chat is unavailable while it runs.",
  "command.confirm.compact.submit": "Compact now",
  "command.confirm.remove-workspace.title": "\u{1F5D1}\uFE0F Remove workspace",
  "command.confirm.remove-workspace.message": "Remove workspace \u201C{name}\u201D from DSH?\n\n`{path}`\n\nIts directory and session history will not be deleted.",
  "command.confirm.remove-workspace.submit": "Remove workspace",
  // ── Surface command button labels (registry-facing descriptions stay EN) ─
  "command.cmd.panel.label": "\u2699\uFE0F Panel",
  "command.cmd.help.label": "\u2753 Help",
  "command.cmd.log.label": "\u{1F4C4} Export log",
  "command.cmd.group.label": "\u{1F465} New group",
  "command.cmd.cancel.label": "\u23F9 Stop turn",
  "command.cmd.cd.label": "\u{1F4C1} Change dir",
  "command.cmd.repo.label": "\u{1F4DA} Pick project",
  "command.cmd.workspaces.label": "\u{1F5C2}\uFE0F Workspaces",
  "command.cmd.status.label": "\u{1F4CA} Status",
  "command.cmd.feishuStatus.label": "\u{1F4E1} Surface status",
  "command.cmd.schedule.label": "\u23F0 Reminders",
  "command.cmd.model.label": "\u{1F916} Model",
  "command.cmd.mode.label": "\u{1F9E0} Agent mode",
  "command.cmd.export.label": "\u{1F4E4} Export",
  "command.cmd.sessions.label": "\u{1F5C2}\uFE0F Sessions",
  "command.cmd.resume.label": "\u21A9\uFE0F Resume session",
  "command.cmd.clear.label": "\u2728 Fresh start",
  "command.cmd.new.label": "\u2795 New chat",
  "command.cmd.permission.label": "\u{1F510} Permission",
  "command.cmd.compact.label": "\u{1F9F9} Compact",
  "command.cmd.plan.label": "\u{1F5FA}\uFE0F Plan mode",
  "command.cmd.goal.label": "\u{1F3AF} Goal",
  "command.cmd.feedback.label": "\u{1F4AC} Feedback",
  // ── /help rendering (user-facing descriptions of the surface commands;
  //    the registry-facing `description` fields stay English by design) ────
  "command.help.title": "dsh-feishu commands:",
  "command.help.hint": "A bare command with optional args opens a picker/input card (same as its panel button); other slash lines are forwarded to dsh when they exist in its registry.",
  "command.help.help": "List all surface commands",
  "command.help.panel": "Open the control panel card (all commands as buttons)",
  "command.help.log": "Send the dsh-feishu log file to this chat",
  "command.help.group": "Create a group chat with you and the bot",
  "command.help.cancel": "Stop the current turn",
  "command.help.cd": "Set this chat\u2019s working directory (session restarts in it)",
  "command.help.repo": "Pick a project directory (bare scans the default roots; /repo <path> scans that path)",
  "command.help.workspaces": "List and manage DSH workspaces; /workspaces <path> adds and switches directly",
  "command.help.status": "Show this chat\u2019s session status",
  "command.help.feishuStatus": "Show the surface diagnostic card (connection, sessions, activity)",
  "command.help.schedule": "List active reminders for this chat",
  "command.help.model": "Switch this session\u2019s model (bare opens the picker); /model <provider>/<model> switches directly",
  "command.help.mode": "Choose an Agent mode (standard, Codex, Claude Code, or a custom preset); switching keeps the old session and starts a new one",
  "command.help.export": "Export this chat\u2019s session log as a file",
  "command.help.sessions": "List saved sessions and act on one in this chat",
  "command.help.resume": "Resume a saved session (bare opens the session list to pick one)",
  "command.help.clear": "Start a fresh conversation (previous session stays saved)",
  "command.help.new": "Start a new conversation (alias of /clear)",
  "command.help.goal": "Set or view the goal for a long-running task",
  "command.help.compact": "Compact older conversation history",
  "command.help.feedback": "Send feedback",
  "command.help.permission": "Switch the permission preset \u2014 sandbox mode + approval policy",
  "command.help.plan": "Enter or leave plan mode (bare toggles; /plan on|off sets it)",
  // ── /status text report (the `status` command's text output) ────────────
  "command.status.chat": "chat: {id}",
  "command.status.session": "session: {id}",
  "command.status.sessionNone": "(none yet)",
  "command.status.workspace": "workspace: {workspace}",
  "command.status.model": "model: {model}",
  "command.status.mode": "Agent mode: {mode}",
  "command.status.unknown": "(not selected)",
  "command.status.agent": "agent: {state}",
  "command.status.agentLive": "live",
  "command.status.agentIdle": "idle",
  "command.status.lastOutput": "last output: {summary}",
  "command.status.lastOutputNone": "(none)",
  "command.status.lastOutputChars": "{count} chars",
  "command.status.mentionMode": "mention mode: {mode}",
  "command.status.mention.always": "always",
  "command.status.mention.never": "never",
  "command.status.mention.ambient": "ambient",
  "command.status.mention.topic": "topic",
  // ── /schedule report ────────────────────────────────────────────────────
  "command.schedule.title": "Active reminders:",
  "command.schedule.rule.after": "after {seconds}s",
  "command.schedule.rule.at": "at {at}",
  "command.schedule.rule.every": "every {seconds}s",
  "command.schedule.rule.daily": "daily at {time} ({timeZone})",
  "command.schedule.rule.weekly": "weekly on {weekdays} at {time} ({timeZone})",
  "command.schedule.rule.cron": "cron {expression} ({timeZone})",
  "command.schedule.weekday.1": "Mon",
  "command.schedule.weekday.2": "Tue",
  "command.schedule.weekday.3": "Wed",
  "command.schedule.weekday.4": "Thu",
  "command.schedule.weekday.5": "Fri",
  "command.schedule.weekday.6": "Sat",
  "command.schedule.weekday.7": "Sun",
  "command.schedule.state.scheduled": "scheduled",
  "command.schedule.state.overdue": "overdue",
  // ── Command / panel-action feedback ─────────────────────────────────────
  "command.result.stopped": "Stopped.",
  "command.info.newConversation": "New conversation started \u2014 the previous session stays saved; /sessions can resume it.",
  "command.info.noReminders": "No active reminders \u2014 ask the agent to create one (e.g. \u201Cremind me in 5 minutes\u201D).",
  "command.info.exportedEvents": "Exported {count} events to {file}.",
  "command.info.logSent": "Sent the dsh-feishu log ({count} bytes).",
  "command.info.groupCreated": "Group created: {name} ({chatId})",
  "command.info.modelSet": "Model set to {selection} (this session + default).",
  "command.info.permissionSwitched": "Permission preset switched to {preset}.",
  "command.info.cwdSetRestart": "Working directory set to {path} (session restarts on your next message).",
  "command.info.workspaceFavorited": "Workspace added to favorites: {path}",
  "command.info.workspaceUnfavorited": "Workspace removed from favorites: {path}",
  "command.info.planOn": "Plan mode on. Use /plan off to leave.",
  "command.info.planOff": "Plan mode off.",
  "command.info.planEnterNextStep": "Entering plan mode (applies from the next step). Use /plan off to leave.",
  "command.info.planLeaveNextStep": "Leaving plan mode (applies from the next step).",
  "command.info.planAlreadyActive": "Plan mode is already active.",
  "command.info.planAlreadyInactive": "Plan mode is already inactive.",
  "command.info.planEntryCancelled": "Plan mode entry cancelled.",
  "command.info.modelLine": "model: {selection}{effort}",
  "resume.error.failed": "Could not resume session {sessionId}: {detail}",
  "panel.operation.failed": "Operation failed: {detail}",
  "tool.title.search": "Search",
  "tool.title.read": "Read",
  "tool.title.bash": "Bash",
  "tool.title.write": "Write",
  "tool.title.edit": "Edit",
  "tool.title.code": "Code",
  "tool.title.other": "Tool call",
  "tool.title.inspect": "Inspect",
  "tool.title.runCordis": "Run Cordis Plugin",
  "tool.title.stopCordis": "Stop Cordis Plugin",
  "tool.title.removeCordis": "Remove Cordis Plugin",
  "tool.title.pwsh": "PowerShell",
  "tool.title.readJob": "Read Job",
  "tool.title.listJobs": "List Jobs",
  "tool.title.killJob": "Kill Job",
  "outbound.sendingFile": "Sending {name}:",
  "outbound.sent": "Sent the file to the chat.",
  "outbound.sentNamed": "Sent {name} to the chat.",
  "outbound.producedSendFailed": "\u26A0\uFE0F Could not send the produced file `{path}` ({message}).",
  "config.credentialsMissing": "dsh-feishu is not configured: set FEISHU_APP_ID and FEISHU_APP_SECRET.",
  "command.error.noSessionStop": "no active session to stop.",
  "command.error.noSession": "no session yet \u2014 send a message first.",
  "command.error.turnRunning": "a turn is running \u2014 stop it first.",
  "command.error.turnRunningShort": "\u26A0\uFE0F a turn is running \u2014 stop it first.",
  "command.error.nothingToClear": "nothing to clear \u2014 this chat has no session yet.",
  "command.error.cmdUnavailableDeployment": "/{name} is unavailable on this deployment.",
  "command.error.cmdUnavailableRegistry": "/{name} is unavailable \u2014 the dsh command registry is not mounted.",
  "command.error.scheduleUnavailable": "schedule listing unavailable \u2014 the session query service is not mounted.",
  "command.error.scheduleFallback": "schedule listing unavailable \u2014 ask the agent to list reminders instead.",
  "command.error.modelSelectionUnavailable": "no model selection available \u2014 the agentDefaultModel service is not mounted.",
  "command.error.modelSwitchUnavailable": "model switching unavailable \u2014 the agentDefaultModel service is not mounted.",
  "command.error.exportNoSession": "no session to export yet \u2014 send a message first.",
  "command.error.exportUnavailable": "session export unavailable \u2014 the session query service is not mounted.",
  "command.error.exportFailed": "session export failed: {detail}",
  "command.error.groupCreateFailed": "group creation failed: {detail}",
  "command.error.logSendFailedDetail": "could not send the dsh-feishu log: {detail}",
  "command.error.logExportDisabled": "log export is disabled until an allowed chat/user is configured (or allowLogExport is explicitly enabled).",
  "resume.error.sessionBusy": "Session {sessionId} is already active in this chat.",
  "resume.error.sessionTurnRunning": "Session {sessionId} has an active turn \u2014 stop it in its chat first.",
  "resume.error.sessionUnavailable": "This session is not available from the current Feishu chat.",
  "resume.error.sessionInAnotherChat": "This session is already connected to another Feishu chat.",
  "panel.action.renameUnavailable": "Renaming sessions is unavailable on this deployment.",
  "panel.action.sessionNotLoaded": "This session could not be loaded \u2014 resume it before renaming.",
  "panel.action.invalidProjectPick": "Invalid project selection.",
  "panel.action.permissionPickUnavailable": "Permission pick unavailable \u2014 the bot may have restarted. Send /permission again.",
  "panel.action.modelPickUnavailable": "Model pick unavailable \u2014 the agentDefaultModel service is not mounted.",
  "panel.action.archiveUnavailable": "Archiving sessions is unavailable on this deployment.",
  "panel.action.sessionRenamed": "Renamed session {sessionId}.",
  "panel.action.sessionArchived": "Archived session {sessionId}.",
  "panel.action.renameFailed": "Rename failed: {message}",
  "panel.action.archiveFailed": "Archiving failed: {message}",
  "panel.action.workspaceRegistryUnavailable": "The DSH workspace service is unavailable on this deployment.",
  "panel.action.workspaceUnknown": "This workspace no longer exists. Refresh the list.",
  "panel.action.workspaceNameRequired": "Workspace name cannot be blank.",
  "panel.action.workspaceNameConflict": "A workspace named \u201C{name}\u201D already exists.",
  "panel.action.workspaceAdded": "Added and switched to workspace \u201C{name}\u201D: {path}",
  "panel.action.workspaceSelected": "That directory is already a DSH workspace. Switched to \u201C{name}\u201D: {path}",
  "panel.action.workspaceRenamed": "Renamed workspace to \u201C{name}\u201D.",
  "panel.action.workspaceRemoved": "Removed workspace \u201C{name}\u201D from DSH. Its directory and sessions were not deleted.",
  "panel.action.workspaceAddFailed": "Could not add workspace: {message}",
  "panel.action.workspaceRenameFailed": "Could not rename workspace: {message}",
  "panel.action.workspaceRemoveFailed": "Could not remove workspace: {message}",
  "panel.action.sessionForked": "Forked and switched to new session {sessionId}.",
  "panel.action.sessionForkUnavailable": "Session forking is unavailable on this deployment.",
  "panel.action.sessionForkFailed": "Could not fork session: {message}",
  "panel.action.permissionSwitchFailed": "could not switch to preset {preset}: {detail}",
  "panel.action.agentPresetUnavailable": "Agent modes are unavailable on this deployment.",
  "panel.action.agentPresetUnknown": "Agent mode \u201C{preset}\u201D was not found. Refresh the list and try again.",
  "panel.action.agentPresetBroken": "Agent mode \u201C{preset}\u201D is unavailable: {detail}",
  "panel.action.agentPresetAlreadySelected": "\u201C{preset}\u201D is already the current Agent mode.",
  "panel.action.agentPresetSwitched": "Switched to \u201C{preset}\u201D and started a new conversation. The previous session remains in the session list.",
  // ── Permission preset display names (the service exposes raw ids) ───────
  "preset.readOnly": "read-only",
  "preset.workspaceWrite": "workspace-write",
  "preset.dangerFullAccess": "danger-full-access",
  "preset.custom": "Custom",
  // ── Streaming controller feedback (stop/retry/copy/compact/reminder) ────
  "controller.info.nothingToRetry": "Nothing to retry",
  "controller.info.nothingToRetryHint": "Nothing to retry \u2014 send a message first.",
  "controller.info.nothingToCopy": "Nothing to copy \u2014 no completed answer yet.",
  "controller.error.noTurnToStop": "No active turn to stop \u2014 the last turn already finished.",
  "controller.error.noSessionToStop": "No active session to stop \u2014 the bot may have restarted. Send a message to start fresh.",
  "controller.error.turnRunning": "a turn is running \u2014 stop it first.",
  "controller.info.compacting": "\u{1F9F9} Compacting\u2026",
  "controller.error.compactionFailed": "\u26A0\uFE0F Compaction failed.",
  "controller.error.compactionFailedDetails": "\u26A0\uFE0F Compaction failed \u2014 see the card for details",
  "controller.reminder.title": "\u23F0 Reminder",
  "controller.reminder.pluginNotification": "\u23F0 {plugin} notification",
  "controller.error.logSendFailed": "\u26A0\uFE0F Could not send the dsh-feishu log ({message}).",
  // ── Result card chrome ──────────────────────────────────────────────────
  "result.doneTitle": "\u2705 Done",
  "result.failedTitle": "\u26A0\uFE0F Action failed",
  // ── Gates + inbound notices (bridge) ────────────────────────────────────
  "gate.workingDirRequired": "\u26A0\uFE0F No working directory chosen yet \u2014 DSH won\u2019t start work here until you pick one. Send /repo to choose a project, or /cd <path> to set a directory.",
  "resume.success": "Resumed session {sessionId} \u2014 send a message to continue it.",
  "resume.noCwdHint": " This chat has no working directory \u2014 pick one with /repo or /cd before sending a message.",
  "inbound.unsupportedType": "\u26A0\uFE0F I can\u2019t process messages of type `{type}` yet.",
  "inbound.unavailableUploadScope": " \u2014 the Feishu app needs the im:resource:upload permission scope (developer console \u2192 Permissions).",
  "inbound.folderNote": " Folder contents cannot be downloaded via the API \u2014 please send the files individually or as a zip archive instead.",
  "inbound.pendingLimit": "At most {limit} files can wait for an instruction. {dropped} new file(s) were not downloaded; send an instruction, then resend them.",
  "command.unknown": "Unknown command {line} \u2014 send /help to list commands.",
  "queue.alreadyConsumed": "\u26A0\uFE0F That queued message was already consumed.",
  "queue.full": "\u26A0\uFE0F This chat already has {limit} messages waiting. Let one finish or remove a queued message, then try again.",
  // ── /status display placeholders ────────────────────────────────────────
  "status.none": "(none)",
  "status.notConfigured": "(not configured)",
  "status.noPrompt": "(no prompt)",
  "status.effortSuffix": " \xB7 effort {effort}",
  // ── Turn errors (streaming) ─────────────────────────────────────────────
  "error.turnFailed": "\u26A0\uFE0F Turn failed: {error}",
  "error.unknown": "unknown error",
  "error.unspecified": "The turn failed with an unspecified error."
};

// src/i18n/zh-CN.js
var zhMessages = {
  // Shared fragments.
  "common.untitled": "\uFF08\u672A\u547D\u540D\uFF09",
  // ── Streaming card buttons + pagination chrome ──────────────────────────
  "card.button.stopTurn": "\u23F9 \u505C\u6B62\u56DE\u590D",
  "card.button.copy": "\u{1F4CB} \u590D\u5236",
  "card.button.retry": "\u{1F501} \u91CD\u8BD5",
  "card.button.panel": "\u2699\uFE0F \u9762\u677F",
  "card.button.expand": "\u25B8 \u5C55\u5F00",
  "card.button.collapse": "\u25BE \u6536\u8D77",
  "card.button.exportLog": "\u{1F4C4} \u5BFC\u51FA\u65E5\u5FD7",
  "card.page.prev": "\u2039 \u4E0A\u4E00\u9875",
  "card.page.next": "\u4E0B\u4E00\u9875 \u203A",
  "card.page.prevFull": "\u25C0\uFE0F \u4E0A\u4E00\u9875",
  "card.page.nextFull": "\u4E0B\u4E00\u9875 \u25B6\uFE0F",
  // ── Card rows + stats line ──────────────────────────────────────────────
  "card.row.thinking": "\u2601\uFE0F \u601D\u8003 \xB7 \u601D\u8003\u4E2D",
  "card.row.steerLine": "\u{1F4AC} \u63D2\u8BDD \xB7 {preview}",
  "card.sequence.think": "\u601D\u8003",
  "card.sequence.steer": "\u63D2\u8BDD",
  "card.stats.turns": "{count} \u8F6E",
  "card.stats.steps": "{count} \u6B65",
  "card.stats.tools": "{count} \u6B21\u5DE5\u5177",
  "card.stats.tokens": "\u8F93\u5165 {input} \xB7 \u8F93\u51FA {output}",
  "card.stats.cache": "\u7F13\u5B58 {percent}% \xB7 {tokens}",
  "card.stats.context": "\u4E0A\u4E0B\u6587 {percent}%",
  // ── Repo picker ─────────────────────────────────────────────────────────
  "card.repo.title": "\u{1F4DA} \u9009\u62E9\u9879\u76EE",
  "card.repo.pickedTitle": "\u{1F4DA} \u5DF2\u9009\u5B9A\u9879\u76EE",
  "card.repo.note": "\u518D\u6B21\u8FD0\u884C /repo \u53EF\u66F4\u6362\u9879\u76EE\u3002",
  "card.repo.placeholder": "\u8BF7\u9009\u62E9\u9879\u76EE\u2026",
  "card.repo.pickerIntro": "**\u9009\u62E9\u9879\u76EE\u76EE\u5F55** \u2014\u2014 \u4ECE\u4E0B\u62C9\u5217\u8868\u4E2D\u9009\u62E9\uFF0C\u6216\u4F7F\u7528 `/cd <\u8DEF\u5F84>` \u6307\u5B9A\u81EA\u5B9A\u4E49\u76EE\u5F55\u3002",
  "card.repo.pickedBody": "\u2705 \u5DE5\u4F5C\u76EE\u5F55\u5DF2\u8BBE\u7F6E\u4E3A\n\n`{path}`",
  // ── 工作区选择器（普通目录；包含非 Git 文件夹）─────────────────────────
  "card.workspace.title": "\u{1F5C2}\uFE0F \u5DE5\u4F5C\u533A\u7BA1\u7406",
  "card.workspace.registryIntro": "**\u9009\u62E9 DSH \u5DE5\u4F5C\u533A** \u2014\u2014 \u540D\u79F0\u548C\u987A\u5E8F\u4E0E\u684C\u9762\u7AEF\u4FDD\u6301\u4E00\u81F4\u3002",
  "card.workspace.pickerIntro": "**\u9009\u62E9\u5DE5\u4F5C\u533A\u76EE\u5F55** \u2014\u2014 \u5F53\u524D\u90E8\u7F72\u6CA1\u6709\u5DE5\u4F5C\u533A\u6CE8\u518C\u8868\uFF0C\u5DF2\u964D\u7EA7\u4E3A\u76EE\u5F55\u9009\u62E9\u3002",
  "card.workspace.placeholder": "\u8BF7\u9009\u62E9\u5DE5\u4F5C\u533A\u2026",
  "card.workspace.none": "DSH \u4E2D\u8FD8\u6CA1\u6709\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u5148\u6DFB\u52A0\u4E00\u4E2A\u3002",
  "card.workspace.current": "\u5F53\u524D\u5DE5\u4F5C\u533A\uFF1A{path}",
  "card.workspace.favorites": "**\u6536\u85CF\u7684\u5DE5\u4F5C\u533A**",
  "card.workspace.recent": "**\u6700\u8FD1\u4F7F\u7528**",
  "card.workspace.find": "\u{1F50E} \u67E5\u627E\u5DE5\u4F5C\u533A",
  "card.workspace.add": "\u2795 \u6DFB\u52A0\u5DE5\u4F5C\u533A",
  "card.workspace.managePlaceholder": "\u9009\u62E9\u8981\u7BA1\u7406\u7684\u5DE5\u4F5C\u533A\u2026",
  "card.workspace.otherPath": "\u{1F4C1} \u8F93\u5165\u5176\u4ED6\u8DEF\u5F84",
  "card.workspace.favoriteCurrent": "\u2606 \u6536\u85CF\u5F53\u524D\u5DE5\u4F5C\u533A",
  "card.workspace.unfavoriteCurrent": "\u2605 \u53D6\u6D88\u6536\u85CF\u5F53\u524D\u5DE5\u4F5C\u533A",
  "card.workspace.noMatch": "\u6CA1\u6709\u5339\u914D `{query}` \u7684\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u5C1D\u8BD5\u8F93\u5165\u540D\u79F0\u6216\u8DEF\u5F84\u7684\u4E00\u90E8\u5206\u3002",
  "card.workspace.detailTitle": "\u{1F5C2}\uFE0F \u5DE5\u4F5C\u533A\u8BE6\u60C5",
  "card.workspace.unknown": "\u8BE5\u5DE5\u4F5C\u533A\u5DF2\u4E0D\u5B58\u5728\uFF0C\u8BF7\u8FD4\u56DE\u5217\u8868\u5237\u65B0\u3002",
  "card.workspace.statusOk": "\u72B6\u6001\uFF1A\u2705 \u76EE\u5F55\u6B63\u5E38",
  "card.workspace.statusMissing": "\u72B6\u6001\uFF1A\u26A0\uFE0F \u76EE\u5F55\u4E0D\u5B58\u5728\u6216\u6682\u65F6\u4E0D\u53EF\u8BBF\u95EE",
  "card.workspace.switch": "\u25B6\uFE0F \u5207\u6362\u5230\u8FD9\u91CC",
  "card.workspace.rename": "\u270F\uFE0F \u91CD\u547D\u540D",
  "card.workspace.remove": "\u{1F5D1}\uFE0F \u79FB\u9664\u5DE5\u4F5C\u533A",
  "card.workspace.currentMark": "\u5F53\u524D",
  "card.workspace.sessionCount": "\u4F1A\u8BDD\u6570\uFF1A{count}",
  // ── Status markers on the streaming card ────────────────────────────────
  "card.status.line.working": "**\u2026 \u5904\u7406\u4E2D**",
  "card.status.line.stopping": "**\u23F9 \u6B63\u5728\u505C\u6B62\u2026**",
  "card.status.note.done": "\u2705 \u5B8C\u6210",
  "card.status.note.error": "\u26A0\uFE0F \u56DE\u590D\u5931\u8D25",
  "card.status.note.stopped": "\u23F9 \u5DF2\u505C\u6B62",
  "card.panel.stopTurn": "\u23F9 \u505C\u6B62\u5F53\u524D\u56DE\u590D",
  "card.panel.retryLast": "\u{1F501} \u91CD\u8BD5\u4E0A\u6B21",
  "card.panel.copyLast": "\u{1F4CB} \u590D\u5236\u4E0A\u6B21",
  "card.panel.refresh": "\u{1F504} \u5237\u65B0",
  // ── Row-details card ────────────────────────────────────────────────────
  "card.details.produced": "**\u{1F4CE} \u4EA7\u51FA**",
  "card.details.empty": "_\uFF08\u65E0\u5DF2\u8BB0\u5F55\u7684\u53C2\u6570\u6216\u7ED3\u679C\uFF09_",
  "card.details.title.steer": "\u{1F4AC} \u63D2\u8BDD",
  "card.details.title.think": "\u2601\uFE0F \u601D\u8003",
  "card.details.title.tool": "\u{1F527} {name}",
  "card.details.emptySteered": "_\uFF08\u7A7A\u7684\u63D2\u8BDD\u5185\u5BB9\uFF09_",
  "card.details.noReasoning": "_\uFF08\u65E0\u601D\u8003\u6587\u672C\uFF09_",
  "card.details.input": "\u8F93\u5165",
  "card.details.output": "\u8F93\u51FA",
  // ── Shared "currently selected" note + multi-select mark ────────────────
  "card.currentNote": "\u2605 \u5F53\u524D\uFF1A{label}",
  "card.question.selectedOption": "\u2705 {label}",
  "card.question.answeredNote": "\u56DE\u7B54\uFF1A{answer}",
  // ── Inbound file receipt card ───────────────────────────────────────────
  "card.file.receivedTitle": "\u{1F4CE} \u6536\u5230\u6587\u4EF6",
  "card.file.tellUnsaved": "**{name}**\n\n\u544A\u8BC9\u6211\u5982\u4F55\u5904\u7406\u5B83\u3002",
  "card.file.tellSaved": "**{name}**\n\n\u5DF2\u4FDD\u5B58\u5230 `{path}` \u2014\u2014 \u544A\u8BC9\u6211\u5982\u4F55\u5904\u7406\u5B83\u3002",
  "card.file.pending": "**{count} \u4E2A\u6587\u4EF6\u7B49\u5F85\u4F60\u7684\u6307\u793A\u3002**",
  // ── Status card (/status) ───────────────────────────────────────────────
  "card.status.title": "\u{1F4CA} dsh-feishu \u72B6\u6001",
  "card.status.app": "**\u5E94\u7528:** `{appId}`",
  "card.status.connection": "**\u8FDE\u63A5:** {state}",
  "card.status.sessions": "**\u4F1A\u8BDD\u6570:** {count}",
  "card.status.lastInbound": "**\u6700\u8FD1\u6D88\u606F:** {time}",
  "card.status.never": "\u4ECE\u672A",
  "card.status.conn.ready": "\u2705 \u6B63\u5E38",
  "card.status.conn.reconnecting": "\u26A0\uFE0F \u91CD\u8FDE\u4E2D",
  "card.status.conn.error": "\u274C \u9519\u8BEF",
  "card.status.conn.memory": "\u{1F9EA} \u5185\u5B58\uFF08\u6D4B\u8BD5\u4F20\u8F93\uFF09",
  "card.status.conn.unknown": "\u2753 \u672A\u77E5",
  // ── Approval / question interaction cards ───────────────────────────────
  "card.approval.neededTitle": "\u{1F510} \u9700\u8981\u6279\u51C6",
  "card.approval.allowOnce": "\u2705 \u5141\u8BB8\u4E00\u6B21",
  "card.approval.reject": "\u274C \u62D2\u7EDD",
  "card.approval.doneTitle": "\u{1F510} \u6279\u51C6",
  "card.question.title": "\u2753 \u63D0\u95EE",
  "card.question.planReviewTitle": "\u{1F4CB} \u8BA1\u5212\u5F85\u5BA1",
  "card.question.freeTextHint": "\u6CA1\u6709\u53EF\u9009\u9879 \u2014\u2014 \u8BF7\u76F4\u63A5\u4EE5\u6D88\u606F\u5F62\u5F0F\u56DE\u590D\u4F60\u7684\u7B54\u6848\u3002",
  "card.question.cancel": "\u2716 \u53D6\u6D88",
  "card.question.submit": "\u2705 \u63D0\u4EA4",
  // ── Message-queue card ──────────────────────────────────────────────────
  "card.queue.remove": "\u{1F5D1}\uFE0F \u79FB\u9664",
  "card.queue.edit": "\u270F\uFE0F \u7F16\u8F91",
  "card.queue.editPlaceholder": "\u7F16\u8F91\u6392\u961F\u6587\u672C",
  "card.queue.submit": "\u270F\uFE0F \u63D0\u4EA4",
  "card.queue.cancel": "\u21A9\uFE0F \u53D6\u6D88",
  "card.queue.steerButton": "\u27A1\uFE0F \u63D2\u8BDD",
  "card.queue.steerUnavailable": "\u27A1\uFE0F \u65E0\u6CD5\u63D2\u8BDD \u2014\u2014 \u5F53\u524D\u6CA1\u6709\u6B63\u5728\u8FD0\u884C\u7684\u56DE\u590D\u3002",
  "card.queue.title.editing": "\u7F16\u8F91\u4E2D",
  "card.queue.title.steering": "\u63D2\u8BDD\u4E2D\u2026",
  "card.queue.title.steered": "\u5DF2\u63D2\u8BDD",
  "card.queue.title.sent": "\u5DF2\u53D1\u9001",
  "card.queue.title.removed": "\u5DF2\u79FB\u9664",
  "card.queue.marker.steering": "\u{1F4AC} \u63D2\u8BDD\u4E2D\u2026",
  "card.queue.marker.steered": "\u2705 \u5DF2\u63D2\u8BDD",
  "card.queue.marker.sent": "\u{1F4E4} \u5DF2\u53D1\u9001",
  "card.queue.marker.removed": "\u{1F5D1}\uFE0F \u5DF2\u79FB\u9664",
  // ── Sessions (list, detail, ages, badges) ───────────────────────────────
  "sessions.list.intro": "**\u5DF2\u4FDD\u5B58\u7684\u4F1A\u8BDD** \u2014\u2014 \u9009\u62E9\u4E00\u4E2A\u67E5\u770B\u8BE6\u60C5\u5E76\u64CD\u4F5C\u3002",
  "sessions.list.archivedIntro": "**\u5DF2\u5F52\u6863\u7684\u4F1A\u8BDD** \u2014\u2014 \u5F52\u6863\u7531 RC2 \u539F\u751F\u5B58\u50A8\u6C38\u4E45\u4FDD\u7559\uFF0C\u4F46\u5F53\u524D\u7248\u672C\u4E0D\u652F\u6301\u53D6\u6D88\u5F52\u6863\u3002",
  "sessions.list.toggleArchived": "\u{1F5C4}\uFE0F \u5F52\u6863\u5217\u8868",
  "sessions.list.toggleActive": "\u25C0\uFE0F \u8FDB\u884C\u4E2D\u7684\u4F1A\u8BDD",
  "sessions.list.find": "\u{1F50E} \u67E5\u627E\u4F1A\u8BDD",
  "sessions.list.title": "\u{1F5C2}\uFE0F \u4F1A\u8BDD\u7BA1\u7406",
  "sessions.list.placeholder": "\u8BF7\u9009\u62E9\u4F1A\u8BDD\u2026",
  "sessions.list.switchPlaceholder": "\u26A1 \u9009\u62E9\u4F1A\u8BDD\u76F4\u63A5\u5207\u6362",
  "sessions.list.page": "\u7B2C {current}/{total} \u9875 \xB7 \u5171 {count} \u4E2A\u4F1A\u8BDD",
  "sessions.list.empty": "\u8FD8\u6CA1\u6709\u4F1A\u8BDD \u2014\u2014 \u53D1\u9001\u4E00\u6761\u6D88\u606F\u5F00\u59CB\u7B2C\u4E00\u4E2A\u4F1A\u8BDD\u3002",
  "sessions.list.emptyArchived": "\u6CA1\u6709\u5DF2\u5F52\u6863\u7684\u4F1A\u8BDD\u3002",
  "sessions.list.moreFiltered": "\u8FD8\u6709 {count} \u4E2A \u2014\u2014 \u4F7F\u7528 \u{1F50E} \u67E5\u627E\u4F1A\u8BDD \u5B9A\u4F4D\u5B83\u4EEC\u3002",
  "sessions.list.noMatch": "\u6CA1\u6709\u5339\u914D `{query}` \u7684\u4F1A\u8BDD \u2014\u2014 \u8BF7\u5C1D\u8BD5\u4F1A\u8BDD id \u6216\u6807\u9898\u7684\u4E00\u90E8\u5206\u3002",
  "sessions.scope.title": "**\u663E\u793A\u8303\u56F4**",
  "sessions.scope.all": "\u5168\u90E8\u4F1A\u8BDD",
  "sessions.scope.workspace": "\u5F53\u524D\u5DE5\u4F5C\u533A",
  "sessions.scope.chat": "\u5F53\u524D\u98DE\u4E66\u804A\u5929",
  "sessions.scope.activeAll": "\u6B63\u5728\u663E\u793A DSH \u4E2D\u7684\u5168\u90E8\u4F1A\u8BDD\u3002",
  "sessions.scope.activeWorkspace": "\u6B63\u5728\u663E\u793A\u5DE5\u4F5C\u533A `{path}` \u4E2D\u7684\u4F1A\u8BDD\u3002",
  "sessions.scope.workspaceFallback": "\u5C1A\u672A\u9009\u62E9\u5DE5\u4F5C\u533A\uFF0C\u5DF2\u6539\u4E3A\u663E\u793A\u5F53\u524D\u98DE\u4E66\u804A\u5929\u4F7F\u7528\u8FC7\u7684\u4F1A\u8BDD\u3002",
  "sessions.scope.activeChat": "\u6B63\u5728\u663E\u793A\u5F53\u524D\u98DE\u4E66\u804A\u5929\u4F7F\u7528\u8FC7\u7684\u4F1A\u8BDD\u3002",
  "sessions.degraded.thisChat": "\u5F53\u524D\u804A\u5929",
  "sessions.degraded.chat": "\u804A\u5929 {chat}",
  "sessions.age.justNow": "\u521A\u521A",
  "sessions.age.minutes": "{count} \u5206\u949F\u524D",
  "sessions.age.hours": "{count} \u5C0F\u65F6\u524D",
  "sessions.age.days": "{count} \u5929\u524D",
  "sessions.badge.current": "\u2605 \u5F53\u524D",
  "sessions.badge.currentMark": "\u2605",
  "sessions.badge.liveMark": "\u25CF",
  "sessions.badge.live": "\u25CF \u5B58\u6D3B",
  "sessions.badge.saved": "\u{1F4BE} \u5DF2\u4FDD\u5B58",
  "sessions.detail.title": "\u{1F5C2}\uFE0F \u4F1A\u8BDD\u7BA1\u7406",
  "sessions.detail.cwd": "\u5DE5\u4F5C\u76EE\u5F55\uFF1A`{cwd}`",
  "sessions.detail.cwdNone": "\u5DE5\u4F5C\u76EE\u5F55\uFF1A\u2014",
  "sessions.detail.created": "\u521B\u5EFA\u4E8E\uFF1A{age}",
  "sessions.detail.createdNone": "\u521B\u5EFA\u4E8E\uFF1A\u2014",
  "sessions.detail.lastActivity": "\u6700\u8FD1\u6D3B\u52A8\uFF1A{age}",
  "sessions.detail.lastActivityNone": "\u6700\u8FD1\u6D3B\u52A8\uFF1A\u2014",
  "sessions.detail.messages": "\u6D88\u606F\u6570\uFF1A{count}",
  "sessions.detail.lastAnswer": "**\u4E0A\u4E00\u4E2A\u56DE\u7B54**",
  "sessions.action.resume": "\u25B6\uFE0F \u7EE7\u7EED\u4F1A\u8BDD",
  "sessions.action.rename": "\u270F\uFE0F \u91CD\u547D\u540D",
  "sessions.action.archive": "\u{1F5C4}\uFE0F \u5F52\u6863",
  "sessions.action.fork": "\u2442 \u5206\u53C9\u4F1A\u8BDD",
  "sessions.action.export": "\u{1F4E4} \u5BFC\u51FA\u4F1A\u8BDD",
  "sessions.action.history": "\u{1F4DC} \u67E5\u770B\u5386\u53F2",
  "sessions.history.title": "\u{1F4DC} \u4F1A\u8BDD\u5386\u53F2",
  "sessions.history.page": "\u7B2C {current}/{total} \u9875 \xB7 \u5171 {count} \u6761\u6D88\u606F",
  "sessions.history.empty": "\u8FD9\u4E2A\u4F1A\u8BDD\u8FD8\u6CA1\u6709\u53EF\u663E\u793A\u7684\u6D88\u606F\u3002",
  "sessions.history.user": "\u{1F9D1} \u4F60",
  "sessions.history.assistant": "\u{1F916} \u52A9\u624B",
  "sessions.history.truncated": "\n\n\u2026 \u6D88\u606F\u8FC7\u957F\uFF0C\u540E\u9762\u5DF2\u622A\u65AD\u3002",
  "sessions.history.newer": "\u2B05\uFE0F \u8F83\u65B0",
  "sessions.history.older": "\u66F4\u65E9 \u27A1\uFE0F",
  "sessions.detail.archived": "\u8BE5\u4F1A\u8BDD\u5DF2\u5F52\u6863\uFF1B\u5386\u53F2\u4ECD\u4FDD\u7559\uFF0C\u4F46 RC2 \u6682\u4E0D\u652F\u6301\u53D6\u6D88\u5F52\u6863\u3002",
  // ── Panel chrome + views ────────────────────────────────────────────────
  "panel.title": "\u2699\uFE0F dsh-feishu \u9762\u677F",
  "panel.back": "\u2B05 \u8FD4\u56DE",
  "panel.loading": "\u23F3 \u52A0\u8F7D\u4E2D\u2026",
  "panel.operating": "\u23F3 \u5904\u7406\u4E2D\u2026",
  "panel.cardMenu.idle": "**\u7A7A\u95F2** \u2014\u2014 \u53D1\u9001\u4E00\u6761\u6D88\u606F\u5F00\u59CB\u5BF9\u8BDD\u3002",
  "panel.cardMenu.ready": "**\u5C31\u7EEA** \u2014\u2014 \u6700\u65B0\u56DE\u7B54\u5728\u4E0A\u65B9\u5361\u7247\u4E2D\uFF0C\u53EF\u590D\u5236\u6216\u91CD\u8BD5\u3002",
  "panel.cardMenu.running": "**\u8FD0\u884C\u4E2D** \u2014\u2014 \u6709\u56DE\u590D\u6B63\u5728\u8FDB\u884C\u3002",
  "panel.cardMenu.stopped": "**\u5DF2\u505C\u6B62** \u2014\u2014 \u4E0A\u4E00\u6B21\u56DE\u590D\u88AB\u4E2D\u65AD\u3002",
  "panel.dashboard.current": "\u5F53\u524D\u4F1A\u8BDD",
  "panel.dashboard.recent": "\u6700\u8FD1\u4F1A\u8BDD",
  "panel.context.noCwd": "\u5C1A\u672A\u9009\u62E9\u5DE5\u4F5C\u76EE\u5F55 \u2014\u2014 \u8BF7\u5148\u901A\u8FC7 /repo \u6216 /cd \u9009\u62E9",
  "panel.context.noSession": "\u8FD8\u6CA1\u6709\u4F1A\u8BDD \xB7 `{cwd}`",
  "panel.context.session": "\u4F1A\u8BDD `{session}` \xB7 `{cwd}`",
  "panel.context.model": "\u6A21\u578B `{model}`",
  "panel.context.permission": "\u6743\u9650 `{permission}`",
  "panel.context.agentPreset": "\u6A21\u5F0F `{preset}`",
  "panel.context.planOn": "\u8BA1\u5212\u6A21\u5F0F\u5F00\u542F",
  "panel.context.contextUsage": "\u4E0A\u4E0B\u6587 {percent}%",
  "panel.context.queue": "\u6392\u961F {count}",
  "panel.context.pendingAttachments": "\u5F85\u53D1\u9001\u9644\u4EF6 {count}",
  "panel.planMode.plan": "\u{1F5FA}\uFE0F \u8BA1\u5212\u6A21\u5F0F",
  "panel.planMode.leave": "\u{1F5FA}\uFE0F \u9000\u51FA\u8BA1\u5212\u6A21\u5F0F",
  "panel.renderFailedView": "\u26A0\uFE0F \u9762\u677F\u89C6\u56FE\u6E32\u67D3\u5931\u8D25 \u2014\u2014 \u8BF7\u67E5\u770B\u673A\u5668\u4EBA\u65E5\u5FD7\u3002",
  "panel.renderFailedCard": "\u26A0\uFE0F \u9762\u677F\u5361\u7247\u65E0\u6CD5\u663E\u793A \u2014\u2014 \u8BF7\u67E5\u770B\u673A\u5668\u4EBA\u65E5\u5FD7\u3002",
  "panel.permission.title": "\u{1F510} \u6743\u9650\u9884\u8BBE",
  "panel.permission.placeholder": "\u8BF7\u9009\u62E9\u9884\u8BBE\u2026",
  "panel.permission.noneConfigured": "\u5F53\u524D\u90E8\u7F72\u672A\u914D\u7F6E\u6743\u9650\u9884\u8BBE\u3002",
  "panel.permission.noneSelected": "\u5C1A\u672A\u9009\u62E9\u9884\u8BBE\u3002",
  "panel.permission.serviceUnavailable": "\u6743\u9650\u9884\u8BBE\u5728\u6B64\u90E8\u7F72\u4E0A\u4E0D\u53EF\u7528\u3002",
  "panel.permission.intro": "**\u9009\u62E9\u6743\u9650\u9884\u8BBE** \u2014\u2014 \u51B3\u5B9A\u8BE5\u804A\u5929\u4F1A\u8BDD\u7684\u6C99\u7BB1\u6A21\u5F0F\u4E0E\u5BA1\u6279\u7B56\u7565\u3002",
  "panel.model.title": "\u{1F916} \u6A21\u578B",
  "panel.model.placeholder": "\u8BF7\u9009\u62E9\u6A21\u578B\u2026",
  "panel.model.noneConfigured": "\u5F53\u524D\u90E8\u7F72\u6CA1\u6709\u53EF\u7528\u6A21\u578B \u2014\u2014 \u4F7F\u7528 /model <provider>/<model> \u8BBE\u7F6E\u4E00\u4E2A\u3002",
  "panel.model.noneSelected": "\u5C1A\u672A\u9009\u62E9\u6A21\u578B\u3002",
  "panel.model.intro": "**\u9009\u62E9\u6A21\u578B** \u2014\u2014 \u9009\u62E9\u4F1A\u7ACB\u5373\u5207\u6362\u5F53\u524D\u4F1A\u8BDD\u7684\u6A21\u578B\uFF0C\u5E76\u4FDD\u5B58\u4E3A\u65B0\u4F1A\u8BDD\u7684\u9ED8\u8BA4\u503C\u3002",
  "panel.agentPreset.title": "\u{1F9E0} Agent \u6A21\u5F0F",
  "panel.agentPreset.intro": "**\u9009\u62E9 Agent \u6A21\u5F0F** \u2014\u2014 \u6807\u51C6\u3001Codex\u3001Claude Code \u548C\u81EA\u5B9A\u4E49\u9884\u8BBE\u90FD\u4F1A\u663E\u793A\u5728\u8FD9\u91CC\u3002\u5207\u6362\u540E\u4F1A\u5F00\u542F\u65B0\u4F1A\u8BDD\uFF0C\u5F53\u524D\u4F1A\u8BDD\u4ECD\u4F1A\u4FDD\u7559\u3002",
  "panel.agentPreset.noneConfigured": "\u5F53\u524D\u90E8\u7F72\u6CA1\u6709\u53EF\u7528\u7684 Agent \u6A21\u5F0F\uFF0C\u8BF7\u68C0\u67E5 Agent preset \u914D\u7F6E\u3002",
  "panel.agentPreset.current": "\u5F53\u524D\u6A21\u5F0F",
  "panel.agentPreset.broken": "\u4E0D\u53EF\u7528",
  "panel.agentPreset.noDescription": "\u6B64\u6A21\u5F0F\u6CA1\u6709\u9644\u52A0\u8BF4\u660E\u3002",
  "panel.agentPreset.select": "\u5207\u6362\u5230\u6B64\u6A21\u5F0F",
  "panel.category.session": "\u{1F9E9} \u4F1A\u8BDD",
  "panel.category.chat": "\u{1F4AC} \u804A\u5929",
  "panel.category.config": "\u{1F39B}\uFE0F \u914D\u7F6E",
  "panel.category.diagnostics": "\u{1FA7A} \u8BCA\u65AD",
  "panel.category.system": "\u2699\uFE0F \u7CFB\u7EDF",
  "panel.menu.page": "\u529F\u80FD \xB7 \u7B2C {current}/{total} \u9875",
  "panel.view.unknownSession": "\uFF08\u672A\u77E5\uFF09",
  "panel.input.fallback.title": "\u270F\uFE0F \u8F93\u5165",
  "panel.input.fallback.hint": "\u8BF7\u8F93\u5165\u5185\u5BB9\u3002",
  "panel.input.fallback.placeholder": "\u503C",
  "panel.input.fallback.submit": "\u63D0\u4EA4",
  "panel.confirm.fallback.title": "\u26A0\uFE0F \u786E\u8BA4",
  "panel.confirm.fallback.message": "\u7EE7\u7EED\u5417\uFF1F",
  "panel.confirm.fallback.submit": "\u786E\u8BA4",
  // ── Panel input sub-view copy (per command) ─────────────────────────────
  "command.input.cd.title": "\u{1F4C1} \u66F4\u6539\u5DE5\u4F5C\u76EE\u5F55",
  "command.input.cd.hint": "\u53D1\u9001\u9879\u76EE\u7684\u7EDD\u5BF9\u8DEF\u5F84\uFF08\u6216\u4EE5 `~` \u5F00\u5934\uFF09\u3002",
  "command.input.cd.placeholder": "\u4F8B\u5982 /home/user/projects/demo",
  "command.input.cd.submit": "\u8BBE\u7F6E\u76EE\u5F55",
  "command.input.group.title": "\u{1F465} \u65B0\u5EFA\u7FA4\u7EC4",
  "command.input.group.hint": "\u53D1\u9001\u8981\u521B\u5EFA\u5E76\u52A0\u5165\u7684\u7FA4\u7EC4\u540D\u79F0\u3002",
  "command.input.group.placeholder": "\u4F8B\u5982 \u6211\u7684\u56E2\u961F",
  "command.input.group.submit": "\u521B\u5EFA\u7FA4\u7EC4",
  "command.input.goal.title": "\u{1F3AF} \u76EE\u6807",
  "command.input.goal.hint": "\u53D1\u9001\u5F53\u524D\u4EFB\u52A1\u7684\u76EE\u6807\u63CF\u8FF0\u3002",
  "command.input.goal.placeholder": "\u4F8B\u5982 \u4FEE\u590D\u6784\u5EFA",
  "command.input.goal.submit": "\u8BBE\u7F6E\u76EE\u6807",
  "command.input.feedback.title": "\u{1F4AC} \u53CD\u9988",
  "command.input.feedback.hint": "\u53D1\u9001\u4F60\u7684\u53CD\u9988\u5185\u5BB9\u3002",
  "command.input.feedback.placeholder": "\u8F93\u5165\u53CD\u9988\u2026",
  "command.input.feedback.submit": "\u53D1\u9001\u53CD\u9988",
  "command.input.rename-session.title": "\u270F\uFE0F \u91CD\u547D\u540D\u4F1A\u8BDD",
  "command.input.rename-session.hint": "\u53D1\u9001\u8BE5\u4F1A\u8BDD\u7684\u65B0\u6807\u9898\u3002",
  "command.input.rename-session.placeholder": "\u65B0\u6807\u9898",
  "command.input.rename-session.submit": "\u91CD\u547D\u540D",
  "command.input.add-workspace.title": "\u2795 \u6DFB\u52A0\u5DE5\u4F5C\u533A",
  "command.input.add-workspace.hint": "\u8F93\u5165 DSH \u6240\u5728\u7535\u8111\u4E0A\u5DF2\u7ECF\u5B58\u5728\u7684\u7EDD\u5BF9\u76EE\u5F55\u8DEF\u5F84\u3002\u6DFB\u52A0\u540E\u4F1A\u81EA\u52A8\u5207\u6362\u5230\u8BE5\u5DE5\u4F5C\u533A\u3002",
  "command.input.add-workspace.placeholder": "\u4F8B\u5982 D:\\Projects\\my-app",
  "command.input.add-workspace.submit": "\u6DFB\u52A0\u5E76\u5207\u6362",
  "command.input.rename-workspace.title": "\u270F\uFE0F \u91CD\u547D\u540D\u5DE5\u4F5C\u533A",
  "command.input.rename-workspace.hint": "\u8F93\u5165\u65B0\u7684\u5DE5\u4F5C\u533A\u663E\u793A\u540D\u79F0\uFF1B\u76EE\u5F55\u8DEF\u5F84\u4E0D\u4F1A\u6539\u53D8\u3002",
  "command.input.rename-workspace.placeholder": "\u65B0\u7684\u5DE5\u4F5C\u533A\u540D\u79F0",
  "command.input.rename-workspace.submit": "\u4FDD\u5B58\u540D\u79F0",
  "command.input.find-session.title": "\u{1F50E} \u67E5\u627E\u4F1A\u8BDD",
  "command.input.find-session.hint": "\u53D1\u9001\u4F1A\u8BDD id \u6216\u6807\u9898\u7684\u4E00\u90E8\u5206\u6765\u8FC7\u6EE4\u5217\u8868\u3002",
  "command.input.find-session.placeholder": '\u4F8B\u5982 feishu-session-1 \u6216 "\u65E7\u9879\u76EE"',
  "command.input.find-session.submit": "\u67E5\u627E",
  "command.input.find-workspace.title": "\u{1F50E} \u67E5\u627E\u5DE5\u4F5C\u533A",
  "command.input.find-workspace.hint": "\u8F93\u5165\u5DE5\u4F5C\u533A\u540D\u79F0\u6216\u8DEF\u5F84\u7684\u4E00\u90E8\u5206\u6765\u8FC7\u6EE4\u5217\u8868\u3002",
  "command.input.find-workspace.placeholder": "\u4F8B\u5982 \u9879\u76EE\u540D\u79F0 \u6216 D:\\workspace",
  "command.input.find-workspace.submit": "\u67E5\u627E",
  // ── Panel confirm sub-view copy (per command) ───────────────────────────
  "command.confirm.clear.title": "\u2728 \u65B0\u5BF9\u8BDD",
  "command.confirm.clear.message": "\u5F00\u59CB\u4E00\u4E2A\u65B0\u7684\u5BF9\u8BDD\uFF1F\u4E4B\u524D\u7684\u4F1A\u8BDD\u4ECD\u4F1A\u4FDD\u7559\uFF08\u53EF\u901A\u8FC7 /sessions \u7EE7\u7EED\uFF09\u3002",
  "command.confirm.clear.submit": "\u5F00\u59CB\u65B0\u5BF9\u8BDD",
  "command.confirm.compact.title": "\u{1F9F9} \u538B\u7F29",
  "command.confirm.compact.message": "\u5C06\u8F83\u65E9\u7684\u5BF9\u8BDD\u5386\u53F2\u538B\u7F29\u6210\u6458\u8981\uFF1F\u538B\u7F29\u671F\u95F4\u8BE5\u804A\u5929\u4E0D\u53EF\u7528\u3002",
  "command.confirm.compact.submit": "\u7ACB\u5373\u538B\u7F29",
  "command.confirm.remove-workspace.title": "\u{1F5D1}\uFE0F \u79FB\u9664\u5DE5\u4F5C\u533A",
  "command.confirm.remove-workspace.message": "\u786E\u5B9A\u4ECE DSH \u79FB\u9664\u5DE5\u4F5C\u533A\u201C{name}\u201D\u5417\uFF1F\n\n`{path}`\n\n\u76EE\u5F55\u6587\u4EF6\u548C\u4F1A\u8BDD\u5386\u53F2\u4E0D\u4F1A\u88AB\u5220\u9664\u3002",
  "command.confirm.remove-workspace.submit": "\u786E\u8BA4\u79FB\u9664",
  // ── Surface command button labels (registry-facing descriptions stay EN) ─
  "command.cmd.panel.label": "\u2699\uFE0F \u9762\u677F",
  "command.cmd.help.label": "\u2753 \u5E2E\u52A9",
  "command.cmd.log.label": "\u{1F4C4} \u5BFC\u51FA\u65E5\u5FD7",
  "command.cmd.group.label": "\u{1F465} \u65B0\u5EFA\u7FA4\u7EC4",
  "command.cmd.cancel.label": "\u23F9 \u505C\u6B62\u56DE\u590D",
  "command.cmd.cd.label": "\u{1F4C1} \u66F4\u6539\u76EE\u5F55",
  "command.cmd.repo.label": "\u{1F4DA} \u9009\u62E9\u9879\u76EE",
  "command.cmd.workspaces.label": "\u{1F5C2}\uFE0F \u9009\u62E9\u5DE5\u4F5C\u533A",
  "command.cmd.status.label": "\u{1F4CA} \u4F1A\u8BDD\u72B6\u6001",
  "command.cmd.feishuStatus.label": "\u{1F4E1} \u63D2\u4EF6\u72B6\u6001",
  "command.cmd.schedule.label": "\u23F0 \u63D0\u9192",
  "command.cmd.model.label": "\u{1F916} \u6A21\u578B",
  "command.cmd.mode.label": "\u{1F9E0} Agent \u6A21\u5F0F",
  "command.cmd.export.label": "\u{1F4E4} \u5BFC\u51FA\u4F1A\u8BDD",
  "command.cmd.sessions.label": "\u{1F5C2}\uFE0F \u4F1A\u8BDD\u7BA1\u7406",
  "command.cmd.resume.label": "\u21A9\uFE0F \u7EE7\u7EED\u4F1A\u8BDD",
  "command.cmd.clear.label": "\u2728 \u65B0\u5BF9\u8BDD",
  "command.cmd.new.label": "\u2795 \u65B0\u804A\u5929",
  "command.cmd.permission.label": "\u{1F510} \u6743\u9650",
  "command.cmd.compact.label": "\u{1F9F9} \u538B\u7F29",
  "command.cmd.plan.label": "\u{1F5FA}\uFE0F \u8BA1\u5212\u6A21\u5F0F",
  "command.cmd.goal.label": "\u{1F3AF} \u76EE\u6807",
  "command.cmd.feedback.label": "\u{1F4AC} \u53CD\u9988",
  // ── /help 渲染（命令的用户可见描述；注册表的 description 字段按设计保持英文）──
  "command.help.title": "dsh-feishu \u547D\u4EE4\uFF1A",
  "command.help.hint": "\u4E0D\u5E26\u53C2\u6570\u7684\u547D\u4EE4\u4F1A\u6253\u5F00\u9009\u62E9/\u8F93\u5165\u5361\u7247\uFF08\u4E0E\u9762\u677F\u6309\u94AE\u4E00\u81F4\uFF09\uFF1B\u5176\u4F59\u659C\u6760\u547D\u4EE4\u82E5\u5B58\u5728\u4E8E dsh \u6CE8\u518C\u8868\u4E2D\u5219\u900F\u4F20\u3002",
  "command.help.help": "\u5217\u51FA\u6240\u6709\u754C\u9762\u547D\u4EE4",
  "command.help.panel": "\u6253\u5F00\u63A7\u5236\u9762\u677F\u5361\u7247\uFF08\u6240\u6709\u547D\u4EE4\u4EE5\u6309\u94AE\u5F62\u5F0F\u5C55\u793A\uFF09",
  "command.help.log": "\u5C06 dsh-feishu \u65E5\u5FD7\u6587\u4EF6\u53D1\u9001\u5230\u6B64\u804A\u5929",
  "command.help.group": "\u521B\u5EFA\u5305\u542B\u4F60\u548C\u673A\u5668\u4EBA\u7684\u7FA4\u804A",
  "command.help.cancel": "\u505C\u6B62\u5F53\u524D\u56DE\u590D",
  "command.help.cd": "\u8BBE\u7F6E\u672C\u804A\u5929\u7684\u5DE5\u4F5C\u76EE\u5F55\uFF08\u4F1A\u8BDD\u5C06\u5728\u6B64\u91CD\u542F\uFF09",
  "command.help.repo": "\u9009\u62E9\u9879\u76EE\u76EE\u5F55\uFF08\u4E0D\u5E26\u53C2\u6570\u626B\u63CF\u9ED8\u8BA4\u6839\uFF1B/repo <\u8DEF\u5F84> \u626B\u63CF\u8BE5\u8DEF\u5F84\uFF09",
  "command.help.workspaces": "\u5217\u51FA\u5E76\u7BA1\u7406 DSH \u5DE5\u4F5C\u533A\uFF1B/workspaces <\u8DEF\u5F84> \u53EF\u76F4\u63A5\u6DFB\u52A0\u5E76\u5207\u6362",
  "command.help.status": "\u663E\u793A\u672C\u804A\u5929\u7684\u4F1A\u8BDD\u72B6\u6001",
  "command.help.feishuStatus": "\u663E\u793A\u754C\u9762\u8BCA\u65AD\u5361\u7247\uFF08\u8FDE\u63A5\u3001\u4F1A\u8BDD\u3001\u6D3B\u52A8\uFF09",
  "command.help.schedule": "\u5217\u51FA\u672C\u804A\u5929\u7684\u6D3B\u8DC3\u63D0\u9192",
  "command.help.model": "\u5207\u6362\u672C\u4F1A\u8BDD\u7684\u6A21\u578B\uFF08\u4E0D\u5E26\u53C2\u6570\u6253\u5F00\u9009\u62E9\u5668\uFF09\uFF1B/model <provider>/<model> \u76F4\u63A5\u5207\u6362",
  "command.help.mode": "\u9009\u62E9 Agent \u6A21\u5F0F\uFF08\u6807\u51C6\u3001Codex\u3001Claude Code \u6216\u81EA\u5B9A\u4E49\u9884\u8BBE\uFF09\uFF1B\u5207\u6362\u65F6\u4FDD\u7559\u65E7\u4F1A\u8BDD\u5E76\u5F00\u542F\u65B0\u4F1A\u8BDD",
  "command.help.export": "\u5C06\u672C\u804A\u5929\u7684\u4F1A\u8BDD\u65E5\u5FD7\u5BFC\u51FA\u4E3A\u6587\u4EF6",
  "command.help.sessions": "\u5217\u51FA\u5DF2\u4FDD\u5B58\u7684\u4F1A\u8BDD\u5E76\u5728\u6B64\u804A\u5929\u4E2D\u64CD\u4F5C",
  "command.help.resume": "\u7EE7\u7EED\u4E00\u4E2A\u5DF2\u4FDD\u5B58\u7684\u4F1A\u8BDD\uFF08\u4E0D\u5E26\u53C2\u6570\u6253\u5F00\u4F1A\u8BDD\u5217\u8868\u9009\u62E9\uFF09",
  "command.help.clear": "\u5F00\u59CB\u5168\u65B0\u7684\u5BF9\u8BDD\uFF08\u4E4B\u524D\u7684\u4F1A\u8BDD\u4FDD\u6301\u5DF2\u4FDD\u5B58\uFF09",
  "command.help.new": "\u5F00\u59CB\u65B0\u5BF9\u8BDD\uFF08/clear \u7684\u522B\u540D\uFF09",
  "command.help.goal": "\u8BBE\u7F6E\u6216\u67E5\u770B\u957F\u671F\u4EFB\u52A1\u7684\u76EE\u6807",
  "command.help.compact": "\u538B\u7F29\u8F83\u65E9\u7684\u5BF9\u8BDD\u5386\u53F2",
  "command.help.feedback": "\u53D1\u9001\u53CD\u9988",
  "command.help.permission": "\u5207\u6362\u6743\u9650\u9884\u8BBE \u2014\u2014 \u6C99\u7BB1\u6A21\u5F0F + \u5BA1\u6279\u7B56\u7565",
  "command.help.plan": "\u8FDB\u5165\u6216\u9000\u51FA\u8BA1\u5212\u6A21\u5F0F\uFF08\u4E0D\u5E26\u53C2\u6570\u5207\u6362\uFF1B/plan on|off \u663E\u5F0F\u8BBE\u7F6E\uFF09",
  // ── /status 文本报告（status 命令的文本输出）──────────────────────────
  "command.status.chat": "\u804A\u5929\uFF1A{id}",
  "command.status.session": "\u4F1A\u8BDD\uFF1A{id}",
  "command.status.sessionNone": "\uFF08\u8FD8\u6CA1\u6709\uFF09",
  "command.status.workspace": "\u5DE5\u4F5C\u533A\uFF1A{workspace}",
  "command.status.model": "\u6A21\u578B\uFF1A{model}",
  "command.status.mode": "Agent \u6A21\u5F0F\uFF1A{mode}",
  "command.status.unknown": "\uFF08\u672A\u9009\u62E9\uFF09",
  "command.status.agent": "\u4EE3\u7406\uFF1A{state}",
  "command.status.agentLive": "\u8FD0\u884C\u4E2D",
  "command.status.agentIdle": "\u7A7A\u95F2",
  "command.status.lastOutput": "\u6700\u540E\u8F93\u51FA\uFF1A{summary}",
  "command.status.lastOutputNone": "\uFF08\u65E0\uFF09",
  "command.status.lastOutputChars": "{count} \u5B57\u7B26",
  "command.status.mentionMode": "\u63D0\u53CA\u6A21\u5F0F\uFF1A{mode}",
  "command.status.mention.always": "\u603B\u662F",
  "command.status.mention.never": "\u4ECE\u4E0D",
  "command.status.mention.ambient": "\u73AF\u5883",
  "command.status.mention.topic": "\u8BDD\u9898",
  // ── /schedule 报告 ─────────────────────────────────────────────────────
  "command.schedule.title": "\u6D3B\u8DC3\u63D0\u9192\uFF1A",
  "command.schedule.rule.after": "{seconds} \u79D2\u540E",
  "command.schedule.rule.at": "\u4E8E {at}",
  "command.schedule.rule.every": "\u6BCF {seconds} \u79D2",
  "command.schedule.rule.daily": "\u6BCF\u5929 {time}\uFF08{timeZone}\uFF09",
  "command.schedule.rule.weekly": "\u6BCF\u5468 {weekdays} {time}\uFF08{timeZone}\uFF09",
  "command.schedule.rule.cron": "Cron {expression}\uFF08{timeZone}\uFF09",
  "command.schedule.weekday.1": "\u5468\u4E00",
  "command.schedule.weekday.2": "\u5468\u4E8C",
  "command.schedule.weekday.3": "\u5468\u4E09",
  "command.schedule.weekday.4": "\u5468\u56DB",
  "command.schedule.weekday.5": "\u5468\u4E94",
  "command.schedule.weekday.6": "\u5468\u516D",
  "command.schedule.weekday.7": "\u5468\u65E5",
  "command.schedule.state.scheduled": "\u5F85\u6267\u884C",
  "command.schedule.state.overdue": "\u5DF2\u5230\u671F",
  // ── Command / panel-action feedback ─────────────────────────────────────
  "command.result.stopped": "\u5DF2\u505C\u6B62\u3002",
  "command.info.newConversation": "\u5DF2\u5F00\u59CB\u65B0\u5BF9\u8BDD \u2014\u2014 \u4E4B\u524D\u7684\u4F1A\u8BDD\u4ECD\u4FDD\u7559\uFF1B\u53EF\u7528 /sessions \u7EE7\u7EED\u5B83\u3002",
  "command.info.noReminders": "\u6682\u65E0\u63D0\u9192 \u2014\u2014 \u8BA9\u4EE3\u7406\u521B\u5EFA\u4E00\u4E2A\uFF08\u5982\u201C5 \u5206\u949F\u540E\u63D0\u9192\u6211\u201D\uFF09\u3002",
  "command.error.noSessionStop": "\u6CA1\u6709\u6D3B\u8DC3\u4F1A\u8BDD\u53EF\u505C\u6B62\u3002",
  "command.error.noSession": "\u8FD8\u6CA1\u6709\u4F1A\u8BDD \u2014\u2014 \u8BF7\u5148\u53D1\u9001\u4E00\u6761\u6D88\u606F\u3002",
  "command.error.turnRunning": "\u6709\u56DE\u590D\u6B63\u5728\u8FD0\u884C \u2014\u2014 \u8BF7\u5148\u505C\u6B62\u5B83\u3002",
  "command.error.turnRunningShort": "\u26A0\uFE0F \u6709\u56DE\u590D\u6B63\u5728\u8FD0\u884C \u2014\u2014 \u8BF7\u5148\u505C\u6B62\u5B83\u3002",
  "command.error.nothingToClear": "\u65E0\u53EF\u6E05\u9664\u5185\u5BB9 \u2014\u2014 \u8BE5\u804A\u5929\u8FD8\u6CA1\u6709\u4F1A\u8BDD\u3002",
  "command.error.scheduleUnavailable": "\u65E0\u6CD5\u5217\u51FA\u63D0\u9192 \u2014\u2014 \u672A\u6302\u8F7D\u4F1A\u8BDD\u67E5\u8BE2\u670D\u52A1\u3002",
  "command.error.scheduleFallback": "\u65E0\u6CD5\u5217\u51FA\u63D0\u9192 \u2014\u2014 \u8BF7\u8BA9\u4EE3\u7406\u4EE3\u4E3A\u67E5\u8BE2\u63D0\u9192\u3002",
  "command.error.modelSelectionUnavailable": "\u65E0\u6A21\u578B\u9009\u62E9\u4FE1\u606F \u2014\u2014 \u672A\u6302\u8F7D agentDefaultModel \u670D\u52A1\u3002",
  "command.error.modelSwitchUnavailable": "\u65E0\u6CD5\u5207\u6362\u6A21\u578B \u2014\u2014 \u672A\u6302\u8F7D agentDefaultModel \u670D\u52A1\u3002",
  "command.error.exportNoSession": "\u5C1A\u65E0\u53EF\u5BFC\u51FA\u7684\u4F1A\u8BDD \u2014\u2014 \u8BF7\u5148\u53D1\u9001\u4E00\u6761\u6D88\u606F\u3002",
  "command.error.exportUnavailable": "\u65E0\u6CD5\u5BFC\u51FA\u4F1A\u8BDD \u2014\u2014 \u672A\u6302\u8F7D\u4F1A\u8BDD\u67E5\u8BE2\u670D\u52A1\u3002",
  "panel.action.renameUnavailable": "\u5F53\u524D\u90E8\u7F72\u4E0D\u652F\u6301\u91CD\u547D\u540D\u4F1A\u8BDD\u3002",
  "panel.action.sessionNotLoaded": "\u8BE5\u4F1A\u8BDD\u65E0\u6CD5\u52A0\u8F7D \u2014\u2014 \u8BF7\u5148\u7EE7\u7EED\u5B83\u518D\u91CD\u547D\u540D\u3002",
  "panel.action.invalidProjectPick": "\u65E0\u6548\u7684\u9879\u76EE\u9009\u62E9\u3002",
  "panel.action.permissionPickUnavailable": "\u65E0\u6CD5\u9009\u62E9\u6743\u9650\u9884\u8BBE \u2014\u2014 \u673A\u5668\u4EBA\u53EF\u80FD\u5DF2\u91CD\u542F\u3002\u8BF7\u91CD\u65B0\u53D1\u9001 /permission\u3002",
  "panel.action.modelPickUnavailable": "\u65E0\u6CD5\u9009\u62E9\u6A21\u578B \u2014\u2014 \u672A\u6302\u8F7D agentDefaultModel \u670D\u52A1\u3002",
  "panel.action.archiveUnavailable": "\u5F53\u524D\u90E8\u7F72\u4E0D\u652F\u6301\u5F52\u6863\u4F1A\u8BDD\u3002",
  "panel.action.sessionRenamed": "\u4F1A\u8BDD {sessionId} \u5DF2\u91CD\u547D\u540D\u3002",
  "panel.action.sessionArchived": "\u4F1A\u8BDD {sessionId} \u5DF2\u5F52\u6863\u3002",
  "panel.action.renameFailed": "\u91CD\u547D\u540D\u5931\u8D25\uFF1A{message}",
  "panel.action.archiveFailed": "\u5F52\u6863\u5931\u8D25\uFF1A{message}",
  "panel.action.workspaceRegistryUnavailable": "\u5F53\u524D\u90E8\u7F72\u6CA1\u6709\u53EF\u7528\u7684 DSH \u5DE5\u4F5C\u533A\u670D\u52A1\u3002",
  "panel.action.workspaceUnknown": "\u8BE5\u5DE5\u4F5C\u533A\u5DF2\u4E0D\u5B58\u5728\uFF0C\u8BF7\u5237\u65B0\u5217\u8868\u3002",
  "panel.action.workspaceNameRequired": "\u5DE5\u4F5C\u533A\u540D\u79F0\u4E0D\u80FD\u4E3A\u7A7A\u3002",
  "panel.action.workspaceNameConflict": "\u5DF2\u7ECF\u5B58\u5728\u540D\u4E3A\u201C{name}\u201D\u7684\u5DE5\u4F5C\u533A\u3002",
  "panel.action.workspaceAdded": "\u5DF2\u6DFB\u52A0\u5E76\u5207\u6362\u5230\u5DE5\u4F5C\u533A\u201C{name}\u201D\uFF1A{path}",
  "panel.action.workspaceSelected": "\u8BE5\u76EE\u5F55\u5DF2\u7ECF\u662F DSH \u5DE5\u4F5C\u533A\uFF0C\u73B0\u5DF2\u5207\u6362\u5230\u201C{name}\u201D\uFF1A{path}",
  "panel.action.workspaceRenamed": "\u5DE5\u4F5C\u533A\u5DF2\u91CD\u547D\u540D\u4E3A\u201C{name}\u201D\u3002",
  "panel.action.workspaceRemoved": "\u5DF2\u4ECE DSH \u79FB\u9664\u5DE5\u4F5C\u533A\u201C{name}\u201D\uFF1B\u76EE\u5F55\u548C\u4F1A\u8BDD\u6570\u636E\u5747\u672A\u5220\u9664\u3002",
  "panel.action.workspaceAddFailed": "\u6DFB\u52A0\u5DE5\u4F5C\u533A\u5931\u8D25\uFF1A{message}",
  "panel.action.workspaceRenameFailed": "\u91CD\u547D\u540D\u5DE5\u4F5C\u533A\u5931\u8D25\uFF1A{message}",
  "panel.action.workspaceRemoveFailed": "\u79FB\u9664\u5DE5\u4F5C\u533A\u5931\u8D25\uFF1A{message}",
  "panel.action.sessionForked": "\u5DF2\u5206\u53C9\u5E76\u5207\u6362\u5230\u65B0\u4F1A\u8BDD {sessionId}\u3002",
  "panel.action.sessionForkUnavailable": "\u5F53\u524D\u90E8\u7F72\u4E0D\u652F\u6301\u5206\u53C9\u4F1A\u8BDD\u3002",
  "panel.action.sessionForkFailed": "\u5206\u53C9\u4F1A\u8BDD\u5931\u8D25\uFF1A{message}",
  "panel.action.permissionSwitchFailed": "\u65E0\u6CD5\u5207\u6362\u5230\u9884\u8BBE {preset}\uFF1A{detail}",
  "panel.action.agentPresetUnavailable": "\u5F53\u524D\u90E8\u7F72\u6CA1\u6709\u53EF\u7528\u7684 Agent \u6A21\u5F0F\u670D\u52A1\u3002",
  "panel.action.agentPresetUnknown": "\u627E\u4E0D\u5230 Agent \u6A21\u5F0F\u201C{preset}\u201D\uFF0C\u8BF7\u5237\u65B0\u5217\u8868\u540E\u91CD\u8BD5\u3002",
  "panel.action.agentPresetBroken": "Agent \u6A21\u5F0F\u201C{preset}\u201D\u5F53\u524D\u4E0D\u53EF\u7528\uFF1A{detail}",
  "panel.action.agentPresetAlreadySelected": "\u5F53\u524D\u5DF2\u7ECF\u662F\u201C{preset}\u201D\u6A21\u5F0F\u3002",
  "panel.action.agentPresetSwitched": "\u5DF2\u5207\u6362\u5230\u201C{preset}\u201D\u6A21\u5F0F\u5E76\u5F00\u542F\u65B0\u4F1A\u8BDD\uFF1B\u539F\u4F1A\u8BDD\u4ECD\u4FDD\u7559\u5728\u4F1A\u8BDD\u5217\u8868\u4E2D\u3002",
  // ── 权限预设显示名（服务暴露的是原始 id）───────────────────────────────
  "preset.readOnly": "\u53EA\u8BFB",
  "preset.workspaceWrite": "\u5DE5\u4F5C\u533A\u53EF\u5199",
  "preset.dangerFullAccess": "\u5B8C\u5168\u8BBF\u95EE",
  "preset.custom": "\u81EA\u5B9A\u4E49",
  // ── Streaming controller feedback (stop/retry/copy/compact/reminder) ────
  "controller.info.nothingToRetry": "\u6CA1\u6709\u53EF\u91CD\u8BD5\u7684\u5185\u5BB9",
  "controller.info.nothingToRetryHint": "\u6CA1\u6709\u53EF\u91CD\u8BD5\u7684\u56DE\u590D \u2014\u2014 \u8BF7\u5148\u53D1\u9001\u4E00\u6761\u6D88\u606F\u3002",
  "controller.info.nothingToCopy": "\u6CA1\u6709\u53EF\u590D\u5236\u7684\u56DE\u7B54 \u2014\u2014 \u56DE\u7B54\u5C1A\u672A\u751F\u6210\u3002",
  "controller.error.noTurnToStop": "\u6CA1\u6709\u53EF\u505C\u6B62\u7684\u56DE\u590D \u2014\u2014 \u4E0A\u4E00\u6B21\u56DE\u590D\u5DF2\u7ECF\u7ED3\u675F\u3002",
  "controller.error.noSessionToStop": "\u6CA1\u6709\u53EF\u505C\u6B62\u7684\u4F1A\u8BDD \u2014\u2014 \u673A\u5668\u4EBA\u53EF\u80FD\u5DF2\u91CD\u542F\u3002\u8BF7\u53D1\u9001\u4E00\u6761\u6D88\u606F\u91CD\u65B0\u5F00\u59CB\u3002",
  "controller.error.turnRunning": "\u6709\u56DE\u590D\u6B63\u5728\u8FD0\u884C \u2014\u2014 \u8BF7\u5148\u505C\u6B62\u5B83\u3002",
  "controller.info.compacting": "\u{1F9F9} \u538B\u7F29\u4E2D\u2026",
  "controller.error.compactionFailed": "\u26A0\uFE0F \u538B\u7F29\u5931\u8D25\u3002",
  "controller.error.compactionFailedDetails": "\u26A0\uFE0F \u538B\u7F29\u5931\u8D25 \u2014\u2014 \u8BE6\u60C5\u89C1\u5361\u7247",
  "controller.reminder.title": "\u23F0 \u63D0\u9192",
  "controller.reminder.pluginNotification": "\u23F0 {plugin} \u901A\u77E5",
  "controller.error.logSendFailed": "\u26A0\uFE0F \u65E0\u6CD5\u53D1\u9001 dsh-feishu \u65E5\u5FD7\uFF08{message}\uFF09\u3002",
  // ── Approval card bodies + decision outcomes ────────────────────────────
  "card.approval.wantRunPlain": "**{tool}** \u60F3\u8981\u6267\u884C\u3002",
  "card.approval.wantRunReason": "**{tool}** \u60F3\u8981\u6267\u884C\uFF1A\n\n{reason}",
  "card.approval.outcome.allowedOnce": "\u2705 \u5DF2\u5141\u8BB8\u4E00\u6B21",
  "card.approval.outcome.rejected": "\u274C \u5DF2\u62D2\u7EDD",
  "card.approval.outcome.unavailable": "\u26A0\uFE0F \u4E0D\u53EF\u7528",
  "card.approval.outcome.cancelled": "\u23F9 \u5DF2\u53D6\u6D88",
  // ── Command / surface info feedback ─────────────────────────────────────
  "command.info.exportedEvents": "\u5DF2\u5BFC\u51FA {count} \u6761\u4E8B\u4EF6\u5230 {file}\u3002",
  "command.info.logSent": "\u5DF2\u53D1\u9001 dsh-feishu \u65E5\u5FD7\uFF08{count} \u5B57\u8282\uFF09\u3002",
  "command.info.groupCreated": "\u7FA4\u7EC4\u5DF2\u521B\u5EFA\uFF1A{name}\uFF08{chatId}\uFF09",
  "command.info.modelSet": "\u6A21\u578B\u5DF2\u8BBE\u4E3A {selection}\uFF08\u5F53\u524D\u4F1A\u8BDD + \u9ED8\u8BA4\u503C\uFF09\u3002",
  "command.info.permissionSwitched": "\u6743\u9650\u9884\u8BBE\u5DF2\u5207\u6362\u4E3A {preset}\u3002",
  "command.info.cwdSetRestart": "\u5DE5\u4F5C\u76EE\u5F55\u5DF2\u8BBE\u4E3A {path}\uFF08\u4E0B\u4E00\u6761\u6D88\u606F\u5C06\u91CD\u542F\u4F1A\u8BDD\uFF09\u3002",
  "command.info.workspaceFavorited": "\u5DF2\u6536\u85CF\u5DE5\u4F5C\u533A\uFF1A{path}",
  "command.info.workspaceUnfavorited": "\u5DF2\u53D6\u6D88\u6536\u85CF\u5DE5\u4F5C\u533A\uFF1A{path}",
  "command.info.planOn": "\u8BA1\u5212\u6A21\u5F0F\u5DF2\u5F00\u542F\u3002\u4F7F\u7528 /plan off \u5173\u95ED\u3002",
  "command.info.planOff": "\u8BA1\u5212\u6A21\u5F0F\u5DF2\u5173\u95ED\u3002",
  "command.info.planEnterNextStep": "\u6B63\u5728\u8FDB\u5165\u8BA1\u5212\u6A21\u5F0F\uFF08\u4E0B\u4E00\u6B65\u751F\u6548\uFF09\u3002\u4F7F\u7528 /plan off \u5173\u95ED\u3002",
  "command.info.planLeaveNextStep": "\u6B63\u5728\u9000\u51FA\u8BA1\u5212\u6A21\u5F0F\uFF08\u4E0B\u4E00\u6B65\u751F\u6548\uFF09\u3002",
  "command.info.planAlreadyActive": "\u8BA1\u5212\u6A21\u5F0F\u5DF2\u7ECF\u5F00\u542F\u3002",
  "command.info.planAlreadyInactive": "\u8BA1\u5212\u6A21\u5F0F\u5DF2\u7ECF\u5173\u95ED\u3002",
  "command.info.planEntryCancelled": "\u5DF2\u53D6\u6D88\u8FDB\u5165\u8BA1\u5212\u6A21\u5F0F\u3002",
  "command.info.modelLine": "\u6A21\u578B\uFF1A{selection}{effort}",
  "resume.error.failed": "\u65E0\u6CD5\u6062\u590D\u4F1A\u8BDD {sessionId}\uFF1A{detail}",
  "panel.operation.failed": "\u64CD\u4F5C\u5931\u8D25\uFF1A{detail}",
  "tool.title.search": "\u641C\u7D22",
  "tool.title.read": "\u8BFB\u53D6",
  "tool.title.bash": "\u547D\u4EE4\u884C",
  "tool.title.write": "\u5199\u5165",
  "tool.title.edit": "\u7F16\u8F91",
  "tool.title.code": "\u8FD0\u884C\u4EE3\u7801",
  "tool.title.other": "\u5DE5\u5177\u8C03\u7528",
  "tool.title.inspect": "\u68C0\u67E5",
  "tool.title.runCordis": "\u8FD0\u884C Cordis \u63D2\u4EF6",
  "tool.title.stopCordis": "\u505C\u6B62 Cordis \u63D2\u4EF6",
  "tool.title.removeCordis": "\u79FB\u9664 Cordis \u63D2\u4EF6",
  "tool.title.pwsh": "PowerShell",
  "tool.title.readJob": "\u8BFB\u53D6\u540E\u53F0\u4EFB\u52A1",
  "tool.title.listJobs": "\u5217\u51FA\u540E\u53F0\u4EFB\u52A1",
  "tool.title.killJob": "\u7EC8\u6B62\u540E\u53F0\u4EFB\u52A1",
  "outbound.sendingFile": "\u6B63\u5728\u53D1\u9001 {name}\uFF1A",
  "outbound.sent": "\u5DF2\u5C06\u6587\u4EF6\u53D1\u9001\u5230\u98DE\u4E66\u804A\u5929\u3002",
  "outbound.sentNamed": "\u5DF2\u5C06 {name} \u53D1\u9001\u5230\u98DE\u4E66\u804A\u5929\u3002",
  "outbound.producedSendFailed": "\u26A0\uFE0F \u65E0\u6CD5\u53D1\u9001\u4EA7\u51FA\u6587\u4EF6 `{path}`\uFF08{message}\uFF09\u3002",
  "config.credentialsMissing": "dsh-feishu \u5C1A\u672A\u914D\u7F6E\uFF0C\u8BF7\u8BBE\u7F6E FEISHU_APP_ID \u548C FEISHU_APP_SECRET\u3002",
  "command.error.cmdUnavailableDeployment": "/{name} \u5728\u5F53\u524D\u90E8\u7F72\u4E0A\u4E0D\u53EF\u7528\u3002",
  "command.error.cmdUnavailableRegistry": "/{name} \u4E0D\u53EF\u7528 \u2014\u2014 \u672A\u6302\u8F7D dsh \u547D\u4EE4\u6CE8\u518C\u8868\u3002",
  "command.error.exportFailed": "\u4F1A\u8BDD\u5BFC\u51FA\u5931\u8D25\uFF1A{detail}",
  "command.error.groupCreateFailed": "\u7FA4\u7EC4\u521B\u5EFA\u5931\u8D25\uFF1A{detail}",
  "command.error.logSendFailedDetail": "\u65E0\u6CD5\u53D1\u9001 dsh-feishu \u65E5\u5FD7\uFF1A{detail}",
  "command.error.logExportDisabled": "\u65E5\u5FD7\u5BFC\u51FA\u5DF2\u7981\u7528\uFF1B\u8BF7\u5148\u914D\u7F6E\u5141\u8BB8\u7684\u4F1A\u8BDD/\u7528\u6237\uFF0C\u6216\u663E\u5F0F\u542F\u7528 allowLogExport\u3002",
  "resume.error.sessionBusy": "\u4F1A\u8BDD {sessionId} \u5DF2\u5728\u8BE5\u804A\u5929\u4E2D\u6FC0\u6D3B\u3002",
  "resume.error.sessionTurnRunning": "\u4F1A\u8BDD {sessionId} \u6709\u56DE\u590D\u6B63\u5728\u8FD0\u884C \u2014\u2014 \u8BF7\u5148\u5728\u5176\u804A\u5929\u4E2D\u505C\u6B62\u3002",
  "resume.error.sessionUnavailable": "\u5F53\u524D\u98DE\u4E66\u804A\u5929\u65E0\u6743\u8BBF\u95EE\u8FD9\u4E2A\u4F1A\u8BDD\u3002",
  "resume.error.sessionInAnotherChat": "\u8FD9\u4E2A\u4F1A\u8BDD\u5DF2\u7ECF\u8FDE\u63A5\u5230\u53E6\u4E00\u4E2A\u98DE\u4E66\u804A\u5929\u3002",
  // ── /status display placeholders ────────────────────────────────────────
  "status.none": "\uFF08\u65E0\uFF09",
  "status.notConfigured": "\uFF08\u672A\u914D\u7F6E\uFF09",
  "status.noPrompt": "\uFF08\u65E0\u76EE\u6807\uFF09",
  "status.effortSuffix": " \xB7 \u63A8\u7406\u529B\u5EA6 {effort}",
  // ── Result card chrome ──────────────────────────────────────────────────
  "result.doneTitle": "\u2705 \u5B8C\u6210",
  "result.failedTitle": "\u26A0\uFE0F \u64CD\u4F5C\u5931\u8D25",
  // ── Gates + inbound notices (bridge) ────────────────────────────────────
  "gate.workingDirRequired": "\u26A0\uFE0F \u5C1A\u672A\u9009\u62E9\u5DE5\u4F5C\u76EE\u5F55 \u2014\u2014 \u5728\u9009\u62E9\u4E4B\u524D DSH \u4E0D\u4F1A\u5728\u8FD9\u91CC\u5F00\u5DE5\u3002\u53D1\u9001 /repo \u9009\u62E9\u9879\u76EE\uFF0C\u6216\u53D1\u9001 /cd <\u8DEF\u5F84> \u8BBE\u7F6E\u76EE\u5F55\u3002",
  "resume.success": "\u5DF2\u7EE7\u7EED\u4F1A\u8BDD {sessionId} \u2014\u2014 \u53D1\u9001\u4E00\u6761\u6D88\u606F\u5373\u53EF\u7EE7\u7EED\u3002",
  "resume.noCwdHint": " \u8BE5\u804A\u5929\u8FD8\u6CA1\u6709\u5DE5\u4F5C\u76EE\u5F55 \u2014\u2014 \u8BF7\u5728\u53D1\u9001\u6D88\u606F\u524D\u7528 /repo \u6216 /cd \u9009\u62E9\u3002",
  "inbound.unsupportedType": "\u26A0\uFE0F \u6211\u8FD8\u4E0D\u80FD\u5904\u7406 `{type}` \u7C7B\u578B\u7684\u6D88\u606F\u3002",
  "inbound.unavailableUploadScope": " \u2014\u2014 \u98DE\u4E66\u5E94\u7528\u9700\u8981 im:resource:upload \u6743\u9650\u8303\u56F4\uFF08\u5F00\u53D1\u8005\u63A7\u5236\u53F0 \u2192 \u6743\u9650\uFF09\u3002",
  "inbound.folderNote": " API \u65E0\u6CD5\u4E0B\u8F7D\u6587\u4EF6\u5939\u5185\u5BB9 \u2014\u2014 \u8BF7\u6539\u4E3A\u9010\u4E2A\u53D1\u9001\u6587\u4EF6\u6216\u6253\u5305\u6210 zip \u5F52\u6863\u3002",
  "inbound.pendingLimit": "\u6700\u591A\u53EF\u6709 {limit} \u4E2A\u6587\u4EF6\u7B49\u5F85\u6307\u793A\u3002\u672C\u6B21\u6709 {dropped} \u4E2A\u6587\u4EF6\u672A\u4E0B\u8F7D\uFF1B\u8BF7\u5148\u53D1\u9001\u5904\u7406\u6307\u793A\uFF0C\u518D\u91CD\u65B0\u53D1\u9001\u8FD9\u4E9B\u6587\u4EF6\u3002",
  "command.unknown": "\u672A\u77E5\u547D\u4EE4 {line} \u2014\u2014 \u53D1\u9001 /help \u67E5\u770B\u547D\u4EE4\u5217\u8868\u3002",
  "queue.alreadyConsumed": "\u26A0\uFE0F \u90A3\u6761\u6392\u961F\u7684\u6D88\u606F\u5DF2\u88AB\u5904\u7406\u3002",
  "queue.full": "\u26A0\uFE0F \u5F53\u524D\u804A\u5929\u5DF2\u6709 {limit} \u6761\u6D88\u606F\u7B49\u5F85\u5904\u7406\u3002\u8BF7\u7B49\u5F85\u4E00\u6761\u5B8C\u6210\u6216\u79FB\u9664\u6392\u961F\u6D88\u606F\u540E\u518D\u8BD5\u3002",
  // ── Turn errors (streaming) ─────────────────────────────────────────────
  "error.turnFailed": "\u26A0\uFE0F \u56DE\u590D\u5931\u8D25\uFF1A{error}",
  "error.unknown": "\u672A\u77E5\u9519\u8BEF",
  "error.unspecified": "\u8BE5\u6B21\u56DE\u590D\u56E0\u672A\u6307\u660E\u7684\u9519\u8BEF\u800C\u5931\u8D25\u3002"
};

// src/i18n/index.js
var CATALOGS = {
  "en-US": enMessages,
  "zh-CN": zhMessages
};
function interpolate(value, params) {
  return value.replace(/\{(\w+)\}/g, (token, name3) => name3 in params ? String(params[name3]) : token);
}
function createTranslator(locale) {
  const catalog = CATALOGS[locale];
  if (catalog === void 0) {
    throw new Error(`i18n: no message catalog for locale "${locale}"`);
  }
  return (key, params) => {
    const value = catalog[key];
    if (value === void 0) {
      throw new Error(`i18n: unknown message key "${key}" (locale ${locale})`);
    }
    return params === void 0 ? value : interpolate(value, params);
  };
}
function isLocale(value) {
  return typeof value === "string" && value in CATALOGS;
}
var active = createTranslator("en-US");
function setActiveLocale(locale) {
  active = createTranslator(locale);
}
function t(key, params) {
  return active(key, params);
}
var PERMISSION_PRESET_KEYS = {
  "read-only": "preset.readOnly",
  "workspace-write": "preset.workspaceWrite",
  "danger-full-access": "preset.dangerFullAccess",
  custom: "preset.custom"
};
function permissionPresetLabel(name3) {
  const key = PERMISSION_PRESET_KEYS[name3];
  return key === void 0 ? name3 : t(key);
}

// src/cards/markdown.js
import MarkdownIt from "markdown-it";
var md = new MarkdownIt({ html: false, linkify: false, breaks: false });
var markdownCache = /* @__PURE__ */ new Map();
var MARKDOWN_CACHE_LIMIT = 32;
function markdownToElements(input) {
  const cached = markdownCache.get(input);
  if (cached !== void 0) {
    markdownCache.delete(input);
    markdownCache.set(input, cached);
    return cached.slice();
  }
  const result = markdownToElementsUncached(input);
  markdownCache.set(input, result);
  while (markdownCache.size > MARKDOWN_CACHE_LIMIT) {
    const oldest = markdownCache.keys().next().value;
    if (oldest === void 0)
      break;
    markdownCache.delete(oldest);
  }
  return result.slice();
}
function buildTableFromTokens(tokens) {
  const headerCells = [];
  const bodyRows = [];
  let inHead = false;
  let inBody = false;
  let currentRow = null;
  let inCell = false;
  for (const token of tokens) {
    switch (token.type) {
      case "thead_open":
        inHead = true;
        break;
      case "thead_close":
        inHead = false;
        break;
      case "tbody_open":
        inBody = true;
        break;
      case "tbody_close":
        inBody = false;
        break;
      case "tr_open":
        currentRow = [];
        break;
      case "tr_close":
        if (inBody && currentRow !== null)
          bodyRows.push(currentRow);
        currentRow = null;
        break;
      case "th_open":
      case "td_open":
        inCell = true;
        break;
      case "th_close":
      case "td_close":
        inCell = false;
        break;
      case "inline":
        if (inCell && currentRow !== null) {
          if (inHead)
            headerCells.push(token.content);
          else
            currentRow.push(token.content);
        }
        break;
      default:
        break;
    }
  }
  if (headerCells.length === 0)
    return void 0;
  const columns = headerCells.map((header, index) => ({
    name: `c${index}`,
    display_name: header || " ",
    data_type: "lark_md",
    width: "auto"
  }));
  const rows = bodyRows.map((row) => {
    const record = {};
    for (let i = 0; i < headerCells.length; i += 1) {
      record[`c${i}`] = row[i] ?? "";
    }
    return record;
  });
  return {
    tag: "table",
    page_size: Math.min(10, Math.max(1, rows.length || 1)),
    row_height: "low",
    header_style: {
      text_align: "left",
      text_size: "normal",
      background_style: "grey",
      text_color: "default",
      bold: true,
      lines: 1
    },
    columns,
    rows
  };
}
function fencedTableSource(lines, map) {
  return `\`\`\`
${sliceLines(lines, map).trim()}
\`\`\``;
}
function findMatchingClose(tokens, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === void 0)
      break;
    if (token.type.endsWith("_open"))
      depth += 1;
    else if (token.type.endsWith("_close")) {
      depth -= 1;
      if (depth === 0)
        return i;
    }
  }
  return openIndex;
}
function sliceLines(lines, map) {
  return lines.slice(map[0], map[1]).join("\n");
}
var MAX_CARD_TABLES = 5;
function markdownToElementsUncached(input) {
  if (input === "")
    return [];
  const tokens = md.parse(input, {});
  const lines = input.split("\n");
  const elements = [];
  const buf = [];
  let tableCount = 0;
  const flushBuf = () => {
    const text = buf.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text !== "")
      elements.push({ tag: "markdown", content: text });
    buf.length = 0;
  };
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === void 0)
      break;
    if (token.level !== 0) {
      i += 1;
      continue;
    }
    if (token.type === "heading_open") {
      const inline = tokens[i + 1];
      const text = (inline?.content ?? "").replace(/^#{1,6}\s+/, "").trim();
      if (text !== "")
        buf.push(`**${text}**`);
      i += 3;
      continue;
    }
    if (token.type === "fence" || token.type === "code_block") {
      const fence = token.markup || "```";
      const info = (token.info ?? "").trim();
      const content = token.content.replace(/\n+$/, "");
      buf.push(`${fence}${info}
${content}
${fence}`);
      i += 1;
      continue;
    }
    if (token.type === "hr") {
      flushBuf();
      elements.push({ tag: "hr" });
      i += 1;
      continue;
    }
    if (token.type === "table_open") {
      flushBuf();
      const close = findMatchingClose(tokens, i);
      const table = buildTableFromTokens(tokens.slice(i, close + 1));
      if (table !== void 0) {
        if (tableCount < MAX_CARD_TABLES) {
          tableCount += 1;
          elements.push(table);
        } else if (token.map !== null) {
          buf.push(fencedTableSource(lines, token.map));
          flushBuf();
        }
      }
      i = close + 1;
      continue;
    }
    if (token.type === "html_block") {
      if (token.map !== null)
        buf.push(sliceLines(lines, token.map));
      i += 1;
      continue;
    }
    if (token.type.endsWith("_open") && token.map !== null) {
      buf.push(sliceLines(lines, token.map));
      i = findMatchingClose(tokens, i) + 1;
      continue;
    }
    i += 1;
  }
  flushBuf();
  return elements;
}

// src/cards/tool-summary.js
var VARIANT_TITLES = {
  search: "tool.title.search",
  read: "tool.title.read",
  bash: "tool.title.bash",
  write: "tool.title.write",
  edit: "tool.title.edit",
  code: "tool.title.code",
  others: "tool.title.other"
};
var TOOL_VARIANTS = {
  bash: "bash",
  pwsh: "bash",
  read: "read",
  web_fetch: "read",
  web_search: "search",
  grep: "search",
  glob: "search",
  write: "write",
  edit: "edit",
  run_code: "code",
  cordis_package_inspect: "read",
  cordis_runtime_inspect: "read",
  cordis_run: "others",
  cordis_stop: "others",
  cordis_undefine: "others",
  // Background-job tools (DSH web presentCall classifies them as read
  // rows: `Read output from background job <id>` / `Kill background job
  // <id>` with the job id as the summary).
  job_output: "read",
  job_list: "read",
  job_kill: "read"
};
var TOOL_TITLES = {
  cordis_package_inspect: "tool.title.inspect",
  cordis_runtime_inspect: "tool.title.inspect",
  cordis_run: "tool.title.runCordis",
  cordis_stop: "tool.title.stopCordis",
  cordis_undefine: "tool.title.removeCordis",
  pwsh: "tool.title.pwsh",
  job_output: "tool.title.readJob",
  job_list: "tool.title.listJobs",
  job_kill: "tool.title.killJob"
};
var SUMMARY_KEYS = {
  bash: ["description", "command"],
  read: ["path", "file_path", "url", "job_id"],
  search: ["query", "pattern", "url"],
  write: ["path", "file_path"],
  edit: ["path", "file_path"],
  code: ["description"],
  others: []
};
function classifyTool(toolName) {
  return TOOL_VARIANTS[toolName] ?? "others";
}
function toolRowTitle(toolName) {
  return t(TOOL_TITLES[toolName] ?? VARIANT_TITLES[classifyTool(toolName)]);
}
function firstLine(text) {
  const nl = text.indexOf("\n");
  return nl === -1 ? text : text.slice(0, nl);
}
function parseArgs(argsRaw) {
  try {
    const parsed = JSON.parse(argsRaw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed;
    }
  } catch {
  }
  return void 0;
}
function pickString(args, keys) {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value !== "")
      return value;
  }
  return void 0;
}
function relativizeToCwd(text, cwd) {
  if (cwd === void 0 || cwd === "")
    return text;
  const root = cwd.replace(/[/\\]+$/, "");
  if (text.startsWith(`${root}/`) || text.startsWith(`${root}\\`))
    return text.slice(root.length + 1);
  return text;
}
function toolRowSummary(toolName, argsRaw, cwd) {
  const variant = classifyTool(toolName);
  const parsed = parseArgs(argsRaw);
  let base;
  if (parsed === void 0) {
    base = firstLine(argsRaw);
  } else {
    const picked = pickString(parsed, SUMMARY_KEYS[variant]);
    if (picked !== void 0) {
      base = firstLine(picked);
    } else {
      const firstString = Object.values(parsed).find((value) => typeof value === "string" && value !== "");
      base = typeof firstString === "string" ? firstLine(firstString) : firstLine(argsRaw);
    }
  }
  const rel = relativizeToCwd(base, cwd);
  if (variant === "others" && toolName !== "") {
    const title = TOOL_TITLES[toolName];
    return title === void 0 ? `${toolName} \xB7 ${rel}` : rel;
  }
  return rel;
}

// src/cards/render.js
var STATUS_TEMPLATE = {
  // wathet is Lark's soft default blue — prettier than the flat `blue`
  // while staying "in progress"; the terminal colors stay semantic.
  working: "wathet",
  done: "green",
  error: "red",
  stopped: "orange"
};
var MAX_CARD_CHARS = 6e4;
var MAX_CARD_BYTES = 9e4;
var MAX_CARD_ROWS = 40;
var MAX_PRODUCED_FILES = 20;
var REPO_PAGE_SIZE = 8;
var REPO_SELECT_MAX_OPTIONS = 50;
function repoRelativePath(project, roots) {
  let best;
  for (const root of roots) {
    const normalized = root.replace(/[/\\]+$/, "");
    if (project.path === normalized || project.path.startsWith(`${normalized}/`)) {
      if (best === void 0 || normalized.length > best.length) {
        best = normalized;
      }
    }
  }
  if (best === void 0)
    return project.path;
  const rel = project.path.slice(best.length).replace(/^[/\\]+/, "");
  return rel === "" ? project.path : rel;
}
function repoOptionLabel(project, roots) {
  const rel = repoRelativePath(project, roots);
  return `${rel} (${project.branch})${project.type === "worktree" ? " [worktree]" : ""}`;
}
function buildRepoPickerCard(projects, roots, page = 0) {
  const elements = [
    {
      tag: "markdown",
      content: t("card.repo.pickerIntro")
    },
    { tag: "hr" }
  ];
  if (projects.length > 0 && projects.length <= REPO_SELECT_MAX_OPTIONS) {
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "select_static",
          placeholder: { tag: "plain_text", content: t("card.repo.placeholder") },
          options: projects.map((project, index) => ({
            text: {
              tag: "plain_text",
              content: `${index + 1}. ${repoOptionLabel(project, roots)}`
            },
            value: project.path
          })),
          value: { kind: "repo-pick" }
        }
      ]
    });
  } else if (projects.length > REPO_SELECT_MAX_OPTIONS) {
    const start = page * REPO_PAGE_SIZE;
    const pageProjects = projects.slice(start, start + REPO_PAGE_SIZE);
    const buttons = pageProjects.map((project, index) => ({
      tag: "button",
      text: {
        tag: "plain_text",
        content: `${start + index + 1}. ${repoOptionLabel(project, roots)}`
      },
      value: { kind: "repo-pick", path: project.path }
    }));
    if (buttons.length > 0) {
      elements.push({ tag: "action", actions: buttons });
    }
    const hasPrev = page > 0;
    const hasNext = start + pageProjects.length < projects.length;
    if (hasPrev || hasNext) {
      const nav = [];
      if (hasPrev)
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.prev") },
          value: { kind: "repo-page", page: String(page - 1) }
        });
      if (hasNext)
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.next") },
          value: { kind: "repo-page", page: String(page + 1) }
        });
      elements.push({ tag: "action", actions: nav });
    }
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("card.repo.title") }, template: "wathet" },
    elements
  };
}
function workspaceRelativePath(workspace, roots = [workspace.root]) {
  let best;
  for (const root of roots) {
    const normalized = root.replace(/[/\\]+$/, "");
    const pathKey3 = workspace.path.replaceAll("\\", "/");
    const rootKey = normalized.replaceAll("\\", "/");
    if (pathKey3 === rootKey || pathKey3.startsWith(`${rootKey}/`)) {
      if (best === void 0 || normalized.length > best.length) {
        best = normalized;
      }
    }
  }
  if (best === void 0)
    return workspace.path;
  const rel = workspace.path.slice(best.length).replace(/^[/\\]+/, "");
  return rel === "" ? workspace.path : rel;
}
function workspaceOptionLabel(workspace, roots, currentCwd) {
  if (workspace.registered) {
    const state = workspace.status === "missing-dir" ? " \u26A0" : "";
    const current = currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase() ? " \u2713" : "";
    return `${workspace.name} \xB7 ${workspace.path}${state}${current}`;
  }
  const rel = workspaceRelativePath(workspace, roots);
  const isNested = rel !== workspace.name && rel !== workspace.path;
  const label = isNested ? `${workspace.name} (${rel})` : rel;
  const isCurrent = currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase();
  return isCurrent ? `${label} \u2713` : label;
}
function buildWorkspacePickerCard(workspaces, currentCwd, roots, page = 0, options = {}) {
  const query = options.query?.trim() ?? "";
  const normalizedQuery = query.toLocaleLowerCase();
  const visibleWorkspaces = normalizedQuery === "" ? workspaces : workspaces.filter((workspace) => workspace.name.toLocaleLowerCase().includes(normalizedQuery) || workspace.path.toLocaleLowerCase().includes(normalizedQuery));
  const pathKey3 = (path) => process.platform === "win32" ? path.toLowerCase() : path;
  const byPath = new Map(workspaces.map((workspace) => [pathKey3(workspace.path), workspace]));
  const favoritePaths = options.favoritePaths ?? [];
  const recentPaths = options.recentPaths ?? [];
  const quickButtons = (paths, kind) => paths.map((path) => byPath.get(pathKey3(path))).filter((workspace) => workspace !== void 0).slice(0, 5).map((workspace) => ({
    tag: "button",
    text: { tag: "plain_text", content: `${kind === "favorite" ? "\u2605 " : ""}${workspace.name || basename(workspace.path)}` },
    value: { kind: "workspace-pick", path: workspace.path }
  }));
  const elements = [
    {
      tag: "markdown",
      content: workspaces.some((workspace) => workspace.registered) ? t("card.workspace.registryIntro") : t("card.workspace.pickerIntro")
    }
  ];
  if (currentCwd !== void 0) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: t("card.workspace.current", { path: currentCwd }) }]
    });
  }
  const favoriteButtons = query === "" ? quickButtons(favoritePaths, "favorite") : [];
  if (favoriteButtons.length > 0) {
    elements.push({ tag: "markdown", content: t("card.workspace.favorites") });
    elements.push({ tag: "action", actions: favoriteButtons });
  }
  const favoriteKeys = new Set(favoritePaths.map(pathKey3));
  const recentButtons = query === "" ? quickButtons(recentPaths.filter((path) => !favoriteKeys.has(pathKey3(path))), "recent") : [];
  if (recentButtons.length > 0) {
    elements.push({ tag: "markdown", content: t("card.workspace.recent") });
    elements.push({ tag: "action", actions: recentButtons });
  }
  const utilityActions = [
    {
      tag: "button",
      text: { tag: "plain_text", content: t("card.workspace.add") },
      type: "primary",
      value: actionValue({ kind: "workspace-add" })
    },
    {
      tag: "button",
      text: { tag: "plain_text", content: t("card.workspace.find") },
      value: actionValue({ kind: "workspace-find" })
    },
    {
      tag: "button",
      text: { tag: "plain_text", content: t("card.workspace.otherPath") },
      value: actionValue({ kind: "command", name: "cd" })
    }
  ];
  if (currentCwd !== void 0) {
    utilityActions.push({
      tag: "button",
      text: {
        tag: "plain_text",
        content: favoritePaths.some((path) => pathKey3(path) === pathKey3(currentCwd)) ? t("card.workspace.unfavoriteCurrent") : t("card.workspace.favoriteCurrent")
      },
      value: actionValue({ kind: "workspace-favorite-toggle", path: currentCwd })
    });
  }
  elements.push({ tag: "action", actions: utilityActions }, { tag: "hr" });
  if (visibleWorkspaces.length === 0) {
    elements.push({
      tag: "note",
      elements: [{
        tag: "plain_text",
        content: query === "" ? t("card.workspace.none") : t("card.workspace.noMatch", { query })
      }]
    });
  } else if (visibleWorkspaces.length <= REPO_SELECT_MAX_OPTIONS) {
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "select_static",
          placeholder: { tag: "plain_text", content: t("card.workspace.placeholder") },
          options: visibleWorkspaces.map((workspace, index) => ({
            text: {
              tag: "plain_text",
              content: `${index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`
            },
            value: workspace.path
          })),
          value: { kind: "workspace-pick" }
        }
      ]
    });
  } else {
    const start = page * REPO_PAGE_SIZE;
    const pageWorkspaces = visibleWorkspaces.slice(start, start + REPO_PAGE_SIZE);
    const buttons = pageWorkspaces.map((workspace, index) => ({
      tag: "button",
      text: {
        tag: "plain_text",
        content: `${start + index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`
      },
      value: { kind: "workspace-pick", path: workspace.path }
    }));
    if (buttons.length > 0) {
      elements.push({ tag: "action", actions: buttons });
    }
    const hasPrev = page > 0;
    const hasNext = start + pageWorkspaces.length < visibleWorkspaces.length;
    if (hasPrev || hasNext) {
      const nav = [];
      if (hasPrev)
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.prev") },
          value: { kind: "workspace-page", page: String(page - 1) }
        });
      if (hasNext)
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.next") },
          value: { kind: "workspace-page", page: String(page + 1) }
        });
      elements.push({ tag: "action", actions: nav });
    }
  }
  const registered = visibleWorkspaces.filter((workspace) => workspace.registered && workspace.workspaceId !== void 0);
  if (registered.length > 0) {
    elements.push({ tag: "hr" }, {
      tag: "action",
      actions: [
        {
          tag: "select_static",
          placeholder: { tag: "plain_text", content: t("card.workspace.managePlaceholder") },
          options: registered.slice(0, REPO_SELECT_MAX_OPTIONS).map((workspace) => ({
            text: { tag: "plain_text", content: workspace.name },
            value: workspace.workspaceId
          })),
          value: { kind: "workspace-inspect" }
        }
      ]
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("card.workspace.title") }, template: "wathet" },
    elements
  };
}
function buildWorkspaceDetailCard(workspace, currentCwd) {
  if (workspace === void 0) {
    return {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: t("card.workspace.detailTitle") }, template: "wathet" },
      elements: [{ tag: "markdown", content: t("card.workspace.unknown") }]
    };
  }
  const isCurrent = currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase();
  const status = workspace.status === "missing-dir" ? t("card.workspace.statusMissing") : t("card.workspace.statusOk");
  const actions = [];
  if (!isCurrent && workspace.status !== "missing-dir") {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.workspace.switch") },
      type: "primary",
      value: actionValue({ kind: "workspace-pick", path: workspace.path })
    });
  }
  actions.push({
    tag: "button",
    text: { tag: "plain_text", content: t("card.workspace.rename") },
    value: actionValue({ kind: "workspace-rename", workspaceId: workspace.workspaceId })
  }, {
    tag: "button",
    text: { tag: "plain_text", content: t("card.workspace.remove") },
    value: actionValue({ kind: "workspace-remove", workspaceId: workspace.workspaceId })
  });
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("card.workspace.detailTitle") }, template: "wathet" },
    elements: [
      {
        tag: "markdown",
        content: [
          `**${stripAngleBrackets(workspace.name)}**${isCurrent ? ` \xB7 ${t("card.workspace.currentMark")}` : ""}`,
          `\`${workspace.path}\``,
          t("card.workspace.sessionCount", { count: workspace.sessionCount ?? 0 }),
          status
        ].join("\n")
      },
      { tag: "hr" },
      { tag: "action", actions }
    ]
  };
}
function actionValue(action) {
  const value = {};
  for (const [key, entry] of Object.entries(action)) {
    if (entry !== void 0)
      value[key] = String(entry);
  }
  return value;
}
function statusButtonRows(status, hasRows, collapsed) {
  const actions = [];
  if (status === "working") {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.button.stopTurn") },
      type: "danger",
      value: actionValue({ kind: "stop" })
    });
  } else {
    if (status === "done") {
      actions.push({
        tag: "button",
        text: { tag: "plain_text", content: t("card.button.copy") },
        value: actionValue({ kind: "copy" })
      });
    }
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.button.retry") },
      value: actionValue({ kind: "retry" })
    });
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.button.panel") },
      value: actionValue({ kind: "panel" })
    });
  }
  const rows = [{ tag: "action", actions }];
  if (hasRows) {
    rows.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: {
            tag: "plain_text",
            content: collapsed ? t("card.button.expand") : t("card.button.collapse")
          },
          type: "default",
          value: actionValue({ kind: "toggle-rows" })
        }
      ]
    });
  }
  return rows;
}
function truncateTail(text, maxChars = MAX_CARD_CHARS) {
  if (text.length <= maxChars)
    return text;
  const marker = `\u2026 (truncated ${text.length - maxChars} chars)
`;
  const keep = maxChars - marker.length;
  if (keep < 1)
    return `\u2026${text.slice(0, Math.max(1, maxChars - 1))}`;
  return `${marker}${text.slice(-keep)}`;
}
function truncateHead(text, maxChars) {
  if (text.length <= maxChars)
    return text;
  return `${text.slice(0, maxChars)}\u2026`;
}
function stripAngleBrackets(text) {
  return text.replaceAll("<", "").replaceAll(">", "");
}
function assistantText(blocks) {
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
}
function rowLine(row) {
  if (row.kind === "think") {
    return t("card.row.thinking");
  }
  if (row.kind === "steering") {
    const preview = truncateTail(row.text, QUEUE_PREVIEW_CHARS).replace(/\n+/g, " ");
    return t("card.row.steerLine", { preview });
  }
  const icon = row.status === "running" ? "\u{1F527}" : row.status === "done" ? "\u2705" : "\u274C";
  return truncateHead(`${icon} ${toolRowTitle(row.name)} \xB7 ${row.summary}`, 500);
}
function collapseSequence(rows) {
  const visible = rows.slice(-MAX_CARD_ROWS);
  const names = visible.map((row) => {
    if (row.kind === "think")
      return t("card.sequence.think");
    if (row.kind === "steering")
      return t("card.sequence.steer");
    return truncateHead(row.name, 80);
  });
  const prefix = rows.length > visible.length ? `\u2026 ${rows.length - visible.length} \xB7 ` : "";
  return truncateHead(prefix + names.map(stripAngleBrackets).join(" \u2192 "), 4e3);
}
function rowElement(row) {
  const line = stripAngleBrackets(rowLine(row));
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "default",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [{ tag: "div", text: { tag: "lark_md", content: line } }]
      },
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "\u22EF" },
            type: "default",
            value: actionValue({ kind: "row-details", id: row.id })
          }
        ]
      }
    ]
  };
}
function formatTokenCount(n) {
  const scaled = (v) => v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  if (n < 1e3)
    return String(n);
  if (n < 1e6)
    return `${scaled(n / 1e3)}K`;
  return `${scaled(n / 1e6)}M`;
}
function statsGrouperText(stats) {
  if (stats === void 0)
    return "";
  const groups = [];
  if (stats.stepCount > 0) {
    const counts = [
      t("card.stats.turns", { count: stats.turnCount }),
      t("card.stats.steps", { count: stats.stepCount })
    ];
    if (stats.toolCount > 0)
      counts.push(t("card.stats.tools", { count: stats.toolCount }));
    groups.push(counts.join(" \xB7 "));
  }
  const usage = stats.tokenUsage;
  const billedInput = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (billedInput > 0 || usage.outputTokens > 0) {
    const cacheHit = billedInput > 0 ? Math.round(usage.cacheReadTokens / billedInput * 100) : 0;
    const tokenGroup = t("card.stats.tokens", {
      input: formatTokenCount(billedInput),
      output: formatTokenCount(usage.outputTokens)
    });
    groups.push(cacheHit > 0 ? t("card.stats.cache", { percent: cacheHit, tokens: tokenGroup }) : tokenGroup);
  }
  if (stats.contextWindow !== void 0 && stats.currentContextTokens !== void 0 && stats.currentContextTokens > 0) {
    const percent = Math.min(100, Math.round(stats.currentContextTokens / stats.contextWindow * 100));
    groups.push(t("card.stats.context", { percent }));
  }
  return groups.join(" | ");
}
function buildCard(snapshot) {
  const elements = [];
  const collapsed = snapshot.collapsed ?? false;
  const visibleRows = snapshot.rows.slice(-MAX_CARD_ROWS);
  if (collapsed && visibleRows.length > 0) {
    elements.push({ tag: "markdown", content: collapseSequence(snapshot.rows) });
  } else {
    for (const row of visibleRows) {
      elements.push(rowElement(row));
    }
  }
  if (elements.length > 0 && snapshot.content.trim() !== "") {
    elements.push({ tag: "hr" });
  }
  const body = truncateTail(snapshot.content, 45e3).trim();
  if (body !== "") {
    elements.push(...markdownToElements(body));
  }
  const stopping = snapshot.stopRequested === true && snapshot.status === "working";
  if (snapshot.status !== "working" || stopping || elements.length === 0) {
    elements.push({ tag: "hr" });
    if (snapshot.status === "working") {
      elements.push({
        tag: "markdown",
        content: stopping ? t("card.status.line.stopping") : t("card.status.line.working")
      });
    } else {
      const terminalNote = snapshot.status === "error" ? t("card.status.note.error") : snapshot.status === "stopped" ? t("card.status.note.stopped") : t("card.status.note.done");
      elements.push({ tag: "note", elements: [{ tag: "plain_text", content: terminalNote }] });
      if (snapshot.status === "error" && snapshot.errorText !== void 0) {
        elements.push({ tag: "markdown", content: snapshot.errorText });
      }
      if (snapshot.status === "error") {
        elements.push({
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: t("card.button.exportLog") },
              type: "default",
              value: { kind: "send-log" }
            }
          ]
        });
      }
    }
  }
  const produced = (snapshot.producedPaths ?? []).filter((path) => typeof path === "string" && path.length > 0 && path.length <= 2048).slice(0, MAX_PRODUCED_FILES);
  if (snapshot.status !== "working" && produced.length > 0) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: t("card.details.produced")
    });
    const producedButtons = produced.map((path) => ({
      tag: "button",
      text: { tag: "plain_text", content: truncateHead(basename(path), 80) },
      type: "primary",
      value: { kind: "send-produced", path }
    }));
    for (let index = 0; index < producedButtons.length; index += 5)
      elements.push({ tag: "action", actions: producedButtons.slice(index, index + 5) });
  }
  const statsText = statsGrouperText(snapshot.sessionStats);
  if (snapshot.status !== "working" && statsText !== "") {
    elements.push({ tag: "hr" });
    elements.push({ tag: "markdown", content: statsText });
  }
  elements.push(...statusButtonRows(snapshot.status, visibleRows.length > 0, collapsed));
  const card = {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: truncateHead(snapshot.title, 80) },
      template: STATUS_TEMPLATE[snapshot.status]
    },
    // v1 layout (root elements, no schema field): the only layout that
    // supports the interactive action buttons (schema 2.0 rejects `action`).
    elements
  };
  if (new TextEncoder().encode(JSON.stringify(card)).byteLength <= MAX_CARD_BYTES)
    return card;
  const compactBody = truncateTail(snapshot.content, 3e4).trim();
  return {
    ...card,
    elements: [
      ...compactBody === "" ? [] : [{ tag: "markdown", content: compactBody }],
      { tag: "note", elements: [{ tag: "plain_text", content: t("card.status.note.done") }] },
      ...statusButtonRows(snapshot.status, false, true)
    ]
  };
}
function fencedCode(text, lang = "") {
  let fence = "```";
  while (text.includes(fence))
    fence += "`";
  return `${fence}${lang}
${text.replace(/\n+$/, "")}
${fence}`;
}
function formatArgs(args) {
  try {
    const parsed = JSON.parse(args);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return args;
  }
}
function buildRowDetailsCard(row) {
  const elements = [];
  if (row.kind === "steering") {
    const text = row.text.trim();
    elements.push({
      tag: "markdown",
      content: text === "" ? t("card.details.emptySteered") : fencedCode(truncateHead(text, MAX_CARD_CHARS))
    });
  } else if (row.kind === "think") {
    const text = row.text.trim();
    elements.push({
      tag: "markdown",
      content: text === "" ? t("card.details.noReasoning") : fencedCode(truncateHead(text, MAX_CARD_CHARS))
    });
  } else {
    elements.push({
      tag: "markdown",
      content: `${row.status === "error" ? "\u274C" : "\u2705"} **${toolRowTitle(row.name)}** \u2014 ${row.name}`
    });
    if (row.args !== "") {
      elements.push({
        tag: "markdown",
        content: `${t("card.details.input")}
${fencedCode(truncateHead(formatArgs(row.args), 25e3), "json")}`
      });
    }
    if (row.result !== "") {
      elements.push({
        tag: "markdown",
        content: `${t("card.details.output")}
${fencedCode(truncateHead(row.result, 25e3))}`
      });
    }
    if (row.args === "" && row.result === "") {
      elements.push({ tag: "markdown", content: t("card.details.empty") });
    }
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: {
        tag: "plain_text",
        content: row.kind === "steering" ? t("card.details.title.steer") : row.kind === "think" ? t("card.details.title.think") : t("card.details.title.tool", { name: truncateHead(toolRowTitle(row.name), 80) })
      },
      template: "wathet"
    },
    elements
  };
}
var PANEL_PAGE_SIZE = 8;
function panelPages(commands, pageSize = PANEL_PAGE_SIZE) {
  const blocks = [];
  let block = [];
  let lastCategory;
  for (const command of commands) {
    if (command.category !== lastCategory) {
      if (block.length > 0)
        blocks.push(block);
      block = [{ type: "header", label: command.category }];
      lastCategory = command.category;
    }
    block.push({ type: "button", name: command.name, label: command.buttonLabel });
  }
  if (block.length > 0)
    blocks.push(block);
  const pages = [];
  let page = [];
  let buttons = 0;
  for (const next of blocks) {
    const nextButtons = next.filter((entry) => entry.type === "button").length;
    if (buttons > 0 && buttons + nextButtons > pageSize) {
      pages.push(page);
      page = [];
      buttons = 0;
    }
    page.push(...next);
    buttons += nextButtons;
  }
  if (page.length > 0)
    pages.push(page);
  return pages;
}
function categoryLabel(category) {
  if (category === "session")
    return t("panel.category.session");
  if (category === "chat")
    return t("panel.category.chat");
  if (category === "config")
    return t("panel.category.config");
  if (category === "diagnostics")
    return t("panel.category.diagnostics");
  if (category === "system")
    return t("panel.category.system");
  const name3 = category === "" ? category : `${category.charAt(0).toUpperCase()}${category.slice(1)}`;
  return name3;
}
function buildPanelCard(statusLine, running, commands = [], page = 0, dashboard) {
  const core = [];
  if (running) {
    core.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.panel.stopTurn") },
      type: "danger",
      value: actionValue({ kind: "stop" })
    });
  }
  core.push({
    tag: "button",
    text: { tag: "plain_text", content: t("card.panel.retryLast") },
    value: actionValue({ kind: "retry" })
  }, {
    tag: "button",
    text: { tag: "plain_text", content: t("card.panel.copyLast") },
    value: actionValue({ kind: "copy" })
  }, {
    tag: "button",
    text: { tag: "plain_text", content: t("card.panel.refresh") },
    value: actionValue({ kind: "panel-refresh" })
  });
  const elements = [{ tag: "markdown", content: statusLine }];
  if (dashboard?.current !== void 0) {
    const title = truncateHead((dashboard.current.title ?? "").trim() || t("common.untitled"), 80);
    elements.push({
      tag: "markdown",
      content: "**" + t("panel.dashboard.current") + "**\n**" + stripAngleBrackets(title) + "** \xB7 `" + dashboard.current.sessionId + "`"
    });
  }
  if (Array.isArray(dashboard?.recent) && dashboard.recent.length > 0) {
    elements.push({ tag: "markdown", content: "**" + t("panel.dashboard.recent") + "**" });
    elements.push({
      tag: "action",
      actions: dashboard.recent.slice(0, 3).map((row) => ({
        tag: "button",
        text: { tag: "plain_text", content: truncateHead((row.title ?? "").trim() || t("common.untitled"), 40) },
        value: actionValue({
          kind: "session-switch",
          sessionId: row.sessionId,
          ...row.cwd !== void 0 ? { cwd: row.cwd } : {}
        })
      }))
    });
  }
  elements.push({ tag: "hr" }, { tag: "action", actions: core });
  if (commands.length > 0) {
    const pages = panelPages(commands);
    const total = pages.length;
    const index = Math.min(Math.max(page, 0), total - 1);
    const entries = pages[index] ?? [];
    elements.push({
      tag: "note",
      elements: [{
        tag: "plain_text",
        content: t("panel.menu.page", { current: index + 1, total })
      }]
    });
    const pageButtons = [];
    const flushButtons = () => {
      if (pageButtons.length > 0) {
        elements.push({ tag: "action", actions: [...pageButtons] });
        pageButtons.length = 0;
      }
    };
    for (const entry of entries) {
      if (entry.type === "header") {
        flushButtons();
        elements.push({ tag: "markdown", content: `**${categoryLabel(entry.label)}**` });
      } else {
        pageButtons.push({
          tag: "button",
          text: { tag: "plain_text", content: entry.label },
          value: actionValue({ kind: "command", name: entry.name })
        });
      }
    }
    flushButtons();
    if (total > 1) {
      const nav = [];
      if (index > 0) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.prevFull") },
          value: actionValue({ kind: "panel-page", page: String(index - 1) })
        });
      }
      if (index < total - 1) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.nextFull") },
          value: actionValue({ kind: "panel-page", page: String(index + 1) })
        });
      }
      elements.push({ tag: "action", actions: nav });
    }
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("panel.title") },
      template: "wathet"
    },
    elements
  };
}
function buildInputCard(options) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: options.title }, template: "wathet" },
    elements: [
      { tag: "markdown", content: options.hint },
      { tag: "hr" },
      {
        tag: "form",
        name: "panel-input",
        elements: [
          {
            tag: "input",
            name: options.fieldName,
            placeholder: { tag: "plain_text", content: options.placeholder }
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: options.submitLabel },
            type: "primary",
            // Feishu requires a name for form-container buttons (ErrCode
            // 200530, user-tested).
            name: "panel-input-submit",
            action_type: "form_submit",
            value: actionValue({
              kind: "panel-input-submit",
              command: options.command,
              ...options.sessionId !== void 0 ? { sessionId: options.sessionId } : {},
              ...options.workspaceId !== void 0 ? { workspaceId: options.workspaceId } : {}
            })
          }
        ]
      }
    ]
  };
}
function buildConfirmCard(options) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: options.title }, template: "wathet" },
    elements: [
      { tag: "markdown", content: options.message },
      { tag: "hr" },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: options.confirmLabel },
            type: "primary",
            value: actionValue({
              kind: options.kind ?? "panel-confirm",
              command: options.command,
              ...options.workspaceId !== void 0 ? { workspaceId: options.workspaceId } : {}
            })
          }
        ]
      }
    ]
  };
}
function buildPanelNoticeCard(options) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: options.title }, template: "wathet" },
    elements: [{ tag: "markdown", content: options.hint }, { tag: "hr" }]
  };
}
function buildInboundFileCard(name3, savedPath, count = 1) {
  const pendingLine = count > 1 ? `

${t("card.file.pending", { count })}` : "";
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("card.file.receivedTitle") },
      template: "blue"
    },
    elements: [
      {
        tag: "markdown",
        content: savedPath === void 0 ? `${t("card.file.tellUnsaved", { name: name3 })}${pendingLine}` : `${t("card.file.tellSaved", { name: name3, path: savedPath })}${pendingLine}`
      }
    ]
  };
}
function buildPanelBusyCard(title) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template: "wathet" },
    elements: [{ tag: "markdown", content: t("panel.operating") }]
  };
}
function buildResultCard(title, text, error = false) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template: error ? "red" : "green" },
    elements: [{ tag: "markdown", content: text }]
  };
}
function buildPermissionPickerCard(presets) {
  const elements = [
    {
      tag: "markdown",
      content: t("panel.permission.intro")
    },
    { tag: "hr" }
  ];
  const current = presets.find((preset) => preset.current);
  if (presets.length === 0) {
    elements.push({ tag: "markdown", content: t("panel.permission.noneConfigured") });
    return {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: "plain_text", content: t("panel.permission.title") },
        template: "wathet"
      },
      elements
    };
  }
  const currentName = current?.name;
  const optionValues = new Set(presets.map((preset) => preset.name));
  const canPreselect = currentName !== void 0 && optionValues.has(currentName);
  elements.push({
    tag: "action",
    actions: [
      {
        tag: "select_static",
        placeholder: { tag: "plain_text", content: t("panel.permission.placeholder") },
        ...canPreselect ? { initial_option: currentName } : {},
        options: presets.map((preset) => ({
          text: { tag: "plain_text", content: preset.label },
          value: preset.name
        })),
        value: actionValue({ kind: "permission-pick" })
      }
    ]
  });
  elements.push({
    tag: "note",
    elements: [
      {
        tag: "plain_text",
        content: current === void 0 ? t("panel.permission.noneSelected") : t("card.currentNote", { label: current.label })
      }
    ]
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("panel.permission.title") },
      template: "wathet"
    },
    elements
  };
}
var AGENT_PRESET_PAGE_SIZE = 8;
function buildAgentPresetPickerCard(presets, page = 0) {
  const elements = [
    { tag: "markdown", content: t("panel.agentPreset.intro") },
    { tag: "hr" }
  ];
  if (presets.length === 0) {
    elements.push({ tag: "markdown", content: t("panel.agentPreset.noneConfigured") });
  } else {
    const total = Math.max(1, Math.ceil(presets.length / AGENT_PRESET_PAGE_SIZE));
    const index = Math.min(Math.max(page, 0), total - 1);
    const start = index * AGENT_PRESET_PAGE_SIZE;
    for (const preset of presets.slice(start, start + AGENT_PRESET_PAGE_SIZE)) {
      const state = preset.current ? t("panel.agentPreset.current") : preset.broken !== void 0 ? t("panel.agentPreset.broken") : "";
      const detail = preset.broken ?? preset.description ?? t("panel.agentPreset.noDescription");
      elements.push({
        tag: "markdown",
        content: `**${stripAngleBrackets(preset.label)}**${state === "" ? "" : ` \xB7 ${state}`}
${stripAngleBrackets(detail)}`
      });
      if (!preset.current && preset.broken === void 0) {
        elements.push({
          tag: "action",
          actions: [{
            tag: "button",
            text: { tag: "plain_text", content: t("panel.agentPreset.select") },
            type: "primary",
            value: actionValue({ kind: "agent-preset-pick", preset: preset.id })
          }]
        });
      }
    }
    if (total > 1) {
      const nav = [];
      if (index > 0) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.prevFull") },
          value: actionValue({ kind: "agent-preset-page", page: String(index - 1) })
        });
      }
      if (index < total - 1) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.nextFull") },
          value: actionValue({ kind: "agent-preset-page", page: String(index + 1) })
        });
      }
      elements.push({ tag: "action", actions: nav });
    }
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("panel.agentPreset.title") },
      template: "wathet"
    },
    elements
  };
}
var MODEL_PAGE_SIZE = 8;
function buildModelPickerCard(options, currentSelection, page = 0) {
  const elements = [
    {
      tag: "markdown",
      content: t("panel.model.intro")
    },
    { tag: "hr" }
  ];
  const current = options.find((option) => option.current);
  if (options.length === 0) {
    elements.push({
      tag: "markdown",
      content: t("panel.model.noneConfigured")
    });
  } else if (options.length <= REPO_SELECT_MAX_OPTIONS) {
    const canPreselect = currentSelection !== void 0 && options.some((option) => option.value === currentSelection);
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "select_static",
          placeholder: { tag: "plain_text", content: t("panel.model.placeholder") },
          ...canPreselect ? { initial_option: currentSelection } : {},
          options: options.map((option) => ({
            text: { tag: "plain_text", content: option.label },
            value: option.value
          })),
          value: actionValue({ kind: "model-pick" })
        }
      ]
    });
  } else {
    const total = Math.ceil(options.length / MODEL_PAGE_SIZE);
    const index = Math.min(Math.max(page, 0), total - 1);
    const start = index * MODEL_PAGE_SIZE;
    const pageOptions = options.slice(start, start + MODEL_PAGE_SIZE);
    const buttons = pageOptions.map((option) => ({
      tag: "button",
      text: { tag: "plain_text", content: option.label },
      value: actionValue({ kind: "model-pick", selection: option.value })
    }));
    if (buttons.length > 0)
      elements.push({ tag: "action", actions: buttons });
    if (total > 1) {
      const nav = [];
      if (index > 0) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.prev") },
          value: actionValue({ kind: "model-page", page: String(index - 1) })
        });
      }
      if (index < total - 1) {
        nav.push({
          tag: "button",
          text: { tag: "plain_text", content: t("card.page.next") },
          value: actionValue({ kind: "model-page", page: String(index + 1) })
        });
      }
      elements.push({ tag: "action", actions: nav });
    }
  }
  elements.push({
    tag: "note",
    elements: [
      {
        tag: "plain_text",
        content: current === void 0 ? currentSelection === void 0 ? t("panel.model.noneSelected") : t("card.currentNote", { label: currentSelection }) : t("card.currentNote", { label: current.label })
      }
    ]
  });
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("panel.model.title") }, template: "wathet" },
    elements
  };
}
function buildApprovalCard(toolName, reason, requestId, mention = "") {
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("card.approval.neededTitle") },
      template: "orange"
    },
    elements: [
      {
        tag: "markdown",
        content: reason === void 0 || reason === "" ? mention + t("card.approval.wantRunPlain", { tool: stripAngleBrackets(toolName) }) : mention + t("card.approval.wantRunReason", {
          tool: stripAngleBrackets(toolName),
          reason: stripAngleBrackets(reason)
        })
      },
      { tag: "hr" },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: t("card.approval.allowOnce") },
            type: "primary",
            value: actionValue({ kind: "approval", decision: "allow", id: requestId })
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: t("card.approval.reject") },
            type: "danger",
            value: actionValue({ kind: "approval", decision: "reject", id: requestId })
          }
        ]
      }
    ]
  };
}
function buildApprovalDecidedCard(outcome) {
  const label = outcome === "allowed-once" ? t("card.approval.outcome.allowedOnce") : outcome === "rejected" ? t("card.approval.outcome.rejected") : outcome === "unavailable" ? t("card.approval.outcome.unavailable") : t("card.approval.outcome.cancelled");
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("card.approval.doneTitle") },
      template: "wathet"
    },
    elements: [{ tag: "note", elements: [{ tag: "plain_text", content: label }] }]
  };
}
function buildQuestionCard(question, selected = [], mention = "") {
  const planReview = question.intent?.kind === "plan-review" && question.detail !== void 0 && question.multiSelect === false && question.options.length <= 2 && question.options.some((option) => option.label === question.intent.approve);
  const title = question.header === void 0 || question.header.trim() === "" ? planReview ? t("card.question.planReviewTitle") : t("card.question.title") : truncateHead(stripAngleBrackets(question.header.trim()), 80);
  const detail = question.detail === void 0 || question.detail === "" ? "" : `

${truncateHead(stripAngleBrackets(question.detail), 2e4)}`;
  const elements = [
    {
      tag: "markdown",
      content: `${mention}**${truncateHead(stripAngleBrackets(question.question), 2e3)}**${detail}`
    },
    { tag: "hr" }
  ];
  if (question.options.length === 0) {
    elements.push({
      tag: "markdown",
      content: t("card.question.freeTextHint")
    });
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: t("card.question.cancel") },
          type: "default",
          value: actionValue({ kind: "question-cancel", id: question.id })
        }
      ]
    });
    return {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: "plain_text", content: title },
        template: planReview ? "orange" : "wathet"
      },
      elements
    };
  }
  const described = question.options.filter((option) => option.description !== void 0 && option.description !== "");
  if (described.length > 0) {
    elements.push({
      tag: "markdown",
      content: described.map((option) => `**${stripAngleBrackets(option.label)}** \u2014 ${truncateHead(stripAngleBrackets(option.description ?? ""), 1e3)}`).join("\n\n")
    });
  }
  const buttons = question.options.map((option) => {
    const isSelected = selected.includes(option.label);
    const isApproval = planReview && option.label === question.intent.approve;
    return {
      tag: "button",
      text: {
        tag: "plain_text",
        content: isSelected ? t("card.question.selectedOption", { label: option.label }) : option.label
      },
      type: isSelected || isApproval ? "primary" : planReview ? "danger" : "default",
      value: question.multiSelect ? actionValue({ kind: "question-toggle", id: question.id, option: option.label }) : actionValue({ kind: "question", id: question.id, answer: option.label })
    };
  });
  for (let index = 0; index < buttons.length; index += 5) {
    elements.push({ tag: "action", actions: buttons.slice(index, index + 5) });
  }
  if (question.multiSelect) {
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: t("card.question.submit") },
          type: "primary",
          value: actionValue({ kind: "question-submit", id: question.id })
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: t("card.question.cancel") },
          type: "default",
          value: actionValue({ kind: "question-cancel", id: question.id })
        }
      ]
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template: planReview ? "orange" : "wathet" },
    elements
  };
}
function buildQuestionAnsweredCard(question, answer) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("card.question.title") }, template: "wathet" },
    elements: [
      { tag: "markdown", content: `**${stripAngleBrackets(question)}**` },
      {
        tag: "note",
        elements: [{ tag: "plain_text", content: t("card.question.answeredNote", { answer }) }]
      }
    ]
  };
}
function connectionLabel(connection) {
  return t(`card.status.conn.${connection}`);
}
function buildStatusCard(view) {
  const last = view.lastInboundAt === void 0 ? t("card.status.never") : new Date(view.lastInboundAt).toISOString();
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("card.status.title") }, template: "wathet" },
    elements: [
      {
        tag: "markdown",
        content: [
          t("card.status.app", { appId: view.appId }),
          t("card.status.connection", { state: connectionLabel(view.connection) }),
          t("card.status.sessions", { count: view.sessionCount }),
          t("card.status.lastInbound", { time: last })
        ].join("\n")
      }
    ]
  };
}
var QUEUE_PREVIEW_CHARS = 200;
var QUEUE_HEADER_CHARS = 40;
var QUEUE_STATUS_TITLE = {
  editing: "card.queue.title.editing",
  steering: "card.queue.title.steering",
  steered: "card.queue.title.steered",
  sent: "card.queue.title.sent",
  removed: "card.queue.title.removed"
};
var QUEUE_STATUS_MARKER = {
  steering: "card.queue.marker.steering",
  steered: "card.queue.marker.steered",
  sent: "card.queue.marker.sent",
  removed: "card.queue.marker.removed"
};
function buildQueueItemCard(item, running) {
  const title = item.status === "queued" ? `\u23F3 ${truncateTail(item.text, QUEUE_HEADER_CHARS)}` : `\u23F3 ${t(QUEUE_STATUS_TITLE[item.status])}`;
  const elements = [];
  const marker = QUEUE_STATUS_MARKER[item.status];
  if (marker !== void 0)
    elements.push({ tag: "markdown", content: t(marker) });
  if (!running && item.status === "queued") {
    elements.push({
      tag: "markdown",
      content: t("card.queue.steerUnavailable")
    });
  }
  elements.push({ tag: "markdown", content: truncateTail(item.text, QUEUE_PREVIEW_CHARS) });
  elements.push({ tag: "hr" });
  if (item.status === "queued") {
    const buttons = [];
    if (running) {
      buttons.push({
        tag: "button",
        text: { tag: "plain_text", content: t("card.queue.steerButton") },
        value: actionValue({ kind: "queue-steer", id: item.id })
      });
    }
    buttons.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.queue.edit") },
      value: actionValue({ kind: "queue-edit", id: item.id })
    });
    buttons.push({
      tag: "button",
      text: { tag: "plain_text", content: t("card.queue.remove") },
      type: "default",
      value: actionValue({ kind: "queue-remove", id: item.id })
    });
    elements.push({ tag: "action", actions: buttons });
  } else if (item.status === "editing") {
    elements.push({
      tag: "form",
      name: "queue-edit",
      elements: [
        {
          tag: "input",
          name: "text",
          placeholder: { tag: "plain_text", content: t("card.queue.editPlaceholder") }
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: t("card.queue.submit") },
          type: "primary",
          // Feishu requires a name for form-container buttons (ErrCode 200530).
          name: "queue-edit-submit",
          action_type: "form_submit",
          value: actionValue({ kind: "queue-edit-submit", id: item.id })
        }
      ]
    });
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: t("card.queue.cancel") },
          type: "default",
          value: actionValue({ kind: "queue-edit-cancel", id: item.id })
        }
      ]
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template: "wathet" },
    elements
  };
}

// src/cards/InteractionCardController.js
var InteractionCardController = class {
  host;
  interactions = new InteractionRegistry();
  /** Multi-select question state per request id (toggle + submit). */
  questionState = /* @__PURE__ */ new Map();
  /** Chats awaiting free-text answers (FIFO request ids per chat). */
  awaitingQuestionAnswers = /* @__PURE__ */ new Map();
  /** Monotonic approval request counter (card callback correlation ids). */
  approvalSeq = 0;
  /** Monotonic question request counter (caller-provided ids are not unique). */
  questionSeq = 0;
  constructor(host) {
    this.host = host;
  }
  /** Detach every pending interaction (bridge disposal). */
  dispose() {
    this.interactions.dispose();
  }
  /**
   * Handle one `approval/request` (the surface's answerer): map the agent to
   * its chat, post an approval card, and wait for the card callback (or
   * timeout/abort → `'cancelled'`). Fail-closed `'unavailable'` when the
   * chat is unknown or the card cannot be posted.
   * @param request - the approval request.
   * @returns the settlement outcome.
   */
  async handleApprovalRequest(request) {
    const chatId = this.host.sessionMap.chatFor(String(request.agent.session.id));
    if (chatId === void 0) {
      this.host.logger.warn(`approval request for session ${String(request.agent.session.id)} has no chat; failing closed`);
      return "unavailable";
    }
    this.approvalSeq += 1;
    const requestId = `approval-${this.approvalSeq}`;
    const ownerOpenId = this.host.requesterOpenIdFor?.(chatId);
    this.host.logger.debug(`approval request ${requestId} for session ${String(request.agent.session.id)} -> chat ${chatId} (tool ${request.toolName})`);
    let messageId;
    try {
      const sent = await this.host.transport.sendCard(chatId, buildApprovalCard(request.toolName, request.reason, requestId, this.host.cardMentionFor(chatId)));
      messageId = sent.messageId;
    } catch (error) {
      this.host.logger.warn(`approval card send failed: ${String(error)}`);
      return "unavailable";
    }
    return new Promise((resolve5) => {
      this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
        this.host.logger.debug(`approval ${requestId} settled: ${String(outcome)}`);
        const settled = outcome;
        setTimeout(() => {
          void this.host.transport.updateCard(messageId, buildApprovalDecidedCard(settled)).catch((error) => {
            this.host.logger.warn(`approval card settle update failed: ${String(error)}`);
          });
        }, 0);
        this.host.syncCard(chatId);
        resolve5(settled);
      }, this.host.interactionTimeoutMs);
      if (request.signal !== void 0) {
        request.signal.addEventListener("abort", () => {
          this.interactions.abort(requestId, "cancelled");
        });
      }
    });
  }
  /**
   * Answer one `AskUserQuestionRequest` as the surface's userQuestions
   * provider: post a question card per item and collect the answers through
   * card callbacks (or the next chat message for free-text questions).
   * @param request - the questions to ask.
   * @returns the structured answers.
   */
  async askQuestions(request) {
    const agent = request.agent;
    const chatId = agent === void 0 ? void 0 : this.host.sessionMap.chatFor(String(agent.session.id));
    if (chatId === void 0) {
      this.host.logger.warn("user question has no chat to render into; answering cancelled");
      return {
        answers: request.questions.map((question) => ({ id: question.id, selected: [] }))
      };
    }
    if (request.questions.length === 0)
      return { answers: [] };
    const ownerOpenId = this.host.requesterOpenIdFor?.(chatId);
    this.host.logger.debug(`question request: ${request.questions.length} item(s) -> chat ${chatId}`);
    const answers = /* @__PURE__ */ new Map();
    let resolveAllPromise;
    const allDone = new Promise((resolve5) => {
      resolveAllPromise = resolve5;
    });
    let pendingCount = request.questions.length;
    let settled = false;
    const resolveAll = () => {
      if (settled)
        return;
      settled = true;
      resolveAllPromise();
    };
    const settleOne = (answer) => {
      if (answers.has(answer.id))
        return;
      this.host.logger.debug(`question ${answer.id} settled: ${answer.selected.join(", ") || answer.custom || "(empty)"}`);
      answers.set(answer.id, answer);
      pendingCount -= 1;
      if (pendingCount <= 0)
        resolveAll();
    };
    const viewOf = (question, requestId) => ({
      id: requestId,
      question: question.question,
      detail: question.detail,
      header: question.header,
      options: question.options ?? [],
      multiSelect: question.multiSelect ?? false,
      intent: question.intent
    });
    const requestIds = [];
    for (const question of request.questions) {
      this.questionSeq += 1;
      const requestId = `question-${this.questionSeq}`;
      requestIds.push(requestId);
      const view = viewOf(question, requestId);
      let sent;
      try {
        sent = await this.host.transport.sendCard(chatId, buildQuestionCard(view, [], this.host.cardMentionFor(chatId)));
      } catch (error) {
        this.host.logger.warn(`question card send failed: ${String(error)}`);
        settleOne({ id: question.id, selected: [] });
        continue;
      }
      const messageId = sent.messageId;
      const finalizeCard = (targetMessageId, answerText) => {
        setTimeout(() => {
          void this.host.transport.updateCard(targetMessageId, buildQuestionAnsweredCard(question.question, answerText)).catch((error) => {
            this.host.logger.warn(`question card settle update failed: ${String(error)}`);
          });
        }, 0);
      };
      if (view.options.length === 0) {
        const queue = this.awaitingQuestionAnswers.get(chatId) ?? [];
        queue.push({ requestId });
        this.awaitingQuestionAnswers.set(chatId, queue);
        this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
          this.removeFreeTextRequest(chatId, requestId);
          const cancelled = outcome === "cancelled";
          const text = cancelled ? "" : outcome;
          finalizeCard(messageId, cancelled ? "cancelled" : outcome);
          settleOne({ id: question.id, selected: [], ...text === "" ? {} : { custom: text } });
        }, this.host.interactionTimeoutMs);
        continue;
      }
      if (view.multiSelect) {
        this.questionState.set(requestId, { chatId, view, selection: [], messageId });
        this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
          const state = this.questionState.get(requestId);
          this.questionState.delete(requestId);
          const selected = outcome === "cancelled" ? [] : state?.selection ?? [];
          finalizeCard(state?.messageId ?? messageId, selected.length === 0 ? "cancelled" : selected.join(", "));
          settleOne({ id: question.id, selected });
        }, this.host.interactionTimeoutMs);
        continue;
      }
      this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
        const cancelled = outcome === "cancelled";
        finalizeCard(messageId, cancelled ? "cancelled" : outcome);
        settleOne({ id: question.id, selected: cancelled ? [] : [outcome] });
      }, this.host.interactionTimeoutMs);
    }
    let abortRequest;
    if (request.signal !== void 0) {
      abortRequest = () => {
        for (const [index, question] of request.questions.entries()) {
          const requestId = requestIds[index];
          if (requestId === void 0)
            continue;
          this.removeFreeTextRequest(chatId, requestId);
          if (!answers.has(question.id))
            settleOne({ id: question.id, selected: [] });
          this.interactions.abort(requestId, "cancelled");
        }
        resolveAll();
      };
      request.signal.addEventListener("abort", abortRequest, { once: true });
      if (request.signal.aborted)
        abortRequest();
    }
    await allDone;
    if (request.signal !== void 0 && abortRequest !== void 0)
      request.signal.removeEventListener("abort", abortRequest);
    return {
      answers: request.questions.map((question) => answers.get(question.id) ?? { id: question.id, selected: [] })
    };
  }
  /**
   * A free-text question answer arrives as the next chat message. Returns
   * whether the message was consumed as an answer (the caller must NOT turn
   * it into a turn).
   * @param chatId - the chat.
   * @param text - the message text (the answer).
   * @returns whether a question was awaiting and answered.
   */
  answerFreeText(chatId, text, senderOpenId) {
    const queue = this.awaitingQuestionAnswers.get(chatId);
    if (queue === void 0)
      return false;
    while (queue.length > 0) {
      const awaiting = queue.shift();
      if (queue.length === 0)
        this.awaitingQuestionAnswers.delete(chatId);
      if (awaiting !== void 0 && this.interactions.resolveDirect(awaiting.requestId, chatId, senderOpenId, text))
        return true;
    }
    this.awaitingQuestionAnswers.delete(chatId);
    return false;
  }
  /** Remove one free-text request without disturbing the rest of the queue. */
  removeFreeTextRequest(chatId, requestId) {
    const queue = this.awaitingQuestionAnswers.get(chatId);
    if (queue === void 0)
      return;
    const remaining = queue.filter((entry) => entry.requestId !== requestId);
    if (remaining.length === 0)
      this.awaitingQuestionAnswers.delete(chatId);
    else
      this.awaitingQuestionAnswers.set(chatId, remaining);
  }
  /**
   * Handle one interaction card action (approval / question /
   * question-toggle / question-submit / question-cancel). These settle
   * pending interactions; other kinds are ignored (the Bridge routes them).
   * @param action - the normalized card callback.
   */
  async handleCardAction(action) {
    switch (action.value.kind) {
      case "approval": {
        const id = action.value.id;
        const decision = action.value.decision;
        if (id === void 0 || decision !== "allow" && decision !== "reject")
          return;
        this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, decision === "allow" ? "allowed-once" : "rejected");
        return;
      }
      case "question": {
        const id = action.value.id;
        const answer = action.value.answer;
        if (id === void 0 || answer === void 0)
          return;
        this.interactions.resolveOnce(this.questionRequestId(id), action.chatId, action.messageId, action.operatorOpenId, answer);
        return;
      }
      case "question-toggle": {
        const id = this.questionRequestId(action.value.id ?? "");
        const option = action.value.option;
        const state = this.questionState.get(id);
        if (state === void 0 || option === void 0)
          return;
        if (!this.interactions.accepts(id, action.chatId, action.messageId, action.operatorOpenId))
          return;
        state.selection = state.selection.includes(option) ? state.selection.filter((entry) => entry !== option) : [...state.selection, option];
        try {
          const sent = await this.host.transport.sendCard(state.chatId, buildQuestionCard(state.view, state.selection));
          this.interactions.retarget(id, sent.messageId);
          state.messageId = sent.messageId;
        } catch (error) {
          this.host.logger.warn(`question toggle re-post failed: ${String(error)}`);
        }
        return;
      }
      case "question-submit": {
        const id = this.questionRequestId(action.value.id ?? "");
        this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, "submit");
        return;
      }
      case "question-cancel": {
        const id = this.questionRequestId(action.value.id ?? "");
        this.removeFreeTextRequest(action.chatId, id);
        this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, "cancelled");
        return;
      }
      default:
        return;
    }
  }
  /** Accept ht.4 opaque ids while tolerating callbacks from older cards. */
  questionRequestId(value) {
    return value.startsWith("question-") ? value : `question-${value}`;
  }
};

// src/outbound.js
import { open, readFile, stat } from "node:fs/promises";
import { basename as basename2 } from "node:path";

// src/workspace-path.js
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
async function resolveWorkspaceFile(cwd, input) {
  const root = await realpath(cwd);
  const target = await realpath(resolve(cwd, input));
  const pathFromRoot = relative(root, target);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error("path is outside the active workspace");
  }
  return target;
}

// src/outbound-message.js
function resolveFeishuChatId(host, sessionId, provided) {
  const explicit = typeof provided === "string" ? provided.trim() : "";
  if (explicit !== "")
    return explicit;
  if (sessionId !== void 0) {
    const mapped = host.sessionMap.chatFor(sessionId);
    if (typeof mapped === "string" && mapped !== "")
      return mapped;
  }
  const recent = (host.recentChatIds?.() ?? []).find((id) => typeof id === "string" && id !== "");
  if (recent !== void 0)
    return recent;
  const chats = host.sessionMap.chats?.() ?? [];
  return chats.length > 0 ? chats[chats.length - 1] : "";
}
function registerFeishuMessageTool(ctx, host) {
  const tools = ctx.get("tools");
  if (tools === void 0) {
    host.logger.warn("outbound send_feishu_message: tools service absent, tool not registered");
    return void 0;
  }
  return tools.register({
    name: "send_feishu_message",
    description: "Send a plain-text message to a Feishu chat from ANY DSH session. Use this when the user asks you to message or notify them on Feishu from the current DSH conversation. When chatId is omitted it targets the session's bound chat if one exists, otherwise the most recently active Feishu chat. The message is sent as a standalone Feishu text message (not an in-session reply).",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Message text to send to the Feishu chat."
        },
        chatId: {
          type: "string",
          description: "Optional Feishu chat id (oc_...) to target; omit for the bound/recent Feishu chat."
        }
      },
      required: ["text"]
    },
    output: {
      schema: {},
      render(_args, value) {
        const chatId = value && typeof value === "object" && "chatId" in value ? String(value.chatId ?? "") : "";
        return [{ type: "text", text: chatId === "" ? "Sent the Feishu message." : "Sent the Feishu message to " + chatId + "." }];
      }
    },
    async execute(args, exec) {
      if (args === null || typeof args !== "object" || Array.isArray(args))
        throw new Error("send_feishu_message: arguments must be an object");
      const text = args.text;
      if (typeof text !== "string" || text.trim() === "")
        throw new Error("send_feishu_message: text is required");
      if (text.length > 2e4)
        throw new Error("send_feishu_message: text is too long (max 20000 characters)");
      const sessionId = exec?.agent?.session?.id;
      const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
      if (chatId === "")
        throw new Error("send_feishu_message: no Feishu chat is known yet \u2014 message the bot once before using this tool");
      try {
        await host.transport.sendText(chatId, text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        host.logger.warn("outbound send_feishu_message: send failed: " + message);
        throw new Error("send_feishu_message: failed to send (" + message + ")");
      }
      host.logger.debug("outbound send_feishu_message -> chat " + chatId + ": " + text.slice(0, 80));
      return { chatId, sent: true };
    }
  });
}

// src/outbound.js
var IMAGE_EXTENSIONS = /* @__PURE__ */ new Set(["png", "jpg", "gif", "webp"]);
var MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024;
var MAX_FEISHU_IMAGE_BYTES = 10 * 1024 * 1024;
function sendIntro(description, name3) {
  if (typeof description === "string" && description.trim() !== "") {
    return description;
  }
  return t("outbound.sendingFile", { name: name3 });
}
function isImagePath(path) {
  const ext = basename2(path).split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}
async function hasSupportedImageMagic(path) {
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const data = head.subarray(0, bytesRead);
    const startsWith = (bytes) => bytes.every((value, index) => data[index] === value);
    return startsWith([137, 80, 78, 71]) || startsWith([255, 216, 255]) || data.subarray(0, 4).toString("ascii") === "GIF8" || data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
  } finally {
    await handle.close();
  }
}
async function sendFileFromPath(transport, chatId, filePath, preferImage = isImagePath(filePath)) {
  const info = await stat(filePath);
  if (!info.isFile())
    throw new Error("not a file");
  if (info.size <= 0)
    throw new Error("empty files cannot be uploaded to Feishu");
  if (info.size > MAX_FEISHU_FILE_BYTES)
    throw new Error(`file exceeds Feishu's 30 MB upload limit (${info.size} bytes)`);
  const name3 = basename2(filePath);
  const asImage = preferImage && info.size <= MAX_FEISHU_IMAGE_BYTES && await hasSupportedImageMagic(filePath);
  if (asImage) {
    if (transport.sendImagePath !== void 0)
      await transport.sendImagePath(chatId, name3, filePath);
    else
      await transport.sendImage(chatId, name3, new Uint8Array(await readFile(filePath)));
  } else if (transport.sendFilePath !== void 0) {
    await transport.sendFilePath(chatId, name3, filePath);
  } else {
    await transport.sendFile(chatId, name3, new Uint8Array(await readFile(filePath)));
  }
  return { name: name3, bytes: info.size, kind: asImage ? "image" : "file" };
}
function registerSendFileTool(ctx, host) {
  const tools = ctx.get("tools");
  if (tools === void 0) {
    host.logger.warn("outbound send_file: tools service absent, tool not registered");
    return void 0;
  }
  return tools.register({
    name: "send_file",
    description: "Send a file or image from the workspace to a Feishu chat from ANY DSH session. The path is relative to the pinned working directory. The user receives the file as a native Feishu image/file message, preceded by your `description` (or `Sending <name>:` when none given). Use when the user asked for (or would benefit from) a concrete artifact \u2014 a plot, screenshot, generated document, report, CSV, etc. When chatId is omitted it targets the session's mapped chat, otherwise the most recently active Feishu chat.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative path of the file/image to send."
        },
        description: {
          type: "string",
          description: "A short, human, English explanation of what is being sent; it is shown verbatim before the file (e.g. `greetings.py \u6A21\u5757\u793A\u4F8B\u6587\u4EF6:`). The intro line IS this text."
        },
        chatId: {
          type: "string",
          description: "Optional Feishu chat id (oc_...) to target; omit for the bound/recent Feishu chat."
        }
      },
      required: ["path"]
    },
    output: {
      schema: {},
      render(_args, value) {
        const name3 = typeof value === "object" && value !== null && "name" in value ? String(value.name ?? "") : "";
        return [
          {
            type: "text",
            text: name3 === "" ? t("outbound.sent") : t("outbound.sentNamed", { name: name3 })
          }
        ];
      }
    },
    async execute(args, exec) {
      if (args === null || typeof args !== "object" || Array.isArray(args)) {
        throw new Error("send_file: arguments must be an object");
      }
      const { path, description } = args;
      if (typeof path !== "string" || path === "") {
        throw new Error("send_file: `path` is required");
      }
      if (description !== void 0 && typeof description !== "string") {
        throw new Error("send_file: `description` must be a string");
      }
      const cwd = exec.agent?.session.header.cwd;
      if (cwd === void 0 || exec.agent === void 0) {
        throw new Error("send_file: no working directory for this session");
      }
      const sessionId = exec.agent.session.id;
      const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
      if (chatId === "") {
        throw new Error("send_file: no chat mapped for this session and no recent Feishu chat \u2014 pass chatId or message the bot first");
      }
      let filePath;
      try {
        filePath = await resolveWorkspaceFile(cwd, path);
        const info = await stat(filePath);
        if (!info.isFile())
          throw new Error("not a file");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        host.logger.warn(`outbound send_file ${path}: unreadable (${msg})`);
        throw new Error(`send_file: could not read '${path}' (${msg})`);
      }
      const name3 = basename2(filePath);
      const isImage = isImagePath(path);
      try {
        try {
          await host.transport.sendText(chatId, sendIntro(description, name3));
        } catch (introError) {
          host.logger.warn(`outbound send_file ${name3}: intro message failed (${String(introError)})`);
        }
        const sent = await sendFileFromPath(host.transport, chatId, filePath, isImage);
        host.logger.debug(`outbound send_file ${name3}: ${sent.bytes} bytes, ${sent.kind} -> chat ${chatId}`);
        return { name: name3, sent: true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        host.logger.warn(`outbound send_file ${name3}: send failed (${msg})`);
        throw new Error(`send_file: failed to send '${name3}' (${msg})`);
      }
    }
  });
}

// src/cards/StreamingCardController.js
var MAX_STREAM_CONTENT_CHARS = 2e5;
function capStreamContent(text, max = MAX_STREAM_CONTENT_CHARS) {
  return text.length <= max ? text : "\u2026" + text.slice(text.length - max + 1);
}
function isCompactionLifecycleEvent(event) {
  const type = event.type;
  return type === "compaction/start" || type === "compaction/summary" || type === "compaction/end";
}
function filePathFromArguments(args) {
  if (args === void 0 || args === "")
    return void 0;
  try {
    const parsed = JSON.parse(args);
    return typeof parsed.file_path === "string" && parsed.file_path !== "" ? parsed.file_path : void 0;
  } catch {
    return void 0;
  }
}
function emptySessionStats() {
  return {
    turnCount: 0,
    stepCount: 0,
    toolCount: 0,
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    },
    contextWindow: void 0,
    currentContextTokens: void 0
  };
}
function accumulateTokenUsage(stats, usage) {
  if (typeof usage !== "object" || usage === null)
    return;
  const u = usage;
  const num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
  stats.tokenUsage.inputTokens += num(u.inputTokens);
  stats.tokenUsage.outputTokens += num(u.outputTokens);
  stats.tokenUsage.cacheReadTokens += num(u.cacheReadTokens);
  stats.tokenUsage.cacheWriteTokens += num(u.cacheWriteTokens);
  const context = num(u.inputTokens) + num(u.cacheReadTokens);
  if (context > 0)
    stats.currentContextTokens = context;
}
function friendlyTurnError(error) {
  const code = error.code ?? "";
  const message = error.message.trim();
  if (code !== "" && message !== "")
    return `${code}: ${message}`;
  if (code !== "")
    return code;
  if (message !== "")
    return message;
  return t("error.unspecified");
}
var MAX_TITLE_CHARS = 40;
var thinkRowSeq = 0;
function turnTitle(text) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= MAX_TITLE_CHARS ? oneLine : `${oneLine.slice(0, MAX_TITLE_CHARS)}\u2026`;
}
function upsertRow(state, row) {
  const index = state.rows.findIndex((existing) => existing.id === row.id);
  if (index >= 0)
    state.rows[index] = row;
  else
    state.rows.push(row);
}
function ensureThinkRow(state, id) {
  if (state.openThinkId !== void 0)
    return;
  state.openThinkId = id;
  upsertRow(state, { kind: "think", id, text: "", settled: false });
}
function settleOpenThink(state) {
  if (state.openThinkId === void 0)
    return;
  const id = state.openThinkId;
  state.openThinkId = void 0;
  const index = state.rows.findIndex((row) => row.id === id);
  if (index >= 0 && state.rows[index]?.kind === "think") {
    state.rows[index] = { ...state.rows[index], settled: true };
  }
}
var StreamingCardController = class _StreamingCardController {
  host;
  /** The authoritative streaming-card state per chat (the state machine). */
  cardStates = /* @__PURE__ */ new Map();
  /** Session-scoped cumulative usage per chat, folded from the event stream.
   *  Deliberately OUTSIDE `cardStates` so it survives `cardStates.set` (a new
   *  turn re-creates the card state but must NOT reset the cumulative usage —
   *  it mirrors the web whole-log `sessionStats`, which is session-scoped). */
  sessionStatsByChat = /* @__PURE__ */ new Map();
  lastPrompts = /* @__PURE__ */ new Map();
  lastOutputs = /* @__PURE__ */ new Map();
  /** Pending two-stage ack reaction per chat (message id + reaction id). */
  pendingReactions = /* @__PURE__ */ new Map();
  /** Steered message ids per chat awaiting the agent's `user/message` event
   *  (message-queue). When the driver consumes a steered message at a step
   *  boundary it emits a `user/message`; the id here lets the trace add a
   *  steering row exactly where it was injected. */
  pendingSteers = /* @__PURE__ */ new Map();
  /** Frozen final renders of FINISHED streaming cards, keyed by their OWN
   *  message id, newest-last per chat: expand/collapse on a historical card
   *  must retarget THAT card — a real report had it cross-wired to whichever
   *  card was latest. The card callback always carries the clicked message
   *  id (`context.open_message_id`), so the lookup is exact. Bounded per
   *  chat; a restart drops the renders and such clicks are logged and
   *  ignored (fails loud in FEISHU_DEBUG). */
  finishedRenders = /* @__PURE__ */ new Map();
  /** Insertion order per chat for bounding {@link finishedRenders}. */
  finishedOrder = /* @__PURE__ */ new Map();
  /** Latest live assistant-stream attempt per chat (`agent/assistant-stream`):
   *  the attempt id plus its revision, so a replayed frame from an older
   *  revision of the same attempt is dropped instead of appended twice. */
  liveAttempts = /* @__PURE__ */ new Map();
  constructor(host) {
    this.host = host;
  }
  /** Whether a turn is actively running for the chat (the working gate). */
  isWorking(chatId) {
    return this.cardStates.get(chatId)?.status === "working";
  }
  /** The chat's last completed output, or `undefined`. */
  lastOutput(chatId) {
    return this.lastOutputs.get(chatId);
  }
  /** The chat's last remembered prompt, or `undefined`. */
  lastPrompt(chatId) {
    return this.lastPrompts.get(chatId);
  }
  /** The chat's current card state, or `undefined` (no turn yet). */
  state(chatId) {
    return this.cardStates.get(chatId);
  }
  /** The chat's session-scoped stats accumulator (get-or-create). */
  sessionStatsFor(chatId) {
    let stats = this.sessionStatsByChat.get(chatId);
    if (stats === void 0) {
      stats = emptySessionStats();
      this.sessionStatsByChat.set(chatId, stats);
    }
    return stats;
  }
  /** Reset a chat's card state: no live card, no copy/retry targets. Used by
   *  /clear and /resume so the resumed/new conversation starts clean. */
  resetChat(chatId) {
    this.cardStates.delete(chatId);
    this.sessionStatsByChat.delete(chatId);
    this.lastOutputs.delete(chatId);
    this.lastPrompts.delete(chatId);
    this.pendingReactions.delete(chatId);
    this.pendingSteers.delete(chatId);
  }
  /** Drop all retained live and historical card state for one inactive chat. */
  evictChat(chatId) {
    this.resetChat(chatId);
    this.finishedRenders.delete(chatId);
    this.finishedOrder.delete(chatId);
    this.liveAttempts.delete(chatId);
  }
  /** Release all per-chat state when the plugin is disposed. */
  dispose() {
    this.cardStates.clear();
    this.sessionStatsByChat.clear();
    this.lastPrompts.clear();
    this.lastOutputs.clear();
    this.pendingReactions.clear();
    this.pendingSteers.clear();
    this.finishedRenders.clear();
    this.finishedOrder.clear();
    this.liveAttempts.clear();
  }
  /** Remember the prompt for the retry button. */
  rememberPrompt(chatId, text) {
    this.lastPrompts.set(chatId, text);
  }
  /** Register a steered message id (message-queue). Called by the bridge
   *  right before `agent.steer`; when the driver later emits that message's
   *  `user/message` event, the trace adds a steering row where it was
   *  injected. */
  noteSteer(chatId, messageId) {
    let set = this.pendingSteers.get(chatId);
    if (set === void 0) {
      set = /* @__PURE__ */ new Set();
      this.pendingSteers.set(chatId, set);
    }
    set.add(messageId);
  }
  /**
   * Begin a turn's card lifecycle: two-stage ack stage 1 (👀 on the accepted
   * message), enter the working state, and open the streaming card. Best
   * effort — a failed reaction or card post never blocks the turn.
   * @param chatId - the chat.
   * @param messageId - the accepted message id (ack target).
   * @param title - the streaming-card title.
   */
  async beginTurn(chatId, messageId, title) {
    this.liveAttempts.delete(chatId);
    this.host.logger.debug(`streaming beginTurn ${chatId}: message ${messageId} '${title}' (two-stage ack stage 1)`);
    const reactionId = await this.host.transport.addReaction(messageId, this.reactionEmojis().received).catch((error) => {
      this.host.logger.warn(`received reaction failed: ${String(error)}`);
      return void 0;
    });
    this.pendingReactions.set(chatId, { messageId, reactionId });
    this.cardStates.set(chatId, {
      title,
      content: "",
      rows: [],
      openThinkId: void 0,
      status: "working",
      collapsed: true,
      stopRequested: false,
      producedPaths: [],
      errorText: void 0
    });
    try {
      await this.host.cards.open(chatId, title);
    } catch (error) {
      this.host.logger.warn(`streaming card unavailable, continuing text-only: ${String(error)}`);
    }
  }
  /** Resolved reaction emojis (config overrides, botmux defaults). */
  reactionEmojis() {
    const reactions = this.host.reactions;
    return {
      received: reactions?.received ?? "GoGoGo",
      done: reactions?.done ?? "DONE",
      error: reactions?.error ?? "ERROR",
      stopped: reactions?.stopped ?? "ERROR"
    };
  }
  /**
   * The single render path of the card state machine: render the chat's
   * authoritative {@link ChatCardState} into the streaming card. A live
   * (working) card goes through the streaming manager; a finished (done /
   * error) card is re-patched in place. Deferred via a macrotask so the
   * card-callback ACK lands first — Lark can otherwise restore the
   * pre-click card (botmux rule), which is the root of the "card reverts
   * to working after any action" bugs.
   */
  syncCard(chatId) {
    const state = this.cardStates.get(chatId);
    if (state === void 0)
      return;
    if (state.status === "working") {
      this.host.cards.patch(chatId, this.snapshot(chatId, state));
      return;
    }
    const messageId = this.host.cards.lastMessageId(chatId);
    if (messageId === void 0)
      return;
    const snapshot = this.snapshot(chatId, state);
    this.rememberFinishedRender(chatId, messageId, snapshot);
    const card = buildCard(snapshot);
    setTimeout(() => {
      void this.host.transport.updateCard(messageId, card).catch((error) => {
        this.host.logger.warn(`streaming card sync failed: ${String(error)}`);
      });
    }, 0);
  }
  /** How many finished renders to keep per chat (bounding memory; only the
   *  recent history is realistically clicked). */
  static FINISHED_RENDER_LIMIT = 20;
  /**
   * Freeze the terminal render of the card that JUST finished, keyed by its
   * own message id. turn/end (and compaction/end) finalize WITHOUT a
   * syncCard, so the render must be captured here — relying on the syncCard
   * hook alone left a finished card that the user never re-touched with no
   * frozen render, and expand/collapse clicks on it were "unretained".
   * @param chatId - the chat whose turn ended.
   * @param state - the chat's authoritative state (already terminal).
   */
  captureFinishedRender(chatId, state) {
    const messageId = this.host.cards.lastMessageId(chatId);
    if (messageId === void 0)
      return;
    this.rememberFinishedRender(chatId, messageId, this.snapshot(chatId, state));
  }
  /** Record/refresh the frozen render for one finished card, bounded. */
  rememberFinishedRender(chatId, messageId, snapshot) {
    let perChat = this.finishedRenders.get(chatId);
    let order = this.finishedOrder.get(chatId);
    if (perChat === void 0 || order === void 0) {
      perChat = /* @__PURE__ */ new Map();
      order = [];
      this.finishedRenders.set(chatId, perChat);
      this.finishedOrder.set(chatId, order);
    }
    if (!order.includes(messageId)) {
      order.push(messageId);
      while (order.length > _StreamingCardController.FINISHED_RENDER_LIMIT) {
        const evicted = order.shift();
        if (evicted !== void 0)
          perChat.delete(evicted);
      }
    }
    perChat.set(messageId, { ...snapshot });
  }
  /**
   * Flip the collapsed bit on the frozen render of one historical finished
   * card and re-render exactly that message id.
   * @returns whether the card was found.
   */
  toggleHistoricalCard(chatId, messageId) {
    const frozen = this.finishedRenders.get(chatId)?.get(messageId);
    if (frozen === void 0)
      return false;
    const flipped = { ...frozen, collapsed: !frozen.collapsed };
    this.finishedRenders.get(chatId)?.set(messageId, flipped);
    this.host.logger.debug(`streaming toggle-rows ${chatId}: historical card ${messageId} -> ${flipped.collapsed ? "collapsed" : "expanded"}`);
    const card = buildCard(flipped);
    setTimeout(() => {
      void this.host.transport.updateCard(messageId, card).catch((error) => {
        this.host.logger.warn(`historical card sync failed: ${String(error)}`);
      });
    }, 0);
    return true;
  }
  /** Build the render snapshot from the authoritative state. */
  snapshot(chatId, state) {
    return {
      title: state.title,
      content: state.content,
      rows: state.rows,
      cwd: this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd,
      collapsed: state.collapsed,
      stopRequested: state.stopRequested,
      producedPaths: state.producedPaths,
      sessionStats: this.sessionStatsFor(chatId),
      status: state.status,
      prompt: this.lastPrompts.get(chatId),
      ...state.errorText !== void 0 ? { errorText: state.errorText } : {}
    };
  }
  /** Resolve action data by the exact card that was clicked. */
  actionSnapshot(chatId, messageId) {
    if (this.host.cards.lastMessageId(chatId) === messageId) {
      const state = this.cardStates.get(chatId);
      return state === void 0 ? void 0 : this.snapshot(chatId, state);
    }
    return this.finishedRenders.get(chatId)?.get(messageId);
  }
  /**
   * Two-stage ack, stage 2: remove the received reaction and add the
   * terminal one (done / error / stopped). Best-effort; failures log only.
   */
  async ackTurnEnd(chatId, status) {
    const pending = this.pendingReactions.get(chatId);
    if (pending === void 0)
      return;
    this.pendingReactions.delete(chatId);
    const terminal = status === "done" ? this.reactionEmojis().done : status === "stopped" ? this.reactionEmojis().stopped : this.reactionEmojis().error;
    if (pending.reactionId !== void 0) {
      await this.host.transport.removeReaction(pending.messageId, pending.reactionId).catch((error) => {
        this.host.logger.warn(`ack reaction remove failed: ${String(error)}`);
      });
    }
    await this.host.transport.addReaction(pending.messageId, terminal).catch((error) => {
      this.host.logger.warn(`ack reaction add failed: ${String(error)}`);
    });
  }
  /**
   * Render one live assistant-stream frame into the owning chat's card.
   *
   * dsh 0.1.5 stopped publishing in-flight model output as a session event
   * (`assistant/chunk` is gone): the loop now publishes process-local
   * `agent/assistant-stream` frames (`start` / `chunk` / `end`) and commits
   * the durable settlement (`assistant/message` or `assistant/attempt`)
   * separately. Frames carry the attempt id and a monotone `revision`
   * ("replacement restarts at 1"), so a frame from an older revision of the
   * current attempt is stale replay and must not be appended again — while a
   * `start` frame always opens a new publication and resets that baseline.
   *
   * @param sessionId - the session whose agent produced the frame.
   * @param frame - one ordered stream publication (start, chunk, or end).
   */
  handleAssistantStream(sessionId, frame) {
    const chatId = this.host.sessionMap.chatFor(sessionId);
    if (chatId === void 0) {
      this.host.logger.debug(`streaming assistant-stream ${frame.type} from session ${sessionId}: no chat mapped, ignored`);
      return;
    }
    const state = this.cardStates.get(chatId);
    if (state === void 0 || state.status !== "working")
      return;
    if (frame.type === "start") {
      this.liveAttempts.set(chatId, { attempt: frame.attemptId, revision: frame.revision });
      this.host.logger.debug(`streaming assistant-stream start ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision} turn ${frame.turn} step ${frame.step}`);
      return;
    }
    const live = this.liveAttempts.get(chatId);
    if (live !== void 0 && frame.attemptId === live.attempt && frame.revision < live.revision) {
      this.host.logger.debug(`streaming assistant-stream ${frame.type} ${chatId}: stale revision ${frame.revision} < ${live.revision}, ignored`);
      return;
    }
    this.liveAttempts.set(chatId, { attempt: frame.attemptId, revision: frame.revision });
    if (frame.type === "end") {
      settleOpenThink(state);
      this.host.logger.debug(`streaming assistant-stream end ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision}`);
      this.syncCard(chatId);
      return;
    }
    const chunk = frame.chunk;
    if (chunk === void 0)
      return;
    if (chunk.type === "text-delta") {
      state.content = capStreamContent(state.content + (chunk.text ?? ""));
      this.syncCard(chatId);
    } else if (chunk.type === "reasoning-delta") {
      if (state.openThinkId === void 0) {
        thinkRowSeq += 1;
        ensureThinkRow(state, `think-${thinkRowSeq}`);
      }
      const id = state.openThinkId;
      const index = state.rows.findIndex((row) => row.id === id);
      if (index >= 0 && state.rows[index]?.kind === "think") {
        const row = state.rows[index];
        state.rows[index] = { ...row, text: row.text + (chunk.text ?? "") };
      }
      this.syncCard(chatId);
    }
  }
  /**
   * Render one session event into the owning chat's streaming card.
   * @param sessionId - the session that produced the event.
   * @param event - the session event.
   */
  async handleEvent(sessionId, event) {
    const chatId = this.host.sessionMap.chatFor(sessionId);
    if (chatId === void 0) {
      this.host.logger.debug(`streaming event ${event.type} from session ${sessionId}: no chat mapped, ignored`);
      return;
    }
    this.host.logger.debug(`streaming event ${event.type} from session ${sessionId} -> chat ${chatId}`);
    if (isCompactionLifecycleEvent(event)) {
      await this.handleCompactionEvent(chatId, event);
      return;
    }
    let state = this.cardStates.get(chatId);
    if (state === void 0 || state.status !== "working") {
      if (event.type === "user/message" && event.data.source?.kind === "plugin" && typeof event.data.source.plugin === "string") {
        const plugin = event.data.source.plugin;
        this.host.logger.debug(`streaming agent-initiated card for chat ${chatId}: plugin '${plugin}'`);
        const title = plugin === "schedule" ? t("controller.reminder.title") : plugin === "compact" ? t("controller.info.compacting") : `\u23F0 ${plugin} notification`;
        this.cardStates.set(chatId, {
          title,
          content: "",
          rows: [],
          openThinkId: void 0,
          status: "working",
          collapsed: true,
          stopRequested: false,
          producedPaths: [],
          errorText: void 0
        });
        try {
          await this.host.cards.open(chatId, title);
        } catch (error) {
          this.host.logger.warn(`agent-initiated card unavailable: ${String(error)}`);
        }
        state = this.cardStates.get(chatId);
      }
      if (state === void 0 || state.status !== "working") {
        this.host.logger.debug(`streaming event ${event.type} for chat ${chatId}: ${state === void 0 ? "no card state" : `state is '${state.status}'`}`);
        return;
      }
    }
    switch (event.type) {
      case "user/message": {
        const steered = this.pendingSteers.get(chatId)?.delete(event.data.id) === true;
        if (steered) {
          this.host.logger.debug(`streaming steering ${chatId}: message ${event.data.id} injected at step boundary`);
          settleOpenThink(state);
          upsertRow(state, {
            kind: "steering",
            id: event.data.id,
            text: assistantText(event.data.content)
          });
          this.syncCard(chatId);
        }
        break;
      }
      case "turn/start": {
        const stats = this.sessionStatsFor(chatId);
        stats.turnCount += 1;
        this.host.logger.debug(`streaming turn/start ${chatId}: turn ${event.data.turn}`);
        if (this.host.resolveContextWindow !== void 0) {
          const cwd = this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd;
          void this.host.resolveContextWindow(chatId, sessionId, cwd).then((window) => {
            if (window !== void 0) {
              stats.contextWindow = window;
              if (state.status === "working")
                this.syncCard(chatId);
            }
          }).catch((error) => {
            this.host.logger.warn(`streaming context-window ${chatId}: resolve failed (${String(error)})`);
          });
        }
        break;
      }
      case "assistant/attempt": {
        settleOpenThink(state);
        this.host.logger.debug(`streaming assistant/attempt ${chatId}: turn ${event.data.turn} step ${event.data.step} streamed no surface message`);
        this.syncCard(chatId);
        break;
      }
      case "tool/call": {
        settleOpenThink(state);
        this.sessionStatsFor(chatId).toolCount += 1;
        this.host.logger.debug(`streaming tool/call ${chatId}: ${event.data.name} (${event.data.callId})`);
        const cwd = this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd;
        upsertRow(state, {
          kind: "tool",
          id: event.data.callId,
          name: event.data.name,
          status: "running",
          // The summary derives from the FULL arguments before truncation —
          // a long command must never render as its raw JSON envelope.
          summary: toolRowSummary(event.data.name, event.data.arguments, cwd),
          args: event.data.arguments,
          result: ""
        });
        this.syncCard(chatId);
        break;
      }
      case "tool/result": {
        const resultText = assistantText(event.data.message.content[0]?.content ?? []);
        const status = event.data.error !== void 0 ? "error" : "done";
        this.host.logger.debug(`streaming tool/result ${chatId}: call ${event.data.message.content[0]?.toolCallId ?? t("panel.view.unknownSession")} -> ${status}`);
        const index = state.rows.findIndex((row) => row.kind === "tool" && row.id === event.data.message.content[0]?.toolCallId);
        const target = index >= 0 ? index : (() => {
          for (let i = state.rows.length - 1; i >= 0; i -= 1) {
            const row = state.rows[i];
            if (row?.kind === "tool" && row.status === "running")
              return i;
          }
          return -1;
        })();
        const callRow = target >= 0 ? state.rows[target] : void 0;
        const meta = event.data.meta;
        if (meta !== void 0 && Array.isArray(meta.diffs)) {
          let path;
          if (meta.diffs.length > 0) {
            const first = meta.diffs[0];
            if (typeof first?.path === "string" && first.path !== "")
              path = first.path;
          } else {
            path = filePathFromArguments(callRow?.args);
          }
          if (path !== void 0 && path !== "" && !state.producedPaths.includes(path)) {
            state.producedPaths.push(path);
            this.host.logger.debug(`streaming produced-file ${chatId}: ${path} (${state.producedPaths.length} total)`);
          }
        }
        if (target >= 0 && state.rows[target]?.kind === "tool") {
          const row = state.rows[target];
          state.rows[target] = {
            ...row,
            status,
            result: resultText
          };
        }
        this.syncCard(chatId);
        break;
      }
      case "assistant/message": {
        settleOpenThink(state);
        state.content = capStreamContent(assistantText(event.data.message.content));
        const stats = this.sessionStatsFor(chatId);
        stats.stepCount += 1;
        accumulateTokenUsage(stats, event.data.usage);
        this.syncCard(chatId);
        break;
      }
      case "turn/end": {
        const status = event.data.reason.kind === "error" ? "error" : event.data.reason.kind === "aborted" ? "stopped" : "done";
        if (event.data.reason.kind === "error") {
          const error = event.data.reason.error;
          this.host.logger.error(`turn failed: ${error.code}: ${error.message}`);
          state.errorText = friendlyTurnError(error);
          if (error.message.includes("corrupt session log")) {
            this.host.logger.warn(`session log for chat ${chatId} is corrupt; rebinding a fresh session`);
            await this.host.sessionMap.remint(chatId);
          }
        } else {
          this.host.logger.info(`turn completed for chat ${chatId}`);
        }
        settleOpenThink(state);
        state.status = status;
        state.stopRequested = false;
        this.host.cards.patch(chatId, this.snapshot(chatId, state));
        await this.host.cards.finalize(chatId, status);
        this.captureFinishedRender(chatId, state);
        await this.ackTurnEnd(chatId, status);
        const finalText = state.content.trim();
        if (finalText !== "")
          this.lastOutputs.set(chatId, finalText);
        if (status === "error") {
          await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t("error.turnFailed", {
            error: state.errorText ?? t("error.unknown")
          })}`);
        }
        break;
      }
    }
  }
  /**
   * Render one compaction-lifecycle event into the chat's card. `/compact`
   * runs a durable transaction (compaction/start → compaction/summary →
   * compaction/end) that is NOT a turn — no turn/end follows it, so the
   * surface must open its own card at start and finalize it at end;
   * otherwise the chat is left permanently "working" (user report).
   * @param chatId - the owning chat.
   * @param event - the compaction lifecycle event.
   */
  async handleCompactionEvent(chatId, event) {
    this.host.logger.debug(`streaming compaction ${event.type} for chat ${chatId}`);
    switch (event.type) {
      case "compaction/start": {
        let state = this.cardStates.get(chatId);
        if (state === void 0 || state.status !== "working") {
          state = {
            title: t("controller.info.compacting"),
            content: "",
            rows: [],
            openThinkId: void 0,
            status: "working",
            collapsed: true,
            stopRequested: false,
            producedPaths: [],
            errorText: void 0
          };
          this.cardStates.set(chatId, state);
          try {
            await this.host.cards.open(chatId, t("controller.info.compacting"));
          } catch (error) {
            this.host.logger.warn(`compaction card unavailable: ${String(error)}`);
          }
        }
        break;
      }
      case "compaction/summary": {
        const state = this.cardStates.get(chatId);
        if (state !== void 0 && state.status === "working") {
          state.content = capStreamContent(typeof event.data.summary === "string" ? event.data.summary : "");
          this.syncCard(chatId);
        }
        break;
      }
      case "compaction/end": {
        const state = this.cardStates.get(chatId);
        if (state !== void 0 && state.status === "working") {
          const failed = event.data.error !== null && typeof event.data.error === "object";
          const status = failed ? "error" : "done";
          if (failed) {
            const message = event.data.error?.message ?? void 0;
            if (state.content.trim() === "") {
              state.content = message !== void 0 && typeof message === "string" ? `\u26A0\uFE0F ${message}` : t("controller.error.compactionFailed");
            }
          }
          state.status = status;
          state.stopRequested = false;
          this.host.cards.patch(chatId, this.snapshot(chatId, state));
          await this.host.cards.finalize(chatId, status);
          this.captureFinishedRender(chatId, state);
          await this.ackTurnEnd(chatId, status);
          const finalText = state.content.trim();
          if (finalText !== "")
            this.lastOutputs.set(chatId, finalText);
          if (status === "error") {
            await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t("controller.error.compactionFailedDetails")}`);
          }
        }
        break;
      }
    }
  }
  /**
   * Handle one streaming-card action (stop/copy/retry/row-details/
   * toggle-rows). These mutate the card state machine; the panel actions and
   * approval/question interactions stay in the Bridge.
   * @param action - the normalized card callback.
   */
  async handleStreamingAction(action) {
    this.host.logger.debug(`streaming action ${action.value.kind} on card ${action.messageId} (chat ${action.chatId})`);
    switch (action.value.kind) {
      case "stop": {
        if (this.host.cards.lastMessageId(action.chatId) !== action.messageId || !this.isWorking(action.chatId)) {
          this.host.logger.info(`stop ignored for stale card ${action.messageId} in ${action.chatId}`);
          await this.host.transport.sendText(action.chatId, t("controller.error.noTurnToStop"));
          return;
        }
        const sessionId = this.host.sessionMap.get(action.chatId);
        const agent = sessionId === void 0 ? void 0 : this.host.agentStore.get(sessionId);
        if (agent === void 0) {
          this.host.logger.info(`stop for chat ${action.chatId}: no live agent (stale card or restarted)`);
          await this.host.transport.sendText(action.chatId, t("controller.error.noSessionToStop"));
          return;
        }
        if (agent.status !== "running") {
          this.host.logger.info(`stop for chat ${action.chatId}: agent idle, nothing to stop`);
          await this.host.transport.sendText(action.chatId, t("controller.error.noTurnToStop"));
          return;
        }
        agent.cancel({ kind: "user" }, { keepInbox: true });
        this.host.logger.info(`stop requested for chat ${action.chatId}`);
        const state = this.cardStates.get(action.chatId);
        if (state !== void 0 && state.status === "working") {
          state.stopRequested = true;
          this.syncCard(action.chatId);
        }
        return;
      }
      case "copy": {
        const output = this.actionSnapshot(action.chatId, action.messageId)?.content?.trim();
        if (output !== void 0 && output !== "") {
          if (output.length > 2e4) {
            await this.host.transport.sendFile(action.chatId, "dsh-answer.txt", new TextEncoder().encode(output));
          } else {
            await this.host.transport.sendText(action.chatId, output);
          }
        } else {
          await this.host.transport.sendText(action.chatId, t("controller.info.nothingToCopy"));
        }
        return;
      }
      case "retry": {
        if (this.isWorking(action.chatId)) {
          await this.host.transport.sendText(action.chatId, t("command.error.turnRunning"));
          return;
        }
        const prompt = this.actionSnapshot(action.chatId, action.messageId)?.prompt;
        if (prompt === void 0 || prompt === "") {
          await this.host.transport.sendText(action.chatId, t("controller.info.nothingToRetryHint"));
          return;
        }
        const sessionId = await this.host.sessionMap.ensure(action.chatId);
        const cwd = this.host.sessionMap.cwdFor(action.chatId) ?? this.host.defaultCwd;
        const agent = await this.host.resolveAgent(action.chatId, sessionId, cwd);
        this.cardStates.set(action.chatId, {
          title: turnTitle(prompt),
          content: "",
          rows: [],
          openThinkId: void 0,
          status: "working",
          collapsed: true,
          stopRequested: false,
          producedPaths: [],
          errorText: void 0
        });
        try {
          await this.host.cards.open(action.chatId, turnTitle(prompt));
        } catch (error) {
          this.host.logger.warn(`retry card unavailable, continuing text-only: ${String(error)}`);
        }
        agent.followup(createSurfaceUserMessage({
          content: [{ type: "text", text: prompt }],
          source: { kind: "user" }
        }));
        return;
      }
      case "row-details": {
        const id = action.value.id;
        const row = (this.actionSnapshot(action.chatId, action.messageId)?.rows ?? []).find((r) => r.id === id);
        if (row === void 0) {
          this.host.logger.warn(`row details for unknown id ${id}`);
          return;
        }
        await this.host.transport.sendCard(action.chatId, buildRowDetailsCard(row));
        this.syncCard(action.chatId);
        return;
      }
      case "toggle-rows": {
        const liveMessageId = this.host.cards.lastMessageId(action.chatId);
        if (liveMessageId !== action.messageId) {
          if (this.toggleHistoricalCard(action.chatId, action.messageId))
            return;
          this.host.logger.warn(`toggle-rows ${action.chatId}: unretained card ${action.messageId} (not the live ${liveMessageId ?? "none"}) \u2014 ignored`);
          return;
        }
        const state = this.cardStates.get(action.chatId);
        if (state !== void 0) {
          state.collapsed = !state.collapsed;
          this.syncCard(action.chatId);
        } else {
          this.host.logger.warn(`toggle-rows ${action.chatId}: no state for live card ${action.messageId}`);
        }
        return;
      }
      case "send-produced": {
        const path = action.value.path;
        if (typeof path !== "string" || path === "") {
          this.host.logger.warn(`send-produced ${action.chatId}: missing path`);
          return;
        }
        const snapshot = this.actionSnapshot(action.chatId, action.messageId);
        if (snapshot === void 0 || !(snapshot.producedPaths ?? []).includes(path)) {
          this.host.logger.warn(`send-produced ${action.chatId}: path does not belong to card ${action.messageId}`);
          await this.host.transport.sendText(action.chatId, t("outbound.producedSendFailed", {
            path,
            message: "file is not attached to this card"
          }));
          return;
        }
        const cwd = this.host.sessionMap.cwdFor(action.chatId) ?? this.host.defaultCwd;
        try {
          const filePath = await resolveWorkspaceFile(cwd, path);
          const sent = await sendFileFromPath(this.host.transport, action.chatId, filePath, isImagePath(path));
          this.host.logger.debug(`send-produced ${action.chatId}: sent ${sent.kind} ${path} (${sent.bytes} bytes)`);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.host.logger.warn(`send-produced ${action.chatId} ${path}: failed (${msg})`);
          await this.host.transport.sendText(action.chatId, t("outbound.producedSendFailed", { path, message: msg }));
        }
        return;
      }
      case "send-log": {
        this.host.logger.debug(`send-log ${action.chatId}: exporting the dsh-feishu log`);
        try {
          await this.host.sendLogFile(action.chatId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          this.host.logger.warn(`send-log ${action.chatId}: failed (${msg})`);
          await this.host.transport.sendText(action.chatId, t("controller.error.logSendFailed", { message: msg }));
        }
        return;
      }
      default:
        return;
    }
  }
};

// src/directory.js
import { existsSync as existsSync2, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
function resolveDirectory(input) {
  const resolvedPath = resolvePath(input.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  if (!existsSync2(resolvedPath)) {
    return { ok: false, error: `directory does not exist: ${resolvedPath}` };
  }
  let isDir = false;
  try {
    isDir = statSync(resolvedPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir)
    return { ok: false, error: `not a directory: ${resolvedPath}` };
  return { ok: true, path: resolvedPath };
}

// src/model-args.js
function parseModelArg(raw) {
  const trimmed = raw.trim();
  const slash = trimmed.split("/");
  const parts = slash.length === 2 ? slash : trimmed.split(/\s+/);
  const provider = parts[0]?.trim();
  const model = parts[1]?.trim();
  if (provider === void 0 || provider === "" || model === void 0 || model === "") {
    return {
      ok: false,
      error: "usage: /model <provider>/<model> (e.g. /model deepseek-official/deepseek-v4-flash)"
    };
  }
  return { ok: true, selection: { provider, model } };
}

// src/model-switch.js
var refs = /* @__PURE__ */ new WeakMap();
function sessionSelectionFor(agentCtx) {
  let ref = refs.get(agentCtx);
  if (ref === void 0) {
    ref = { current: void 0, assembled: void 0 };
    refs.set(agentCtx, ref);
  }
  return ref;
}
function sessionSelection(agentCtx) {
  if (agentCtx === void 0)
    return void 0;
  return refs.get(agentCtx);
}
function applySessionModelSwitch(agentCtx, selection, logger) {
  if (agentCtx === void 0)
    return;
  sessionSelectionFor(agentCtx).current = selection;
  logger?.debug(`[feishu] native model switch accepted ${selection.provider}/${selection.model}`);
}

// src/session-export.js
function blockText(content) {
  return (content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}
function sessionExportLine(event) {
  switch (event.type) {
    case "user/message":
    case "message": {
      const message = event.data?.message;
      const role = message?.role ?? "user";
      const text = blockText(event.data?.content ?? message?.content);
      return text === "" ? "" : `## ${role}

${text}`;
    }
    case "assistant/message": {
      const text = blockText(event.data?.message?.content);
      return text === "" ? "" : `## assistant

${text}`;
    }
    case "tool/call": {
      const name3 = event.data?.name ?? "tool";
      const args = event.data?.arguments ?? "";
      const summary = args === "" ? name3 : `${name3}

\`\`\`json
${args}
\`\`\``;
      return `## tool

${summary}`;
    }
    case "tool/result": {
      const content = event.data?.message?.content;
      const nested = content?.[0]?.content;
      const text = blockText(nested ?? content);
      return text === "" ? "" : `\`\`\`
${text}
\`\`\``;
    }
    case "turn/end": {
      const kind = event.data?.reason?.kind ?? "completed";
      return `---

*turn ended: ${kind}*`;
    }
    default:
      return "";
  }
}
function buildSessionExport(events, title = void 0) {
  const header = [
    "# dsh-feishu session log",
    ...title === void 0 || title === "" ? [] : [`
> ${title}`],
    ""
  ].join("\n");
  const lines = events.map(sessionExportLine).filter((line) => line !== "");
  if (lines.length === 0)
    return `${header}
_(no content)_
`;
  return `${header}
${lines.join("\n\n")}
`;
}

// src/commands/surface.js
var HARNESS_COMMANDS = [
  {
    name: "goal",
    description: "Set or view the goal for a long-running task",
    usage: "<text>",
    buttonLabelKey: "command.cmd.goal.label"
  },
  {
    name: "compact",
    description: "Compact older conversation history",
    buttonLabelKey: "command.cmd.compact.label"
  },
  {
    name: "feedback",
    description: "Send feedback",
    usage: "<text>",
    buttonLabelKey: "command.cmd.feedback.label"
  }
];
var COMMAND_HELP_KEYS = {
  help: "command.help.help",
  panel: "command.help.panel",
  log: "command.help.log",
  group: "command.help.group",
  cancel: "command.help.cancel",
  cd: "command.help.cd",
  repo: "command.help.repo",
  workspaces: "command.help.workspaces",
  status: "command.help.status",
  "feishu-status": "command.help.feishuStatus",
  schedule: "command.help.schedule",
  model: "command.help.model",
  mode: "command.help.mode",
  export: "command.help.export",
  sessions: "command.help.sessions",
  resume: "command.help.resume",
  clear: "command.help.clear",
  new: "command.help.new",
  goal: "command.help.goal",
  compact: "command.help.compact",
  feedback: "command.help.feedback",
  permission: "command.help.permission",
  plan: "command.help.plan"
};
function planModeResultText(target, outcome) {
  switch (outcome) {
    case "committed":
      return target ? t("command.info.planOn") : t("command.info.planOff");
    case "queued":
      return target ? t("command.info.planEnterNextStep") : t("command.info.planLeaveNextStep");
    case "cancelled":
      return t("command.info.planEntryCancelled");
    case "noop":
      return target ? t("command.info.planAlreadyActive") : t("command.info.planAlreadyInactive");
  }
}
async function runHarnessCommand(host, invocation, name3) {
  if (host.executeCommand === void 0) {
    return {
      kind: "error",
      text: t("command.error.cmdUnavailableRegistry", { name: name3 })
    };
  }
  const agent = await host.ensureAgent(invocation.chatId);
  const result = await host.executeCommand(agent, `/${name3}${invocation.rawInput}`);
  if (result !== void 0)
    return result;
  return { kind: "error", text: t("command.error.cmdUnavailableDeployment", { name: name3 }) };
}
function mentionModeLabel(mode) {
  switch (mode) {
    case "always":
      return t("command.status.mention.always");
    case "never":
      return t("command.status.mention.never");
    case "ambient":
      return t("command.status.mention.ambient");
    case "topic":
      return t("command.status.mention.topic");
    default:
      return t("command.status.mention.always");
  }
}
function registerSurfaceCommands(commands, host) {
  const options = host;
  commands.register({
    name: "help",
    description: "List all surface commands",
    category: "system",
    buttonLabel: t("command.cmd.help.label"),
    handler: () => {
      const lines = commands.list().map((command) => {
        const helpKey = COMMAND_HELP_KEYS[command.name];
        return `/${command.name}${command.usage === void 0 ? "" : ` ${command.usage}`} \u2014 ${helpKey === void 0 ? command.description : t(helpKey)}`;
      }).join("\n");
      return {
        kind: "success",
        text: `${t("command.help.title")}
${lines}

${t("command.help.hint")}`
      };
    }
  });
  commands.register({
    name: "panel",
    description: "Open the control panel card (all commands as buttons)",
    category: "system",
    hiddenFromPanel: true,
    handler: async (invocation) => {
      await options.openPanel(invocation.chatId);
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "log",
    description: "Send the dsh-feishu log file to this chat",
    category: "system",
    buttonLabel: t("command.cmd.log.label"),
    handler: (invocation) => options.sendLog(invocation.chatId)
  });
  commands.register({
    name: "group",
    description: "Create a group chat with you and the bot",
    usage: "<name>",
    category: "chat",
    buttonLabel: t("command.cmd.group.label"),
    handler: async (invocation) => {
      if (invocation.rawInput.trim() === "") {
        await options.pushPanel(invocation.chatId, { kind: "input", command: "group" });
        return { kind: "success", text: "" };
      }
      const name3 = invocation.rawInput.trim() || "dsh-feishu";
      try {
        const { chatId } = await options.transport.createGroup(name3, [invocation.senderOpenId]);
        return { kind: "success", text: t("command.info.groupCreated", { name: name3, chatId }) };
      } catch (error) {
        return {
          kind: "error",
          text: t("command.error.groupCreateFailed", { detail: String(error) })
        };
      }
    }
  });
  commands.register({
    name: "cancel",
    description: "Stop the current turn",
    category: "session",
    buttonLabel: t("command.cmd.cancel.label"),
    handler: (invocation) => {
      const sessionId = options.sessionMap.get(invocation.chatId);
      const agent = sessionId === void 0 ? void 0 : options.agentStore.get(sessionId);
      if (agent !== void 0) {
        agent.cancel({ kind: "user" }, { keepInbox: true });
        return { kind: "success", text: t("command.result.stopped") };
      }
      return { kind: "error", text: t("command.error.noSessionStop") };
    }
  });
  commands.register({
    name: "cd",
    description: "Set this chat\u2019s working directory (session restarts in it)",
    usage: "<path>",
    category: "session",
    buttonLabel: t("command.cmd.cd.label"),
    handler: async (invocation) => {
      const target = invocation.rawInput.trim();
      if (target === "") {
        await options.pushPanel(invocation.chatId, { kind: "input", command: "cd" });
        return { kind: "success", text: "" };
      }
      const resolved = resolveDirectory(target);
      if (!resolved.ok)
        return { kind: "error", text: resolved.error };
      await options.sessionMap.setCwd(invocation.chatId, resolved.path);
      await options.sessionMap.remint(invocation.chatId);
      options.resetChat(invocation.chatId);
      return {
        kind: "success",
        text: t("command.info.cwdSetRestart", { path: resolved.path })
      };
    }
  });
  commands.register({
    name: "repo",
    description: "Pick a project directory (bare scans the default roots; /repo <path> scans that path)",
    usage: "[path]",
    category: "session",
    buttonLabel: t("command.cmd.repo.label"),
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      let roots;
      if (raw !== "") {
        const resolved = resolveDirectory(raw);
        if (!resolved.ok)
          return { kind: "error", text: resolved.error };
        roots = [resolved.path];
      }
      await options.pushPanel(invocation.chatId, {
        kind: "picker",
        picker: "repo",
        page: 0,
        ...roots === void 0 ? {} : { roots }
      });
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "workspaces",
    description: "List and manage DSH workspaces; /workspaces <path> adds and switches to that directory",
    usage: "[path]",
    category: "session",
    buttonLabel: t("command.cmd.workspaces.label"),
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      if (raw !== "") {
        const resolved = resolveDirectory(raw);
        if (!resolved.ok)
          return { kind: "error", text: resolved.error };
        const registry = options.getWorkspaceRegistry?.();
        if (registry !== void 0) {
          try {
            const existing = await registry.resolveByPath(resolved.path);
            const workspace = existing ?? await registry.create(resolved.path);
            await options.sessionMap.setCwd(invocation.chatId, workspace.path ?? resolved.path);
            await options.sessionMap.remint(invocation.chatId);
            options.resetChat(invocation.chatId);
            return {
              kind: "success",
              text: t(existing === void 0 ? "panel.action.workspaceAdded" : "panel.action.workspaceSelected", {
                name: workspace.title ?? resolved.path,
                path: workspace.path ?? resolved.path
              })
            };
          } catch (error) {
            return {
              kind: "error",
              text: t("panel.action.workspaceAddFailed", {
                message: error instanceof Error ? error.message : String(error)
              })
            };
          }
        }
        await options.pushPanel(invocation.chatId, { kind: "picker", picker: "workspace", page: 0, roots: [resolved.path] });
        return { kind: "success", text: "" };
      }
      await options.pushPanel(invocation.chatId, { kind: "picker", picker: "workspace", page: 0 });
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "status",
    description: "Show this chat\u2019s session status",
    category: "system",
    buttonLabel: t("command.cmd.status.label"),
    handler: async (invocation) => {
      const sessionId = options.sessionMap.get(invocation.chatId);
      const agent = sessionId === void 0 ? void 0 : options.agentStore.get(sessionId);
      const output = options.lastOutput(invocation.chatId);
      const cwd = options.sessionMap.cwdFor(invocation.chatId);
      let workspace = cwd ?? t("command.status.unknown");
      if (cwd !== void 0) {
        try {
          const registered = await options.getWorkspaceRegistry?.()?.resolveByPath(cwd);
          if (registered !== void 0) {
            workspace = `${registered.title ?? cwd} (${registered.path ?? cwd})`;
          }
        } catch (error) {
          options.logger.warn(`status workspace lookup failed: ${String(error)}`);
        }
      }
      const model = options.currentModelSelection?.(invocation.chatId) ?? t("command.status.unknown");
      const mode = await options.currentAgentPreset?.(invocation.chatId) ?? t("command.status.unknown");
      const lines = [
        t("command.status.chat", { id: invocation.chatId }),
        t("command.status.session", {
          id: sessionId === void 0 ? t("command.status.sessionNone") : sessionId
        }),
        t("command.status.workspace", { workspace }),
        t("command.status.model", { model }),
        t("command.status.mode", { mode }),
        t("command.status.agent", {
          state: agent !== void 0 ? t("command.status.agentLive") : t("command.status.agentIdle")
        }),
        t("command.status.lastOutput", {
          summary: output === void 0 ? t("command.status.lastOutputNone") : t("command.status.lastOutputChars", { count: output.length })
        }),
        t("command.status.mentionMode", { mode: mentionModeLabel(options.groupMentionMode) })
      ];
      return { kind: "success", text: lines.join("\n") };
    }
  });
  commands.register({
    name: "feishu-status",
    description: "Show the surface diagnostic card (connection, sessions, activity)",
    category: "system",
    buttonLabel: t("command.cmd.feishuStatus.label"),
    handler: async (invocation) => {
      const raw = options.transport.connectionState?.();
      const connection = options.transportMode === "memory" ? "memory" : raw ?? "unknown";
      await options.transport.sendCard(invocation.chatId, buildStatusCard({
        appId: options.appId ?? t("status.notConfigured"),
        connection,
        sessionCount: options.sessionMap.size,
        lastInboundAt: options.lastInboundAt
      }));
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "schedule",
    description: "List active reminders for this chat",
    category: "system",
    buttonLabel: t("command.cmd.schedule.label"),
    handler: async (invocation) => {
      const sessionId = options.sessionMap.get(invocation.chatId);
      if (sessionId === void 0) {
        return { kind: "error", text: t("command.error.noSession") };
      }
      if (options.listSchedules === void 0) {
        return {
          kind: "error",
          text: t("command.error.scheduleUnavailable")
        };
      }
      try {
        const active3 = await options.listSchedules(sessionId);
        if (active3.length === 0) {
          return {
            kind: "success",
            text: t("command.info.noReminders")
          };
        }
        const now = Date.now();
        const lines = active3.map((record) => {
          const state = now >= Date.parse(record.scheduledAt) ? t("command.schedule.state.overdue") : t("command.schedule.state.scheduled");
          const prompt = record.prompt === "" ? t("status.noPrompt") : record.prompt;
          let rule;
          switch (record.kind) {
            case "after":
              rule = t("command.schedule.rule.after", { seconds: record.afterSeconds });
              break;
            case "at":
              rule = t("command.schedule.rule.at", { at: record.scheduledAt });
              break;
            case "every":
              rule = t("command.schedule.rule.every", { seconds: record.everySeconds });
              break;
            case "daily":
              rule = t("command.schedule.rule.daily", {
                time: record.time ?? "",
                timeZone: record.timeZone ?? ""
              });
              break;
            case "weekly": {
              const weekdays = (record.weekdays ?? []).map((day) => day >= 1 && day <= 7 ? t(`command.schedule.weekday.${day}`) : String(day)).join(", ");
              rule = t("command.schedule.rule.weekly", {
                weekdays,
                time: record.time ?? "",
                timeZone: record.timeZone ?? ""
              });
              break;
            }
            case "cron":
              rule = t("command.schedule.rule.cron", {
                expression: record.expression ?? "",
                timeZone: record.timeZone ?? ""
              });
              break;
            default:
              rule = t("command.schedule.rule.at", { at: record.scheduledAt });
              break;
          }
          return `${rule} \xB7 ${prompt} (${state})`;
        });
        return { kind: "success", text: `${t("command.schedule.title")}
${lines.join("\n")}` };
      } catch (error) {
        options.logger.warn(`schedule listing unavailable: ${String(error)}`);
        return {
          kind: "error",
          text: t("command.error.scheduleFallback")
        };
      }
    }
  });
  commands.register({
    name: "model",
    description: "Switch this session\u2019s model (bare opens the picker); /model <provider>/<model> switches directly",
    usage: "<provider/model>",
    category: "system",
    buttonLabel: t("command.cmd.model.label"),
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      if (raw === "") {
        if (options.llm !== void 0) {
          await options.pushPanel(invocation.chatId, { kind: "picker", picker: "model", page: 0 });
          return { kind: "success", text: "" };
        }
        const live = options.liveAgent(invocation.chatId);
        const switched = sessionSelection(live?.ctx)?.current;
        const liveSelection = switched !== void 0 ? { provider: switched.provider, model: switched.model } : live !== void 0 && live.options?.provider !== void 0 && live.options?.model !== void 0 ? { provider: live.options.provider, model: live.options.model } : void 0;
        const selection = liveSelection ?? options.agentDefaultModel?.currentSelection();
        if (selection === void 0) {
          return {
            kind: "error",
            text: t("command.error.modelSelectionUnavailable")
          };
        }
        const effort = selection.reasoningEffort === void 0 ? "" : t("status.effortSuffix", { effort: selection.reasoningEffort });
        return {
          kind: "success",
          text: t("command.info.modelLine", {
            selection: `${selection.provider} \xB7 ${selection.model}`,
            effort
          })
        };
      }
      if (options.isWorking(invocation.chatId)) {
        return { kind: "error", text: t("command.error.turnRunning") };
      }
      const parsed = parseModelArg(raw);
      if (!parsed.ok)
        return { kind: "error", text: parsed.error };
      const selected = await options.selectModel(invocation.chatId, parsed.selection);
      return {
        kind: "success",
        text: t("command.info.modelSet", {
          selection: `${selected.provider} \xB7 ${selected.model}`
        })
      };
    }
  });
  commands.register({
    name: "mode",
    description: "Choose the Agent mode for a new conversation (standard, Codex, Claude Code, or a custom preset)",
    usage: "[preset]",
    category: "system",
    buttonLabel: t("command.cmd.mode.label"),
    handler: async (invocation) => {
      const preset = invocation.rawInput.trim();
      if (preset === "") {
        if (options.agentPresets === void 0) {
          return { kind: "error", text: t("panel.action.agentPresetUnavailable") };
        }
        await options.pushPanel(invocation.chatId, {
          kind: "picker",
          picker: "agent-preset",
          page: 0
        });
        return { kind: "success", text: "" };
      }
      return options.selectAgentPreset(invocation.chatId, preset);
    }
  });
  commands.register({
    name: "export",
    description: "Export this chat\u2019s session log as a file",
    category: "system",
    buttonLabel: t("command.cmd.export.label"),
    handler: async (invocation) => {
      const sessionId = options.sessionMap.get(invocation.chatId);
      if (sessionId === void 0) {
        return { kind: "error", text: t("command.error.exportNoSession") };
      }
      if (options.readSession === void 0) {
        return {
          kind: "error",
          text: t("command.error.exportUnavailable")
        };
      }
      try {
        const log = await options.readSession(sessionId);
        const transcript = buildSessionExport(log.events);
        const fileName = `session-${sessionId}.md`;
        await options.transport.sendFile(invocation.chatId, fileName, new TextEncoder().encode(transcript));
        return {
          kind: "success",
          text: t("command.info.exportedEvents", { count: log.events.length, file: fileName })
        };
      } catch (error) {
        options.logger.warn(`session export failed: ${String(error)}`);
        const detail = String(error);
        const scopeHint = detail.includes("im:resource") ? t("inbound.unavailableUploadScope") : "";
        return { kind: "error", text: t("command.error.exportFailed", { detail }) + scopeHint };
      }
    }
  });
  commands.register({
    name: "sessions",
    description: "List saved sessions and act on one in this chat",
    category: "session",
    buttonLabel: t("command.cmd.sessions.label"),
    handler: async (invocation) => {
      await options.pushPanel(invocation.chatId, { kind: "sessions", archived: false });
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "resume",
    description: "Resume a saved session (bare opens the session list to pick one)",
    usage: "<id>",
    category: "session",
    buttonLabel: t("command.cmd.resume.label"),
    // The Sessions button owns the list/detail flow; a separate resume
    // button is redundant (user report).
    hiddenFromPanel: true,
    handler: async (invocation) => {
      const target = invocation.rawInput.trim();
      if (target === "") {
        await options.pushPanel(invocation.chatId, { kind: "sessions", archived: false });
        return { kind: "success", text: "" };
      }
      const result = await options.resumeSession(invocation.chatId, target);
      return result;
    }
  });
  const startFresh = async (invocation) => {
    if (options.isWorking(invocation.chatId)) {
      return { kind: "error", text: t("command.error.turnRunning") };
    }
    if (options.sessionMap.get(invocation.chatId) === void 0) {
      return { kind: "error", text: t("command.error.nothingToClear") };
    }
    await options.sessionMap.remint(invocation.chatId);
    options.resetChat(invocation.chatId);
    return {
      kind: "success",
      text: t("command.info.newConversation")
    };
  };
  commands.register({
    name: "clear",
    description: "Start a fresh conversation (previous session stays saved)",
    category: "session",
    buttonLabel: t("command.cmd.clear.label"),
    // /new IS the panel button; /clear stays a slash-only alias (the two
    // commands are the same action — duplicate buttons confuse (user report)).
    hiddenFromPanel: true,
    handler: startFresh
  });
  commands.register({
    name: "new",
    description: "Start a new conversation (alias of /clear)",
    category: "session",
    buttonLabel: t("command.cmd.new.label"),
    handler: startFresh
  });
  for (const spec of HARNESS_COMMANDS) {
    commands.register({
      name: spec.name,
      description: spec.description,
      ...spec.usage === void 0 ? {} : { usage: spec.usage },
      category: "system",
      buttonLabel: t(spec.buttonLabelKey),
      handler: async (invocation) => {
        if (invocation.rawInput.trim() === "" && (spec.name === "goal" || spec.name === "feedback")) {
          await options.pushPanel(invocation.chatId, { kind: "input", command: spec.name });
          return { kind: "success", text: "" };
        }
        if (options.isWorking(invocation.chatId)) {
          return { kind: "error", text: t("command.error.turnRunning") };
        }
        if (options.executeCommand === void 0) {
          return {
            kind: "error",
            text: t("command.error.cmdUnavailableRegistry", { name: spec.name })
          };
        }
        const agent = await options.ensureAgent(invocation.chatId);
        const result = await options.executeCommand(agent, `/${spec.name}${invocation.rawInput}`);
        if (result !== void 0)
          return result;
        return {
          kind: "error",
          text: t("command.error.cmdUnavailableDeployment", { name: spec.name })
        };
      }
    });
  }
  commands.register({
    name: "permission",
    description: "Switch the permission preset \u2014 sandbox mode + approval policy",
    usage: "<preset>",
    category: "system",
    buttonLabel: t("command.cmd.permission.label"),
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      if (raw !== "")
        return runHarnessCommand(options, invocation, "permission");
      if (options.isWorking(invocation.chatId)) {
        return { kind: "error", text: t("command.error.turnRunning") };
      }
      if (options.permissionPresets === void 0) {
        options.logger.warn("[feishu] permissionPresets service unavailable; /permission degraded to report");
        return runHarnessCommand(options, invocation, "permission");
      }
      await options.pushPanel(invocation.chatId, {
        kind: "picker",
        picker: "permission",
        page: 0
      });
      return { kind: "success", text: "" };
    }
  });
  commands.register({
    name: "plan",
    description: "Enter or leave plan mode (bare toggles; /plan on|off sets it)",
    usage: "[on|off]",
    category: "system",
    buttonLabel: t("command.cmd.plan.label"),
    handler: async (invocation) => {
      const raw = invocation.rawInput.trim();
      const explicit = raw === "on" ? true : raw === "off" ? false : void 0;
      if (explicit === void 0 && raw !== "") {
        return runHarnessCommand(options, invocation, "plan");
      }
      if (options.isWorking(invocation.chatId)) {
        return { kind: "error", text: t("command.error.turnRunning") };
      }
      const planMode = options.planMode;
      if (planMode === void 0) {
        options.logger.warn("[feishu] planMode service unavailable; bare /plan degraded to harness behavior");
        return runHarnessCommand(options, invocation, "plan");
      }
      const agent = await options.ensureAgent(invocation.chatId);
      const state = planMode.get(agent);
      const target = explicit ?? !(state.pending ?? state.active);
      const outcome = planMode.set(agent, target);
      return { kind: "success", text: planModeResultText(target, outcome) };
    }
  });
}

// src/commands.js
function parseSlash(line) {
  if (!line.startsWith("/"))
    return void 0;
  const match = /^\/([A-Za-z0-9_-]+)([\s\S]*)$/.exec(line);
  if (match === null || match[1] === void 0)
    return void 0;
  return { name: match[1].toLowerCase(), rawInput: match[2] ?? "" };
}
function parseQuickAction(line) {
  const key = line.trim().toLocaleLowerCase();
  const command = QUICK_ACTIONS[key];
  return command === void 0 ? void 0 : { name: command, rawInput: "" };
}
var QUICK_ACTIONS = Object.freeze({
  help: "panel",
  menu: "panel",
  panel: "panel",
  "\u5E2E\u52A9": "panel",
  "\u83DC\u5355": "panel",
  "\u9762\u677F": "panel",
  "\u64CD\u4F5C\u9762\u677F": "panel",
  "\u5DE5\u4F5C\u533A": "workspaces",
  "\u5207\u6362\u5DE5\u4F5C\u533A": "workspaces",
  "\u9009\u62E9\u5DE5\u4F5C\u533A": "workspaces",
  "\u6DFB\u52A0\u5DE5\u4F5C\u533A": "workspaces",
  "\u65B0\u5EFA\u5DE5\u4F5C\u533A": "workspaces",
  "\u4F1A\u8BDD": "sessions",
  "\u4F1A\u8BDD\u5217\u8868": "sessions",
  "\u4F1A\u8BDD\u7BA1\u7406": "sessions",
  "\u5207\u6362\u4F1A\u8BDD": "sessions",
  "\u65B0\u4F1A\u8BDD": "new",
  "\u65B0\u5BF9\u8BDD": "new",
  "\u6A21\u578B": "model",
  "\u5207\u6362\u6A21\u578B": "model",
  "\u6743\u9650": "permission",
  "\u6743\u9650\u8BBE\u7F6E": "permission",
  "\u8BA1\u5212\u6A21\u5F0F": "plan",
  "\u63D0\u9192": "schedule",
  "\u72B6\u6001": "status",
  "\u63D2\u4EF6\u72B6\u6001": "feishu-status",
  "\u505C\u6B62": "cancel",
  "\u5BFC\u51FA\u4F1A\u8BDD": "export",
  workspaces: "workspaces",
  sessions: "sessions",
  "new chat": "new",
  model: "model",
  mode: "mode",
  "\u6A21\u5F0F": "mode",
  "\u667A\u80FD\u4F53\u6A21\u5F0F": "mode",
  "\u5207\u6362\u6A21\u5F0F": "mode",
  permissions: "permission",
  status: "status"
});
var CommandRegistry = class {
  byName = /* @__PURE__ */ new Map();
  order = [];
  /** Register a command; a duplicate name replaces the previous entry. */
  register(command) {
    if (!this.byName.has(command.name))
      this.order.push(command);
    this.byName.set(command.name, command);
  }
  /** All commands, in registration order. */
  list() {
    return this.order;
  }
  /** One command by name, or `undefined`. */
  find(name3) {
    return this.byName.get(name3);
  }
};

// src/log-file.js
import { existsSync as existsSync3, readFileSync } from "node:fs";
import { join as join2 } from "node:path";
function logFilePath(dataDir) {
  return join2(dataDir, "logs", "dsh-feishu.log");
}
function readLogFile(dataDir) {
  const path = logFilePath(dataDir);
  if (!existsSync3(path)) {
    return { ok: false, error: `no dsh-feishu log at ${path} (writing it needs a running turn)` };
  }
  try {
    const buffer = readFileSync(path);
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
    return { ok: true, content: new Uint8Array(buffer), name: `dsh-feishu-${stamp}.log` };
  } catch (error) {
    return { ok: false, error: `could not read the dsh-feishu log at ${path}: ${String(error)}` };
  }
}

// src/message-dedup.js
var MessageDeduplicator = class {
  capacity;
  seen = /* @__PURE__ */ new Set();
  committed = /* @__PURE__ */ new Set();
  order = [];
  /**
   * @param capacity - maximum remembered ids; oldest ids evict beyond it.
   */
  constructor(capacity = 4096) {
    this.capacity = capacity;
  }
  /**
   * Claim an id: `true` the first time, `false` on every repeat.
   * @param messageId - the Feishu message id to claim.
   * @returns whether the id was not seen before (i.e. should be processed).
   */
  claim(messageId) {
    if (this.seen.has(messageId))
      return false;
    this.seen.add(messageId);
    this.order.push(messageId);
    if (this.order.length > this.capacity) {
      const evicted = this.order.shift();
      if (evicted !== void 0)
        this.seen.delete(evicted);
      if (evicted !== void 0)
        this.committed.delete(evicted);
    }
    return true;
  }
  /** Mark a successful claim as durable. */
  commit(messageId) {
    if (!this.seen.has(messageId))
      return false;
    this.committed.add(messageId);
    return true;
  }
  /** Release a failed in-flight claim so the event may be retried. */
  release(messageId) {
    if (!this.seen.delete(messageId))
      return false;
    this.committed.delete(messageId);
    const index = this.order.indexOf(messageId);
    if (index >= 0)
      this.order.splice(index, 1);
    return true;
  }
  /** Restore committed ids from durable state, oldest first. */
  restore(messageIds) {
    for (const messageId of messageIds) {
      if (typeof messageId === "string" && messageId !== "") {
        if (this.claim(messageId))
          this.commit(messageId);
      }
    }
  }
  /** Ids in eviction order for durable snapshots. */
  snapshot() {
    return this.order.filter((messageId) => this.committed.has(messageId));
  }
  /** Number of distinct ids currently remembered. */
  get size() {
    return this.seen.size;
  }
};

// src/panel/actions/ActionRegistry.js
var PanelAction = class {
  /**
   * Whether THIS invocation is allowed while a turn runs. Defaults to the
   * static {@link allowedWhileWorking}; command-family actions consult the
   * per-command allowed set (the same ALLOWED_WHILE_WORKING the slash line
   * uses), so e.g. the `help` button stays usable mid-turn while `export`
   * is refused.
   * @param ctx - the action context.
   * @param action - the normalized card callback.
   */
  isAllowedWhileWorking(_ctx, _action) {
    return this.allowedWhileWorking;
  }
  /**
   * Whether this invocation only NAVIGATES (push/replace/pop) — no busy
   * placeholder, no result card, no completion exit. Navigation is the whole
   * action; `showPanel` already posts Loading for async views.
   * @returns true for this invocation (may depend on the action payload).
   */
  isTransition(_ctx, _action) {
    return false;
  }
  /** The panel header title shown on the operating placeholder. */
  busyTitle(_ctx, _action) {
    return t("panel.title");
  }
  /**
   * The lifecycle template. Subclasses implement {@link work}/{@link finish}
   * (or {@link transition}); the transition → gate → busy → work → result →
   * exit order is fixed here. Transitions (pure navigation, e.g. opening a
   * sub-view) bypass the working-state gate — matching the original semantics
   * where palette sub-view routes never refused; the gate applies only to
   * mutations.
   * @param ctx - the action context.
   * @param action - the normalized card callback.
   */
  async run(ctx, action) {
    if (this.isTransition(ctx, action)) {
      ctx.services.logger.debug(`panel action ${this.kind}: transition on card ${action.messageId} (chat ${action.chatId})`);
      await this.transition?.(ctx, action);
      return;
    }
    if (ctx.isWorking(action.chatId) && !this.isAllowedWhileWorking(ctx, action)) {
      ctx.services.logger.debug(`panel action ${this.kind}: refused while working (chat ${action.chatId})`);
      await ctx.replyText(action.chatId, t("command.error.turnRunningShort"));
      return;
    }
    ctx.services.logger.debug(`panel action ${this.kind}: operation on card ${action.messageId} (chat ${action.chatId})`);
    await ctx.runPanelOperation(action.chatId, this.busyTitle(ctx, action), () => this.work?.(ctx, action), () => this.finish?.(ctx, action) ?? Promise.resolve());
  }
};
var PanelActionRegistry = class {
  actions = /* @__PURE__ */ new Map();
  /** Register an action; a duplicate kind replaces the previous entry. */
  register(action) {
    this.actions.set(action.kind, action);
  }
  /** All registered kinds (for tests / diagnostics). */
  kinds() {
    return [...this.actions.keys()];
  }
  /** Dispatch one card action; unknown kinds log and no-op. */
  async handle(ctx, action) {
    const kind = action.value.kind;
    const handler = kind === void 0 ? void 0 : this.actions.get(kind);
    if (handler === void 0) {
      ctx.services.logger.warn(`unknown card action kind: ${kind ?? "(missing)"}`);
      return;
    }
    await handler.run(ctx, action);
  }
};

// src/panel/types.js
function isPanelInputCommand(value) {
  return value === "cd" || value === "group" || value === "goal" || value === "feedback" || value === "rename-session" || value === "add-workspace" || value === "rename-workspace" || value === "find-session" || value === "find-workspace";
}
var PANEL_INPUT_SPEC = {
  cd: {
    fieldName: "path",
    titleKey: "command.input.cd.title",
    hintKey: "command.input.cd.hint",
    placeholderKey: "command.input.cd.placeholder",
    submitKey: "command.input.cd.submit"
  },
  group: {
    fieldName: "name",
    titleKey: "command.input.group.title",
    hintKey: "command.input.group.hint",
    placeholderKey: "command.input.group.placeholder",
    submitKey: "command.input.group.submit"
  },
  goal: {
    fieldName: "goal",
    titleKey: "command.input.goal.title",
    hintKey: "command.input.goal.hint",
    placeholderKey: "command.input.goal.placeholder",
    submitKey: "command.input.goal.submit"
  },
  feedback: {
    fieldName: "feedback",
    titleKey: "command.input.feedback.title",
    hintKey: "command.input.feedback.hint",
    placeholderKey: "command.input.feedback.placeholder",
    submitKey: "command.input.feedback.submit"
  },
  "rename-session": {
    fieldName: "title",
    titleKey: "command.input.rename-session.title",
    hintKey: "command.input.rename-session.hint",
    placeholderKey: "command.input.rename-session.placeholder",
    submitKey: "command.input.rename-session.submit"
  },
  "add-workspace": {
    fieldName: "path",
    titleKey: "command.input.add-workspace.title",
    hintKey: "command.input.add-workspace.hint",
    placeholderKey: "command.input.add-workspace.placeholder",
    submitKey: "command.input.add-workspace.submit"
  },
  "rename-workspace": {
    fieldName: "title",
    titleKey: "command.input.rename-workspace.title",
    hintKey: "command.input.rename-workspace.hint",
    placeholderKey: "command.input.rename-workspace.placeholder",
    submitKey: "command.input.rename-workspace.submit"
  },
  "find-session": {
    fieldName: "query",
    titleKey: "command.input.find-session.title",
    hintKey: "command.input.find-session.hint",
    placeholderKey: "command.input.find-session.placeholder",
    submitKey: "command.input.find-session.submit"
  },
  "find-workspace": {
    fieldName: "query",
    titleKey: "command.input.find-workspace.title",
    hintKey: "command.input.find-workspace.hint",
    placeholderKey: "command.input.find-workspace.placeholder",
    submitKey: "command.input.find-workspace.submit"
  }
};
function panelInputCopy(command) {
  const spec = PANEL_INPUT_SPEC[command];
  return {
    fieldName: spec.fieldName,
    title: t(spec.titleKey),
    hint: t(spec.hintKey),
    placeholder: t(spec.placeholderKey),
    submitLabel: t(spec.submitKey)
  };
}
var PANEL_CONFIRM_SPEC = {
  clear: {
    titleKey: "command.confirm.clear.title",
    messageKey: "command.confirm.clear.message",
    confirmKey: "command.confirm.clear.submit"
  },
  compact: {
    titleKey: "command.confirm.compact.title",
    messageKey: "command.confirm.compact.message",
    confirmKey: "command.confirm.compact.submit"
  }
};
function panelConfirmCopy(command) {
  const spec = PANEL_CONFIRM_SPEC[command];
  return {
    title: t(spec.titleKey),
    message: t(spec.messageKey),
    confirmLabel: t(spec.confirmKey)
  };
}

// src/panel/actions/CommandActions.js
function runCommand(chatId, operatorOpenId, command, rawInput) {
  return command.handler({ chatId, senderOpenId: operatorOpenId, rawInput });
}
function subViewFor(name3) {
  if (name3 === "cd" || name3 === "group" || name3 === "goal" || name3 === "feedback") {
    return { view: "input", command: name3 };
  }
  if (name3 === "sessions")
    return { view: "sessions" };
  if (name3 === "repo" || name3 === "model" || name3 === "permission" || name3 === "workspaces") {
    return { view: "picker", picker: name3 === "workspaces" ? "workspace" : name3 };
  }
  if (name3 === "mode")
    return { view: "picker", picker: "agent-preset" };
  if (name3 === "clear" || name3 === "compact")
    return { view: "confirm", command: name3 };
  return void 0;
}
var CommandAction = class extends PanelAction {
  kind = "command";
  allowedWhileWorking = false;
  isTransition(_ctx, action) {
    return subViewFor(action.value.name) !== void 0;
  }
  /** The palette's operation-path commands honor the same per-command
   *  allowed-while-working set as the slash line (help/status/schedule/…
   *  stay usable mid-turn; mutations are refused). */
  isAllowedWhileWorking(ctx, action) {
    const name3 = action.value.name;
    return name3 === void 0 || ctx.allowedWhileWorking(name3);
  }
  async transition(ctx, action) {
    const route = subViewFor(action.value.name);
    if (route === void 0)
      return;
    if (route.view === "input") {
      await ctx.pushPanel(action.chatId, { kind: "input", command: route.command });
    } else if (route.view === "sessions") {
      await ctx.pushPanel(action.chatId, { kind: "sessions", archived: false, page: 0 });
    } else if (route.view === "picker") {
      await ctx.pushPanel(action.chatId, { kind: "picker", picker: route.picker, page: 0 });
    } else {
      await ctx.pushPanel(action.chatId, { kind: "confirm", command: route.command });
    }
  }
  busyTitle(_ctx, action) {
    return action.value.name ?? t("panel.title");
  }
  work(ctx, action) {
    const name3 = action.value.name;
    const command = name3 === void 0 ? void 0 : ctx.findCommand(name3);
    if (command === void 0) {
      ctx.services.logger.warn(`command button for unknown command ${name3 ?? "(missing)"}`);
      return;
    }
    return runCommand(action.chatId, action.operatorOpenId, command, "");
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var PanelInputSubmitAction = class extends PanelAction {
  kind = "panel-input-submit";
  allowedWhileWorking = false;
  isTransition(_ctx, action) {
    return action.value.command === "find-session" || action.value.command === "find-workspace";
  }
  /** find-session re-filters the list (read-only, allowed mid-turn like the
   *  slash line); the rest honor the per-command allowed set. */
  isAllowedWhileWorking(ctx, action) {
    const commandName = action.value.command;
    return commandName === void 0 || ctx.allowedWhileWorking(commandName);
  }
  async transition(ctx, action) {
    const rawInput = this.inputValue(action);
    const stack = ctx.panelStack(action.chatId);
    const parent = stack.length >= 2 ? stack[stack.length - 2] : void 0;
    if (action.value.command === "find-workspace") {
      await ctx.replacePanel(action.chatId, {
        kind: "picker",
        picker: "workspace",
        page: 0,
        ...parent?.kind === "picker" && parent.picker === "workspace" && parent.roots !== void 0 ? { roots: parent.roots } : {},
        query: rawInput.trim()
      });
      return;
    }
    const archived = parent?.kind === "sessions" ? parent.archived : false;
    const scope = parent?.kind === "sessions" ? parent.scope : void 0;
    await ctx.replacePanel(action.chatId, {
      kind: "sessions",
      archived,
      page: 0,
      ...scope !== void 0 ? { scope } : {},
      query: rawInput.trim()
    });
  }
  busyTitle(_ctx, action) {
    const name3 = action.value.command;
    if (isPanelInputCommand(name3))
      return panelInputCopy(name3).title;
    return t("panel.title");
  }
  async work(ctx, action) {
    const commandName = action.value.command;
    if (!isPanelInputCommand(commandName))
      return;
    const rawInput = this.inputValue(action);
    if (commandName === "rename-session") {
      const sessionId = action.value.sessionId;
      if (sessionId === void 0 || sessionId === "")
        return;
      const view = ctx.panelViewFor(action.chatId);
      if (view.kind !== "input" || view.command !== "rename-session" || view.sessionId !== sessionId || !await ctx.canAccessSession(action.chatId, sessionId)) {
        ctx.services.logger.info(`ignoring session rename payload outside the current input view`);
        return;
      }
      const sessionTitle = ctx.services.sessionTitle;
      if (sessionTitle === void 0) {
        return {
          kind: "error",
          text: t("panel.action.renameUnavailable")
        };
      }
      return (async () => {
        try {
          let agent = ctx.services.agentStore.get(sessionId);
          if (agent === void 0) {
            agent = await ctx.services.agentStore.resume(sessionId);
          }
          const session = agent?.session;
          if (session === void 0) {
            return {
              kind: "error",
              text: t("panel.action.sessionNotLoaded")
            };
          }
          sessionTitle.rename(session, rawInput);
          return { kind: "success", text: t("panel.action.sessionRenamed", { sessionId }) };
        } catch (error) {
          ctx.services.logger.warn(`session rename failed: ${String(error)}`);
          return {
            kind: "error",
            text: t("panel.action.renameFailed", {
              message: error instanceof Error ? error.message : String(error)
            })
          };
        }
      })();
    }
    if (commandName === "add-workspace") {
      const resolved = ctx.resolveDirectory(rawInput.trim());
      if (!resolved.ok)
        return { kind: "error", text: resolved.error };
      const registry = ctx.services.getWorkspaceRegistry?.();
      if (registry === void 0)
        return { kind: "error", text: t("panel.action.workspaceRegistryUnavailable") };
      return (async () => {
        try {
          const existing = await registry.resolveByPath(resolved.path);
          const workspace = existing ?? await registry.create(resolved.path);
          await ctx.services.sessionMap.setCwd(action.chatId, workspace.path ?? resolved.path);
          await ctx.services.sessionMap.remint(action.chatId);
          ctx.resetChat(action.chatId);
          return {
            kind: "success",
            text: t(existing === void 0 ? "panel.action.workspaceAdded" : "panel.action.workspaceSelected", {
              name: workspace.title ?? resolved.path,
              path: workspace.path ?? resolved.path
            })
          };
        } catch (error) {
          ctx.services.logger.warn(`workspace add failed: ${String(error)}`);
          return {
            kind: "error",
            text: t("panel.action.workspaceAddFailed", {
              message: error instanceof Error ? error.message : String(error)
            })
          };
        }
      })();
    }
    if (commandName === "rename-workspace") {
      const workspaceId = action.value.workspaceId;
      const title = rawInput.trim();
      if (workspaceId === void 0 || workspaceId === "")
        return { kind: "error", text: t("panel.action.workspaceUnknown") };
      if (title === "")
        return { kind: "error", text: t("panel.action.workspaceNameRequired") };
      const registry = ctx.services.getWorkspaceRegistry?.();
      if (registry === void 0)
        return { kind: "error", text: t("panel.action.workspaceRegistryUnavailable") };
      const workspace = registry.get(workspaceId);
      if (workspace === void 0)
        return { kind: "error", text: t("panel.action.workspaceUnknown") };
      if (registry.list().some((candidate) => candidate.id !== workspace.id && candidate.title === title)) {
        return { kind: "error", text: t("panel.action.workspaceNameConflict", { name: title }) };
      }
      return (async () => {
        try {
          await workspace.setTitle(title);
          return { kind: "success", text: t("panel.action.workspaceRenamed", { name: title }) };
        } catch (error) {
          ctx.services.logger.warn(`workspace rename failed: ${String(error)}`);
          return {
            kind: "error",
            text: t("panel.action.workspaceRenameFailed", {
              message: error instanceof Error ? error.message : String(error)
            })
          };
        }
      })();
    }
    const command = ctx.findCommand(commandName);
    if (command === void 0)
      return;
    return runCommand(action.chatId, action.operatorOpenId, command, rawInput);
  }
  async finish(ctx, action) {
    const commandName = action.value.command;
    const canReturn = ctx.canReturn(action.chatId);
    if (commandName === "rename-session") {
      if (canReturn)
        await ctx.popToDetail(action.chatId);
      else
        await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
      return;
    }
    if (commandName === "rename-workspace") {
      if (canReturn)
        await ctx.popPanel(action.chatId);
      else
        await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
      return;
    }
    if (commandName === "add-workspace") {
      if (canReturn)
        await ctx.popToMenu(action.chatId);
      else
        await ctx.replacePanel(action.chatId, { kind: "picker", picker: "workspace", page: 0 });
      return;
    }
    if (canReturn)
      await ctx.popToMenu(action.chatId);
    else
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
  }
  /** The typed value from the form callback for this command's field. */
  inputValue(action) {
    const commandName = action.value.command;
    if (!isPanelInputCommand(commandName))
      return "";
    const fieldName = panelInputCopy(commandName).fieldName;
    return action.formValue?.[fieldName] ?? "";
  }
};
var PanelConfirmAction = class extends PanelAction {
  kind = "panel-confirm";
  allowedWhileWorking = false;
  busyTitle(_ctx, action) {
    const name3 = action.value.command;
    if (name3 === "clear" || name3 === "compact")
      return panelConfirmCopy(name3).title;
    return t("panel.title");
  }
  work(ctx, action) {
    const commandName = action.value.command;
    const command = commandName === "clear" || commandName === "compact" ? ctx.findCommand(commandName) : void 0;
    if (command === void 0)
      return;
    return runCommand(action.chatId, action.operatorOpenId, command, "");
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var COMMAND_ACTIONS = [
  new CommandAction(),
  new PanelInputSubmitAction(),
  new PanelConfirmAction()
];

// src/panel/actions/NavigatorActions.js
var PanelHomeAction = class extends PanelAction {
  kind = "panel";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.openPanel(action.chatId);
  }
};
var PanelPageAction = class extends PanelAction {
  kind = "panel-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    if (ctx.panelViewFor(action.chatId).kind !== "menu")
      return;
    await ctx.replacePanel(action.chatId, { kind: "menu", page });
  }
};
var PanelBackAction = class extends PanelAction {
  kind = "panel-back";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.popPanel(action.chatId);
  }
};
var SessionSelectAction = class extends PanelAction {
  kind = "session-select";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const sessionId = action.option ?? action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!await ctx.canAccessSession(action.chatId, sessionId)) {
      ctx.services.logger.info(`ignoring session selection outside the configured visibility scope`);
      return;
    }
    await ctx.pushPanel(action.chatId, { kind: "session-detail", sessionId });
  }
};
var SessionPageAction = class extends PanelAction {
  kind = "session-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const view = ctx.panelViewFor(action.chatId);
    if (view.kind !== "sessions")
      return;
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    await ctx.replacePanel(action.chatId, { ...view, page });
  }
};
var SessionsArchivedToggleAction = class extends PanelAction {
  kind = "sessions-archived-toggle";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const view = ctx.panelViewFor(action.chatId);
    const archived = view.kind === "sessions" ? !view.archived : false;
    const scope = view.kind === "sessions" ? view.scope : void 0;
    const query = view.kind === "sessions" ? view.query : void 0;
    await ctx.replacePanel(action.chatId, {
      kind: "sessions",
      archived,
      page: 0,
      ...scope !== void 0 ? { scope } : {},
      ...query !== void 0 ? { query } : {}
    });
  }
};
var SessionFindAction = class extends PanelAction {
  kind = "session-find";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.pushPanel(action.chatId, { kind: "input", command: "find-session" });
  }
};
var SessionScopeAction = class extends PanelAction {
  kind = "session-scope";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    let requested = action.value.scope;
    if (requested !== "all" && requested !== "workspace" && requested !== "chat")
      return;
    if (ctx.services.sessionVisibility === "chat")
      requested = "chat";
    else if (ctx.services.sessionVisibility === "workspace" && requested === "all")
      requested = "workspace";
    const view = ctx.panelViewFor(action.chatId);
    const archived = view.kind === "sessions" ? view.archived : false;
    const query = view.kind === "sessions" ? view.query : void 0;
    await ctx.replacePanel(action.chatId, {
      kind: "sessions",
      archived,
      scope: requested,
      page: 0,
      ...query !== void 0 ? { query } : {}
    });
  }
};
var WorkspaceFindAction = class extends PanelAction {
  kind = "workspace-find";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.pushPanel(action.chatId, { kind: "input", command: "find-workspace" });
  }
};
var WorkspaceAddAction = class extends PanelAction {
  kind = "workspace-add";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.pushPanel(action.chatId, { kind: "input", command: "add-workspace" });
  }
};
var WorkspaceInspectAction = class extends PanelAction {
  kind = "workspace-inspect";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const workspaceId = action.option ?? action.value.workspaceId;
    if (workspaceId === void 0 || workspaceId === "")
      return;
    await ctx.pushPanel(action.chatId, { kind: "workspace-detail", workspaceId });
  }
};
var WorkspaceRenameAction = class extends PanelAction {
  kind = "workspace-rename";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const workspaceId = action.value.workspaceId;
    if (workspaceId === void 0 || workspaceId === "")
      return;
    await ctx.pushPanel(action.chatId, { kind: "input", command: "rename-workspace", workspaceId });
  }
};
var WorkspaceRemoveAction = class extends PanelAction {
  kind = "workspace-remove";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const workspaceId = action.value.workspaceId;
    if (workspaceId === void 0 || workspaceId === "")
      return;
    await ctx.pushPanel(action.chatId, { kind: "workspace-remove-confirm", workspaceId });
  }
};
var SessionRenameAction = class extends PanelAction {
  kind = "session-rename";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    const view = ctx.panelViewFor(action.chatId);
    if (view.kind !== "session-detail" || view.sessionId !== sessionId || !await ctx.canAccessSession(action.chatId, sessionId)) {
      ctx.services.logger.info(`ignoring session rename outside the current detail view`);
      return;
    }
    await ctx.pushPanel(action.chatId, { kind: "input", command: "rename-session", sessionId });
  }
};
var RepoPageAction = class extends PanelAction {
  kind = "repo-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    const view = ctx.panelViewFor(action.chatId);
    await ctx.replacePanel(action.chatId, {
      kind: "picker",
      picker: "repo",
      page,
      ...view.kind === "picker" && view.picker === "repo" && view.roots !== void 0 ? { roots: view.roots } : {}
    });
  }
};
var WorkspacePageAction = class extends PanelAction {
  kind = "workspace-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    const view = ctx.panelViewFor(action.chatId);
    await ctx.replacePanel(action.chatId, {
      kind: "picker",
      picker: "workspace",
      page,
      ...view.kind === "picker" && view.picker === "workspace" && view.roots !== void 0 ? { roots: view.roots } : {},
      ...view.kind === "picker" && view.picker === "workspace" && view.query !== void 0 ? { query: view.query } : {}
    });
  }
};
var ModelPageAction = class extends PanelAction {
  kind = "model-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    await ctx.replacePanel(action.chatId, { kind: "picker", picker: "model", page });
  }
};
var AgentPresetPageAction = class extends PanelAction {
  kind = "agent-preset-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const page = Number(action.value.page);
    if (!Number.isInteger(page) || page < 0)
      return;
    await ctx.replacePanel(action.chatId, { kind: "picker", picker: "agent-preset", page });
  }
};
var PanelRefreshAction = class extends PanelAction {
  kind = "panel-refresh";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
  }
};
var NAVIGATOR_ACTIONS = [
  new PanelHomeAction(),
  new PanelPageAction(),
  new PanelBackAction(),
  new PanelRefreshAction(),
  new SessionSelectAction(),
  new SessionsArchivedToggleAction(),
  new SessionPageAction(),
  new SessionFindAction(),
  new SessionScopeAction(),
  new SessionRenameAction(),
  new RepoPageAction(),
  new WorkspacePageAction(),
  new WorkspaceFindAction(),
  new WorkspaceAddAction(),
  new WorkspaceInspectAction(),
  new WorkspaceRenameAction(),
  new WorkspaceRemoveAction(),
  new ModelPageAction(),
  new AgentPresetPageAction()
];

// src/panel/actions/PickActions.js
var RepoPickAction = class extends PanelAction {
  kind = "repo-pick";
  allowedWhileWorking = false;
  busyTitle() {
    return t("card.repo.title");
  }
  async work(ctx, action) {
    const path = action.option ?? action.value.path;
    if (path === void 0 || path === "") {
      return { kind: "error", text: t("panel.action.invalidProjectPick") };
    }
    const resolved = ctx.resolveDirectory(path);
    if (!resolved.ok)
      return { kind: "error", text: resolved.error };
    await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
    await ctx.services.sessionMap.remint(action.chatId);
    ctx.resetChat(action.chatId);
    return {
      kind: "success",
      text: t("command.info.cwdSetRestart", { path: resolved.path })
    };
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var WorkspacePickAction = class extends PanelAction {
  kind = "workspace-pick";
  allowedWhileWorking = false;
  busyTitle() {
    return t("card.workspace.title");
  }
  async work(ctx, action) {
    const path = action.option ?? action.value.path;
    if (path === void 0 || path === "") {
      return { kind: "error", text: t("panel.action.invalidProjectPick") };
    }
    const resolved = ctx.resolveDirectory(path);
    if (!resolved.ok)
      return { kind: "error", text: resolved.error };
    await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
    await ctx.services.sessionMap.remint(action.chatId);
    ctx.resetChat(action.chatId);
    return {
      kind: "success",
      text: t("command.info.cwdSetRestart", { path: resolved.path })
    };
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var WorkspaceFavoriteToggleAction = class extends PanelAction {
  kind = "workspace-favorite-toggle";
  allowedWhileWorking = true;
  busyTitle() {
    return t("card.workspace.title");
  }
  async work(ctx, action) {
    const path = action.value.path;
    if (path === void 0 || path === "")
      return { kind: "error", text: t("panel.action.invalidProjectPick") };
    const resolved = ctx.resolveDirectory(path);
    if (!resolved.ok)
      return { kind: "error", text: resolved.error };
    const favorite = await ctx.services.sessionMap.toggleFavoriteWorkspace(resolved.path);
    return {
      kind: "success",
      text: favorite ? t("command.info.workspaceFavorited", { path: resolved.path }) : t("command.info.workspaceUnfavorited", { path: resolved.path })
    };
  }
  async finish(ctx, action) {
    await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
  }
};
var PermissionPickAction = class extends PanelAction {
  kind = "permission-pick";
  allowedWhileWorking = false;
  busyTitle() {
    return t("command.cmd.permission.label");
  }
  work(ctx, action) {
    const preset = action.option ?? action.value.preset;
    if (preset === void 0 || preset === "")
      return;
    const service = ctx.services.permissionPresets;
    const agent = ctx.liveAgent(action.chatId);
    if (service === void 0 || agent === void 0) {
      return {
        kind: "error",
        text: t("panel.action.permissionPickUnavailable")
      };
    }
    try {
      service.set(agent.session, preset);
    } catch (error) {
      ctx.services.logger.warn(`permission pick failed: ${String(error)}`);
      return {
        kind: "error",
        text: t("panel.action.permissionSwitchFailed", {
          preset,
          detail: String(error)
        })
      };
    }
    const option = service.optionOf(preset);
    return {
      kind: "success",
      text: t("command.info.permissionSwitched", {
        preset: permissionPresetLabel(option.name ?? preset)
      })
    };
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var ModelPickAction = class extends PanelAction {
  kind = "model-pick";
  allowedWhileWorking = false;
  busyTitle() {
    return t("panel.model.title");
  }
  async work(ctx, action) {
    const selection = action.option ?? action.value.selection;
    if (selection === void 0 || selection === "")
      return;
    const parsed = ctx.parseModelArg(selection);
    if (!parsed.ok)
      return { kind: "error", text: parsed.error };
    const selected = await ctx.selectModel(action.chatId, parsed.selection);
    return {
      kind: "success",
      text: t("command.info.modelSet", {
        selection: `${selected.provider} \xB7 ${selected.model}`
      })
    };
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var AgentPresetPickAction = class extends PanelAction {
  kind = "agent-preset-pick";
  allowedWhileWorking = false;
  busyTitle() {
    return t("panel.agentPreset.title");
  }
  work(ctx, action) {
    const preset = action.option ?? action.value.preset;
    if (preset === void 0 || preset === "")
      return { kind: "error", text: t("panel.action.agentPresetUnknown", { preset: "" }) };
    return ctx.selectAgentPreset(action.chatId, preset);
  }
  async finish(ctx, action) {
    if (ctx.canReturn(action.chatId)) {
      await ctx.popToMenu(action.chatId);
    } else {
      await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
  }
};
var PICK_ACTIONS = [
  new RepoPickAction(),
  new WorkspacePickAction(),
  new WorkspaceFavoriteToggleAction(),
  new PermissionPickAction(),
  new ModelPickAction(),
  new AgentPresetPickAction()
];

// src/panel/actions/SessionActions.js
function isCurrentSessionDetail(ctx, action, sessionId) {
  const view = ctx.panelViewFor(action.chatId);
  const matches = view.kind === "session-detail" && view.sessionId === sessionId;
  if (!matches)
    ctx.services.logger.info(`ignoring ${action.value.kind} for a session outside the current detail view`);
  return matches;
}
var ResumeSessionAction = class extends PanelAction {
  kind = "resume-session";
  allowedWhileWorking = false;
  busyTitle() {
    return t("sessions.detail.title");
  }
  work(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!isCurrentSessionDetail(ctx, action, sessionId)) {
      return;
    }
    return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
  }
  async finish(ctx, action) {
    await ctx.popToMenu(action.chatId);
  }
};
var SessionArchiveAction = class extends PanelAction {
  kind = "session-archive";
  allowedWhileWorking = false;
  busyTitle() {
    return t("sessions.detail.title");
  }
  async work(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!isCurrentSessionDetail(ctx, action, sessionId) || !await ctx.canAccessSession(action.chatId, sessionId))
      return;
    const workspace = ctx.services.getWorkspaceRegistry?.();
    if (workspace === void 0) {
      return {
        kind: "error",
        text: t("panel.action.archiveUnavailable")
      };
    }
    try {
      await workspace.archiveSession(sessionId);
      return { kind: "success", text: t("panel.action.sessionArchived", { sessionId }) };
    } catch (error) {
      ctx.services.logger.warn(`session archive failed: ${String(error)}`);
      return {
        kind: "error",
        text: t("panel.action.archiveFailed", {
          message: error instanceof Error ? error.message : String(error)
        })
      };
    }
  }
  async finish(ctx, action) {
    await ctx.replacePanel(action.chatId, { kind: "sessions", archived: false, page: 0 });
  }
};
var SessionExportAction = class extends PanelAction {
  kind = "session-export";
  allowedWhileWorking = true;
  busyTitle() {
    return t("sessions.detail.title");
  }
  work(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!isCurrentSessionDetail(ctx, action, sessionId))
      return;
    return ctx.exportSessionLog(action.chatId, sessionId);
  }
  async finish(ctx, action) {
    await ctx.popToDetail(action.chatId);
  }
};
var SessionForkAction = class extends PanelAction {
  kind = "session-fork";
  allowedWhileWorking = false;
  busyTitle() {
    return t("sessions.detail.title");
  }
  work(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!isCurrentSessionDetail(ctx, action, sessionId))
      return;
    return ctx.forkSession(action.chatId, sessionId, action.value.cwd);
  }
  async finish(ctx, action) {
    await ctx.popToMenu(action.chatId);
  }
};
var SessionSwitchAction = class extends PanelAction {
  kind = "session-switch";
  allowedWhileWorking = false;
  busyTitle() {
    return t("sessions.detail.title");
  }
  async work(ctx, action) {
    const sessionId = action.option ?? action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    if (!await ctx.canAccessSession(action.chatId, sessionId))
      return { kind: "error", text: t("resume.error.sessionUnavailable") };
    return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
  }
  async finish(ctx, action) {
    await ctx.popToMenu(action.chatId);
  }
};
var SessionHistoryAction = class extends PanelAction {
  kind = "session-history";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const sessionId = action.value.sessionId;
    if (sessionId === void 0 || sessionId === "")
      return;
    const view = ctx.panelViewFor(action.chatId);
    if (view.kind !== "session-detail" || view.sessionId !== sessionId)
      return;
    if (!await ctx.canAccessSession(action.chatId, sessionId))
      return;
    await ctx.pushPanel(action.chatId, { kind: "session-history", sessionId, page: 0 });
  }
};
var SessionHistoryPageAction = class extends PanelAction {
  kind = "session-history-page";
  allowedWhileWorking = true;
  isTransition() {
    return true;
  }
  async transition(ctx, action) {
    const sessionId = action.value.sessionId;
    const page = Number(action.value.page);
    if (sessionId === void 0 || sessionId === "" || !Number.isInteger(page) || page < 0)
      return;
    const view = ctx.panelViewFor(action.chatId);
    if (view.kind !== "session-history" || view.sessionId !== sessionId)
      return;
    await ctx.replacePanel(action.chatId, { kind: "session-history", sessionId, page });
  }
};
var SESSION_ACTIONS = [
  new SessionHistoryAction(),
  new SessionHistoryPageAction(),
  new SessionSwitchAction(),
  new ResumeSessionAction(),
  new SessionArchiveAction(),
  new SessionExportAction(),
  new SessionForkAction()
];

// src/panel/actions/WorkspaceActions.js
var WorkspaceRemoveConfirmAction = class extends PanelAction {
  kind = "workspace-remove-confirm";
  allowedWhileWorking = false;
  busyTitle() {
    return t("command.confirm.remove-workspace.title");
  }
  async work(ctx, action) {
    const workspaceId = action.value.workspaceId;
    if (workspaceId === void 0 || workspaceId === "")
      return { kind: "error", text: t("panel.action.workspaceUnknown") };
    const registry = ctx.services.getWorkspaceRegistry?.();
    if (registry === void 0)
      return { kind: "error", text: t("panel.action.workspaceRegistryUnavailable") };
    const workspace = registry.get(workspaceId);
    if (workspace === void 0)
      return { kind: "error", text: t("panel.action.workspaceUnknown") };
    try {
      const removed = await registry.delete(workspaceId);
      if (!removed)
        return { kind: "error", text: t("panel.action.workspaceUnknown") };
      const current = ctx.services.sessionMap.cwdFor(action.chatId);
      if (current !== void 0 && current.toLowerCase() === workspace.path.toLowerCase()) {
        await ctx.services.sessionMap.clearCwd(action.chatId);
        ctx.resetChat(action.chatId);
      }
      return {
        kind: "success",
        text: t("panel.action.workspaceRemoved", { name: workspace.title })
      };
    } catch (error) {
      ctx.services.logger.warn(`workspace remove failed: ${String(error)}`);
      return {
        kind: "error",
        text: t("panel.action.workspaceRemoveFailed", {
          message: error instanceof Error ? error.message : String(error)
        })
      };
    }
  }
  async finish(ctx, action) {
    await ctx.popToMenu(action.chatId);
  }
};
var WORKSPACE_ACTIONS = [new WorkspaceRemoveConfirmAction()];

// src/panel/actions/registry.js
function buildPanelActionRegistry() {
  const registry = new PanelActionRegistry();
  for (const action of [
    ...NAVIGATOR_ACTIONS,
    ...PICK_ACTIONS,
    ...SESSION_ACTIONS,
    ...WORKSPACE_ACTIONS,
    ...COMMAND_ACTIONS
  ]) {
    registry.register(action);
  }
  return registry;
}

// src/panel/PanelController.js
function panelViewTitle(view) {
  switch (view.kind) {
    case "menu":
      return t("panel.title");
    case "input":
      return panelInputTitle(view.command);
    case "confirm":
      return panelConfirmCopy(view.command).title;
    case "sessions":
      return t("sessions.list.title");
    case "session-detail":
      return t("sessions.detail.title");
    case "session-history":
      return t("sessions.history.title");
    case "workspace-detail":
      return t("card.workspace.detailTitle");
    case "workspace-remove-confirm":
      return t("command.confirm.remove-workspace.title");
    case "picker":
      return view.picker === "repo" ? t("card.repo.title") : view.picker === "model" ? t("panel.model.title") : view.picker === "agent-preset" ? t("panel.agentPreset.title") : view.picker === "workspace" ? t("card.workspace.title") : t("command.cmd.permission.label");
  }
}
function panelInputTitle(command) {
  if (isPanelInputCommand(command))
    return panelInputCopy(command).title;
  return command;
}
var PanelController = class _PanelController {
  host;
  /** Bound retained callback state: older cards degrade to the menu root
   *  when clicked instead of keeping every card from a long-lived bot in
   *  memory forever. */
  static CARD_STACK_LIMIT_PER_CHAT = 40;
  static CHAT_STATE_LIMIT = 500;
  /** The panel view stack per (chat, card): each panel card owns its own
   *  stack, so tapping an old card updates THAT card, never a different one
   *  (user report: "tap this card, another card reacts"). A card that was
   *  never seen in this process (left on screen before a daemon restart)
   *  starts at the menu root when first tapped. */
  panelViews = /* @__PURE__ */ new Map();
  /** The most recently posted panel card per chat (openPanel posts fresh). */
  panelMessageIds = /* @__PURE__ */ new Map();
  /** The palette menu root per chat (page), used by popToMenu. */
  panelMessageRoots = /* @__PURE__ */ new Map();
  constructor(host) {
    this.host = host;
  }
  /** The most recently posted panel card of a chat, or `undefined` when
   *  none was opened in this process. Commands (slash lines) that open a
   *  panel view update this card; card callbacks update their OWN card. */
  latestPanelCardId(chatId) {
    return this.panelMessageIds.get(chatId);
  }
  /** The stack for one (chat, card); unknown cards default to the menu root. */
  stacksFor(chatId) {
    let cards = this.panelViews.get(chatId);
    if (cards === void 0) {
      cards = /* @__PURE__ */ new Map();
      this.panelViews.set(chatId, cards);
      while (this.panelViews.size > _PanelController.CHAT_STATE_LIMIT) {
        const oldestChatId = this.panelViews.keys().next().value;
        if (oldestChatId === void 0)
          break;
        this.evictChat(oldestChatId);
      }
    } else {
      this.panelViews.delete(chatId);
      this.panelViews.set(chatId, cards);
    }
    return cards;
  }
  stackFor(chatId, messageId) {
    const stacks = this.stacksFor(chatId);
    let stack = stacks.get(messageId);
    if (stack === void 0) {
      stack = [{ kind: "menu", page: 0 }];
      stacks.set(messageId, stack);
      while (stacks.size > _PanelController.CARD_STACK_LIMIT_PER_CHAT) {
        const oldestMessageId = stacks.keys().next().value;
        if (oldestMessageId === void 0)
          break;
        stacks.delete(oldestMessageId);
      }
    } else {
      stacks.delete(messageId);
      stacks.set(messageId, stack);
    }
    return stack;
  }
  /** Drop all retained UI callback state for one inactive chat. */
  evictChat(chatId) {
    this.panelViews.delete(chatId);
    this.panelMessageIds.delete(chatId);
    this.panelMessageRoots.delete(chatId);
  }
  /** Snapshot the retained view stacks for durable restore after a host restart. */
  snapshotState() {
    return {
      latest: [...this.panelMessageIds],
      roots: [...this.panelMessageRoots],
      views: [...this.panelViews].map(([chatId, cards]) => [chatId, [...cards]])
    };
  }
  /** Restore stacks and latest-card pointers from the persisted surface state. */
  restoreState(state) {
    if (state === null || typeof state !== "object")
      return;
    const validView = (view) => view !== null && typeof view === "object" && typeof view.kind === "string";
    if (Array.isArray(state.views)) {
      for (const entry of state.views) {
        if (!Array.isArray(entry) || entry.length < 2)
          continue;
        const [chatId, cards] = entry;
        if (typeof chatId !== "string" || !Array.isArray(cards))
          continue;
        for (const pair of cards) {
          if (!Array.isArray(pair) || pair.length < 2 || typeof pair[0] !== "string" || !Array.isArray(pair[1]))
            continue;
          const views = pair[1].filter(validView);
          if (views.length === 0)
            continue;
          const stack = this.stackFor(chatId, pair[0]);
          stack.length = 0;
          stack.push(...views);
        }
      }
    }
    if (Array.isArray(state.latest)) {
      for (const pair of state.latest) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string")
          this.panelMessageIds.set(pair[0], pair[1]);
      }
    }
    if (Array.isArray(state.roots)) {
      for (const pair of state.roots) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && validView(pair[1]))
          this.panelMessageRoots.set(pair[0], pair[1]);
      }
    }
  }
  /** Release every retained panel stack when the plugin is disposed. */
  dispose() {
    this.panelViews.clear();
    this.panelMessageIds.clear();
    this.panelMessageRoots.clear();
  }
  /**
   * Open (or page) the control panel: a FRESH card (user request) and a
   * reset stack to the menu root. The new card is independent — earlier
   * panel cards stay on screen and keep working (tap them and they update
   * themselves); the chat therefore never "swaps" one card for another.
   * @param chatId - the chat.
   * @param page - zero-based palette page.
   */
  async openPanel(chatId, page = 0) {
    this.host.logger.debug(`panel OPEN (menu page ${page}) in chat ${chatId}`);
    this.panelMessageIds.delete(chatId);
    this.panelMessageRoots.set(chatId, { kind: "menu", page });
    const sent = await this.showPanel(chatId, void 0, { kind: "menu", page });
    return sent.messageId;
  }
  /**
   * Open a FRESH panel card seeded directly with a sub-view (slash commands
   * like /sessions or /repo). The card renders that view immediately — no
   * transient menu card — and owns its own stack. The palette menu root is
   * still the menu (popToMenu returns there).
   * @param chatId - the chat.
   * @param view - the view to seed the new card with.
   * @returns the new card's message id.
   */
  async openPanelView(chatId, view) {
    this.host.logger.debug(`panel OPEN VIEW ${view.kind} in chat ${chatId}`);
    this.panelMessageIds.delete(chatId);
    this.panelMessageRoots.set(chatId, { kind: "menu", page: 0 });
    const sent = await this.showPanel(chatId, void 0, view);
    return sent.messageId;
  }
  /**
   * Render one panel card's current view (the stack top) IN PLACE on THAT
   * card. `messageId` selects the card; `undefined` (a fresh open) posts a
   * new card and records it. Async-data views post a `⏳ Loading…`
   * placeholder FIRST (an immediate patch — Lark otherwise restores the
   * pre-click card while the data loads), then the real card. A render
   * failure resets that card's stack to the menu root and reposts the menu
   * card so the panel is never left dead.
   * @param chatId - the chat.
   * @param messageId - the card to update, or `undefined` to post a fresh one.
   * @param seed - optional initial stack when `messageId` is `undefined`.
   */
  async showPanel(chatId, messageId, seed) {
    if (messageId === void 0) {
      const view2 = seed ?? { kind: "menu", page: 0 };
      const isMenu = view2.kind === "menu";
      let initial;
      if (isMenu) {
        initial = this.host.buildMenuCard(chatId, 0);
      } else if (this.host.isAsyncView(view2)) {
        initial = this.loadingPanelCard(view2);
      } else {
        initial = await this.host.renderPanelView(chatId, view2);
      }
      const sent = await this.postPanelCard(chatId, void 0, initial ?? this.host.buildMenuCard(chatId, 0));
      const stack2 = this.stackFor(chatId, sent.messageId);
      stack2[0] = view2;
      if (this.host.isAsyncView(view2)) {
        let card2;
        try {
          card2 = await this.host.renderPanelView(chatId, view2);
        } catch (error) {
          this.host.logger.error(`panel seed render failed: ${String(error)}`);
          card2 = this.host.buildMenuCard(chatId, 0);
        }
        await this.postPanelCard(chatId, sent.messageId, card2);
      }
      this.host.syncCard(chatId);
      return sent;
    }
    const stack = this.stackFor(chatId, messageId);
    const view = stack[stack.length - 1] ?? { kind: "menu", page: 0 };
    if (this.host.isAsyncView(view)) {
      await this.postPanelCard(chatId, messageId, this.loadingPanelCard(view, stack.length > 1));
    }
    let card;
    try {
      card = await this.host.renderPanelView(chatId, view);
    } catch (error) {
      this.host.logger.error(`panel view render failed: ${String(error)}`);
      stack[0] = { kind: "menu", page: 0 };
      stack.length = 1;
      try {
        await this.postPanelCard(chatId, messageId, this.host.buildMenuCard(chatId, 0));
      } catch (postError) {
        this.host.logger.warn(`panel menu repost after render failure failed: ${String(postError)}`);
      }
      await this.host.text(chatId, t("panel.renderFailedView"));
      return { messageId };
    }
    if (stack.length > 1) {
      card = {
        ...card,
        elements: [
          ...card.elements,
          {
            tag: "action",
            actions: [
              {
                tag: "button",
                text: { tag: "plain_text", content: t("panel.back") },
                value: actionValue({ kind: "panel-back" })
              }
            ]
          }
        ]
      };
    }
    await this.postPanelCard(chatId, messageId, card);
    this.host.syncCard(chatId);
    return { messageId };
  }
  /** The loading placeholder for an async panel view; Back when there is a parent. */
  loadingPanelCard(view, canReturn = false) {
    const card = buildPanelNoticeCard({ title: panelViewTitle(view), hint: t("panel.loading") });
    if (canReturn) {
      card.elements.push({
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: t("panel.back") },
            value: actionValue({ kind: "panel-back" })
          }
        ]
      });
    }
    return card;
  }
  /**
   * THE single wrapper for async panel operations (rename, archive, export,
   * resume, picks, command/confirm/input handlers). Every async panel action
   * MUST go through here: it posts an operating placeholder FIRST (an
   * immediate panel patch, so the callback always carries one — Lark
   * otherwise restores the pre-click card while the work awaits, the root of
   * every "panel reverts mid-action" bug), then runs the work, then posts
   * the outcome as a result card, then runs `finish` (a panel transition,
   * which patches again). No per-case patch bookkeeping — one structure.
   * @param chatId - the chat.
   * @param messageId - the card the operation runs on.
   * @param title - the panel header title to show while operating.
   * @param work - the async mutation; its outcome is posted as a result card.
   * @param finish - the completion exit (e.g. popToMenu / popToDetail).
   */
  async runPanelOperation(chatId, messageId, title, work, finish) {
    this.host.logger.debug(`panel OPERATION '${title}' on card ${messageId} (chat ${chatId})`);
    await this.postPanelCard(chatId, messageId, buildPanelBusyCard(title));
    try {
      const result = await work();
      if (result !== void 0) {
        this.host.logger.debug(`panel operation '${title}' result: ${result.kind} (${result.text.slice(0, 60)})`);
        await this.host.resultCard(chatId, result);
      }
    } catch (error) {
      this.host.logger.error(`panel operation failed: ${String(error)}`);
      await this.host.resultCard(chatId, {
        kind: "error",
        text: t("panel.operation.failed", { detail: String(error) })
      });
    }
    await finish();
  }
  /**
   * Post (or in-place update) ONE panel card. With `messageId`, updates that
   * card (it must be a known panel card — unknown ids post fresh and are
   * recorded); without it (a fresh open), posts a new card. A failed update
   * falls back to posting a fresh card; a failed render/post surfaces as a
   * text notice — state and the on-screen card never diverge silently.
   * @param chatId - the chat.
   * @param messageId - the card to update, or `undefined` to post a fresh one.
   * @param card - the panel card to display.
   * @returns the message id of the card shown.
   */
  async postPanelCard(chatId, messageId, card) {
    if (messageId !== void 0) {
      this.host.logger.debug(`panel update card ${messageId} in chat ${chatId}: ${card.header?.title?.content ?? "(no title)"}`);
      try {
        await this.host.transport.updateCard(messageId, card);
        return { messageId };
      } catch (error) {
        this.host.logger.warn(`panel render failed, reposting: ${String(error)}`);
      }
    }
    try {
      const sent = await this.host.transport.sendCard(chatId, card);
      this.panelMessageIds.set(chatId, sent.messageId);
      this.host.logger.debug(`panel SENT new card ${sent.messageId} in chat ${chatId} (was updating ${messageId ?? "(none)"}): ${card.header?.title?.content ?? "(no title)"}`);
      return sent;
    } catch (fallbackError) {
      this.host.logger.error(`panel card could not be posted: ${String(fallbackError)}`);
      await this.host.text(chatId, t("panel.renderFailedCard"));
      return { messageId: "" };
    }
  }
  /** PUSH a sub-view onto a card's stack and render it (a button entering a
   *  new interface; Back pops back to the parent — stack semantics). */
  async pushPanel(chatId, messageId, view) {
    this.host.logger.debug(`panel PUSH ${view.kind} on card ${messageId} (chat ${chatId})`);
    const stack = this.stackFor(chatId, messageId);
    stack.push(view);
    await this.showPanel(chatId, messageId);
  }
  /** POP one level on a card (Back); the menu root never pops. */
  async popPanel(chatId, messageId) {
    this.host.logger.debug(`panel POP on card ${messageId} (chat ${chatId})`);
    const stack = this.stackFor(chatId, messageId);
    if (stack.length > 1)
      stack.pop();
    await this.showPanel(chatId, messageId);
  }
  /** Replace a card's stack top (e.g. a page flip inside the current view). */
  async replacePanel(chatId, messageId, view) {
    this.host.logger.debug(`panel REPLACE -> ${view.kind} on card ${messageId} (chat ${chatId})`);
    const stack = this.stackFor(chatId, messageId);
    if (stack.length > 0)
      stack[stack.length - 1] = view;
    await this.showPanel(chatId, messageId);
  }
  /** POP a card back to the menu root (keeping its page). */
  async popToMenu(chatId, messageId) {
    this.host.logger.debug(`panel popToMenu on card ${messageId} (chat ${chatId})`);
    const stack = this.stackFor(chatId, messageId);
    const lastMenu = [...stack].reverse().find((view) => view.kind === "menu");
    const root = lastMenu ?? this.panelMessageRoots.get(chatId) ?? { kind: "menu", page: 0 };
    stack.length = 0;
    stack.push(root);
    await this.showPanel(chatId, messageId);
  }
  /** POP a card back to the session detail (after a rename completes), if present. */
  async popToDetail(chatId, messageId) {
    this.host.logger.debug(`panel popToDetail on card ${messageId} (chat ${chatId})`);
    const stack = this.stackFor(chatId, messageId);
    const detailIndex = stack.findLastIndex((view) => view.kind === "session-detail");
    if (detailIndex >= 0) {
      stack.length = detailIndex + 1;
    } else {
      const root = stack[0] ?? { kind: "menu", page: 0 };
      stack.length = 0;
      stack.push(root);
    }
    await this.showPanel(chatId, messageId);
  }
  /** The panel view stack for one (chat, card) — unknown cards default to menu. */
  panelStack(chatId, messageId) {
    return this.stackFor(chatId, messageId);
  }
  /** The current view of one (chat, card), defaulting to the menu root. */
  panelViewFor(chatId, messageId) {
    const stack = this.stackFor(chatId, messageId);
    return stack[stack.length - 1] ?? { kind: "menu", page: 0 };
  }
  /** Whether one (chat, card) has a parent to return to (its view stack is
   *  deeper than one). A standalone card seeded directly by a typed slash
   *  command is at depth one → cannot pop. */
  canReturn(chatId, messageId) {
    return this.stackFor(chatId, messageId).length > 1;
  }
};

// src/panel/views/PanelViewState.js
function panelViewKey(view) {
  if (view.kind === "picker")
    return `picker:${view.picker}`;
  return view.kind;
}
var PanelViewRegistry = class {
  states = /* @__PURE__ */ new Map();
  /** Register a view state; a duplicate key replaces the previous entry. */
  register(state) {
    this.states.set(state.key, state);
  }
  /** Whether a view renders from async data (controller posts Loading first). */
  isAsync(view) {
    return this.states.get(panelViewKey(view))?.asyncData ?? false;
  }
  /** Render one panel view through its registered state. */
  async render(ctx, chatId, view) {
    const state = this.states.get(panelViewKey(view));
    if (state === void 0) {
      throw new Error(`no panel view state registered for ${panelViewKey(view)}`);
    }
    return state.render(ctx, chatId, view);
  }
};

// src/session-history.js
var SESSION_HISTORY_PAGE_SIZE = 4;
function sessionMessageText(content) {
  if (!Array.isArray(content))
    return "";
  return content.filter((block) => block?.type === "text").map((block) => block.text ?? "").join("");
}
function sessionHistoryMessages(events) {
  const messages = [];
  for (const event of events ?? []) {
    if (event === null || typeof event !== "object")
      continue;
    if (event.type === "user/message") {
      const source = event.data?.source;
      if (source?.kind !== void 0 && source.kind !== "user")
        continue;
      const text = sessionMessageText(event.data?.content ?? event.data?.message?.content).trim();
      if (text !== "")
        messages.push({ role: "user", text, ...typeof event.time === "number" ? { time: event.time } : {} });
    } else if (event.type === "assistant/message") {
      const text = sessionMessageText(event.data?.message?.content ?? event.data?.content).trim();
      if (text !== "")
        messages.push({ role: "assistant", text, ...typeof event.time === "number" ? { time: event.time } : {} });
    } else if (event.type === "message") {
      const message = event.data?.message;
      const role = message?.role ?? event.data?.role;
      if (role !== "user" && role !== "assistant")
        continue;
      const source = message?.source ?? event.data?.source;
      if (role === "user" && source?.kind !== void 0 && source.kind !== "user")
        continue;
      const text = sessionMessageText(message?.content ?? event.data?.content).trim();
      if (text !== "")
        messages.push({ role, text, ...typeof event.time === "number" ? { time: event.time } : {} });
    }
  }
  return messages;
}
function sessionHistoryPage(messages, requestedPage = 0) {
  const total = messages.length;
  const pageCount = Math.max(1, Math.ceil(total / SESSION_HISTORY_PAGE_SIZE));
  const page = Math.min(Math.max(Number.isInteger(requestedPage) ? requestedPage : 0, 0), pageCount - 1);
  const end = total - page * SESSION_HISTORY_PAGE_SIZE;
  const start = Math.max(0, end - SESSION_HISTORY_PAGE_SIZE);
  return { page, pageCount, total, messages: messages.slice(start, end) };
}

// src/cards/session-list.js
var SESSION_PAGE_SIZE = 20;
function ageLabel(createdAt, now = Date.now()) {
  if (createdAt <= 0)
    return "";
  const minutes = Math.floor(Math.max(0, now - createdAt) / 6e4);
  if (minutes < 1)
    return t("sessions.age.justNow");
  if (minutes < 60)
    return t("sessions.age.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24)
    return t("sessions.age.hours", { count: hours });
  return t("sessions.age.days", { count: Math.floor(hours / 24) });
}
function buildSessionsCard(sessions, archived = false, query, options = {}) {
  const scope = options.scope ?? "all";
  const availableScopes = options.availableScopes ?? ["all", "workspace", "chat"];
  const scopeLabels = {
    all: "sessions.scope.all",
    workspace: "sessions.scope.workspace",
    chat: "sessions.scope.chat"
  };
  const scopeHint = scope === "all" ? t("sessions.scope.activeAll") : scope === "chat" ? t("sessions.scope.activeChat") : options.workspacePath === void 0 ? t("sessions.scope.workspaceFallback") : t("sessions.scope.activeWorkspace", { path: options.workspacePath });
  const elements = [
    {
      tag: "markdown",
      content: archived ? t("sessions.list.archivedIntro") : t("sessions.list.intro")
    },
    { tag: "hr" },
    {
      tag: "markdown",
      content: t("sessions.scope.title")
    },
    {
      tag: "action",
      actions: availableScopes.map((candidate) => ({
        tag: "button",
        text: {
          tag: "plain_text",
          content: `${candidate === scope ? "\u2713 " : ""}${t(scopeLabels[candidate])}`
        },
        ...candidate === scope ? { type: "primary" } : {},
        value: actionValue({ kind: "session-scope", scope: candidate })
      }))
    },
    {
      tag: "note",
      elements: [{ tag: "plain_text", content: scopeHint }]
    },
    {
      tag: "action",
      actions: [
        {
          tag: "button",
          text: {
            tag: "plain_text",
            content: archived ? t("sessions.list.toggleActive") : t("sessions.list.toggleArchived")
          },
          value: actionValue({ kind: "sessions-archived-toggle" })
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: t("sessions.list.find") },
          value: actionValue({ kind: "session-find" })
        }
      ]
    },
    { tag: "hr" }
  ];
  const filtered = query === void 0 || query.trim() === "" ? sessions : sessions.filter((row) => row.sessionId.toLowerCase().includes(query.trim().toLowerCase()) || (row.title ?? "").toLowerCase().includes(query.trim().toLowerCase()) || (row.cwd ?? "").toLowerCase().includes(query.trim().toLowerCase()));
  if (filtered.length === 0) {
    elements.push({
      tag: "markdown",
      content: query === void 0 || query.trim() === "" ? archived ? t("sessions.list.emptyArchived") : t("sessions.list.empty") : t("sessions.list.noMatch", { query })
    });
    return {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: "plain_text", content: t("sessions.list.title") },
        template: "wathet"
      },
      elements
    };
  }
  const pageCount = Math.max(1, Math.ceil(filtered.length / SESSION_PAGE_SIZE));
  const requestedPage = Number.isInteger(options.page) ? options.page : 0;
  const pageIndex = Math.min(Math.max(requestedPage, 0), pageCount - 1);
  const pageSessions = filtered.slice(pageIndex * SESSION_PAGE_SIZE, (pageIndex + 1) * SESSION_PAGE_SIZE);
  const optionFor = (row) => ({
    text: {
      tag: "plain_text",
      content: `${stripAngleBrackets(row.title === void 0 || row.title.trim() === "" ? t("common.untitled") : row.title.trim())}${row.current ? ` ${t("sessions.badge.currentMark")}` : ""}${row.live ? ` ${t("sessions.badge.liveMark")}` : ""} \xB7 ${row.sessionId}`
    },
    value: row.sessionId
  });
  elements.push({
    tag: "action",
    actions: [
      {
        tag: "select_static",
        placeholder: { tag: "plain_text", content: t("sessions.list.placeholder") },
        options: pageSessions.map(optionFor),
        value: actionValue({ kind: "session-select" })
      }
    ]
  });
  elements.push({
    tag: "action",
    actions: [
      {
        tag: "select_static",
        placeholder: { tag: "plain_text", content: t("sessions.list.switchPlaceholder") },
        options: pageSessions.map(optionFor),
        value: actionValue({ kind: "session-switch" })
      }
    ]
  });
  if (pageCount > 1) {
    const nav = [];
    if (pageIndex > 0) {
      nav.push({
        tag: "button",
        text: { tag: "plain_text", content: t("card.page.prev") },
        value: actionValue({ kind: "session-page", page: pageIndex - 1 })
      });
    }
    if (pageIndex < pageCount - 1) {
      nav.push({
        tag: "button",
        text: { tag: "plain_text", content: t("card.page.next") },
        value: actionValue({ kind: "session-page", page: pageIndex + 1 })
      });
    }
    elements.push({ tag: "action", actions: nav });
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: t("sessions.list.page", { current: pageIndex + 1, total: pageCount, count: filtered.length }) }]
    });
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("sessions.list.title") }, template: "wathet" },
    elements
  };
}
function buildSessionDetailCard(view, canMutate, canFork = false) {
  const rows = [
    `**${stripAngleBrackets(view.title ?? t("common.untitled"))}**`,
    `\`${view.sessionId}\``,
    view.cwd !== void 0 ? t("sessions.detail.cwd", { cwd: view.cwd }) : t("sessions.detail.cwdNone"),
    view.createdAt > 0 ? t("sessions.detail.created", { age: ageLabel(view.createdAt) }) : t("sessions.detail.createdNone"),
    view.lastActivityAt !== void 0 && view.lastActivityAt > 0 ? t("sessions.detail.lastActivity", { age: ageLabel(view.lastActivityAt) }) : t("sessions.detail.lastActivityNone"),
    t("sessions.detail.messages", { count: view.messageCount }),
    ...view.lastSummary !== void 0 && view.lastSummary !== "" ? ["", t("sessions.detail.lastAnswer"), view.lastSummary.slice(0, 200)] : [],
    ...view.archived ? ["", t("sessions.detail.archived")] : []
  ];
  const actions = [];
  if (!view.current && !view.archived) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("sessions.action.resume") },
      type: "primary",
      value: actionValue({
        kind: "resume-session",
        sessionId: view.sessionId,
        ...view.cwd !== void 0 ? { cwd: view.cwd } : {}
      })
    });
  }
  if (canMutate && !view.archived) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("sessions.action.rename") },
      value: actionValue({ kind: "session-rename", sessionId: view.sessionId })
    });
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("sessions.action.archive") },
      value: actionValue({ kind: "session-archive", sessionId: view.sessionId })
    });
  }
  if (canFork && !view.archived) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("sessions.action.fork") },
      value: actionValue({
        kind: "session-fork",
        sessionId: view.sessionId,
        ...view.cwd !== void 0 ? { cwd: view.cwd } : {}
      })
    });
  }
  if (view.messageCount > 0) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: t("sessions.action.history") },
      value: actionValue({ kind: "session-history", sessionId: view.sessionId })
    });
  }
  actions.push({
    tag: "button",
    text: { tag: "plain_text", content: t("sessions.action.export") },
    value: actionValue({ kind: "session-export", sessionId: view.sessionId })
  });
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: t("sessions.detail.title") },
      template: "wathet"
    },
    elements: [
      { tag: "markdown", content: rows.join("\n") },
      { tag: "hr" },
      { tag: "action", actions }
    ]
  };
}
var SESSION_HISTORY_MESSAGE_MAX = 1400;
function buildSessionHistoryCard(detail, requestedPage = 0) {
  const messages = Array.isArray(detail.messages) ? detail.messages : [];
  const page = sessionHistoryPage(messages, requestedPage);
  const title = detail.title === void 0 || detail.title === "" ? t("common.untitled") : detail.title;
  const elements = [
    { tag: "markdown", content: "**" + stripAngleBrackets(title) + "** \xB7 " + detail.sessionId },
    { tag: "note", elements: [{ tag: "plain_text", content: t("sessions.history.page", { current: page.page + 1, total: page.pageCount, count: page.total }) }] },
    { tag: "hr" }
  ];
  if (page.total === 0) {
    elements.push({ tag: "markdown", content: t("sessions.history.empty") });
  }
  page.messages.forEach((message, index) => {
    let text = message.text;
    if (text.length > SESSION_HISTORY_MESSAGE_MAX)
      text = text.slice(0, SESSION_HISTORY_MESSAGE_MAX) + t("sessions.history.truncated");
    elements.push({
      tag: "markdown",
      content: `**${message.role === "user" ? t("sessions.history.user") : t("sessions.history.assistant")}**

${text}`
    });
    if (index < page.messages.length - 1)
      elements.push({ tag: "hr" });
  });
  if (page.pageCount > 1) {
    const navigation = [];
    if (page.page > 0)
      navigation.push({
        tag: "button",
        text: { tag: "plain_text", content: t("sessions.history.newer") },
        value: actionValue({ kind: "session-history-page", sessionId: detail.sessionId, page: page.page - 1 })
      });
    if (page.page < page.pageCount - 1)
      navigation.push({
        tag: "button",
        text: { tag: "plain_text", content: t("sessions.history.older") },
        value: actionValue({ kind: "session-history-page", sessionId: detail.sessionId, page: page.page + 1 })
      });
    elements.push({ tag: "action", actions: navigation });
  }
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: t("sessions.history.title") }, template: "wathet" },
    elements
  };
}

// src/panel/views/PanelViewStates.js
var MenuViewState = class {
  key = "menu";
  asyncData = true;
  async render(ctx, chatId, view) {
    const page = view.kind === "menu" ? view.page : 0;
    const visibility = ctx.sessionVisibility;
    const scope = visibility === "chat" ? "chat" : visibility === "workspace" ? "workspace" : "all";
    let rows = [];
    try {
      rows = await ctx.loadSessions(chatId, false, scope) ?? [];
    } catch (error) {
      ctx.logger?.warn?.(`dashboard session load failed: ${String(error)}`);
    }
    return ctx.buildMenuCard(chatId, page, rows);
  }
};
var InputViewState = class {
  key = "input";
  asyncData = false;
  render(_ctx, _chatId, view) {
    if (view.kind !== "input")
      return Promise.resolve(this.fallback());
    const spec = panelInputCopy(view.command);
    return Promise.resolve(buildInputCard({
      title: spec.title,
      hint: spec.hint,
      fieldName: spec.fieldName,
      placeholder: spec.placeholder,
      submitLabel: spec.submitLabel,
      command: view.command,
      ...view.kind === "input" && view.sessionId !== void 0 ? { sessionId: view.sessionId } : {},
      ...view.kind === "input" && view.workspaceId !== void 0 ? { workspaceId: view.workspaceId } : {}
    }));
  }
  /** Defensive fallback for a malformed view (unreachable in practice). */
  fallback() {
    return buildInputCard({
      title: t("panel.input.fallback.title"),
      hint: t("panel.input.fallback.hint"),
      fieldName: "value",
      placeholder: t("panel.input.fallback.placeholder"),
      submitLabel: t("panel.input.fallback.submit"),
      command: "cd"
    });
  }
};
var ConfirmViewState = class {
  key = "confirm";
  asyncData = false;
  render(_ctx, _chatId, view) {
    if (view.kind !== "confirm")
      return Promise.resolve(this.fallback());
    const spec = panelConfirmCopy(view.command);
    return Promise.resolve(buildConfirmCard({
      title: spec.title,
      message: spec.message,
      confirmLabel: spec.confirmLabel,
      command: view.command
    }));
  }
  /** Defensive fallback for a malformed view (unreachable in practice). */
  fallback() {
    return buildConfirmCard({
      title: t("panel.confirm.fallback.title"),
      message: t("panel.confirm.fallback.message"),
      confirmLabel: t("panel.confirm.fallback.submit"),
      command: "clear"
    });
  }
};
var SessionsViewState = class {
  key = "sessions";
  asyncData = true;
  async render(ctx, chatId, view) {
    const archived = view.kind === "sessions" ? view.archived : false;
    const query = view.kind === "sessions" ? view.query : void 0;
    const requestedScope = view.kind === "sessions" ? view.scope : void 0;
    const scope = ctx.sessionVisibility === "chat" ? "chat" : ctx.sessionVisibility === "workspace" && (requestedScope === void 0 || requestedScope === "all") ? "workspace" : requestedScope ?? "all";
    const availableScopes = ctx.sessionVisibility === "chat" ? ["chat"] : ctx.sessionVisibility === "workspace" ? ["workspace", "chat"] : ["all", "workspace", "chat"];
    const page = view.kind === "sessions" && Number.isInteger(view.page) ? view.page : 0;
    const rows = await ctx.loadSessions(chatId, archived, scope, query);
    return buildSessionsCard(rows ?? [], archived, query, {
      scope,
      availableScopes,
      workspacePath: ctx.workspaceCwd(chatId),
      page
    });
  }
};
var SessionDetailViewState = class {
  key = "session-detail";
  asyncData = true;
  async render(ctx, chatId, view) {
    const sessionId = view.kind === "session-detail" ? view.sessionId : t("panel.view.unknownSession");
    const detail = await ctx.sessionDetail(chatId, sessionId);
    if (detail === void 0)
      return this.unknown(sessionId, ctx);
    return buildSessionDetailCard(detail, ctx.canMutateSessions, ctx.canForkSessions);
  }
  /** The session is unknown (stale list): render an inert placeholder. */
  unknown(sessionId, ctx) {
    return buildSessionDetailCard({
      sessionId,
      title: t("panel.view.unknownSession"),
      cwd: void 0,
      createdAt: 0,
      messageCount: 0,
      lastSummary: void 0,
      live: false,
      current: false,
      archived: false
    }, ctx.canMutateSessions, ctx.canForkSessions);
  }
};
var SessionHistoryViewState = class {
  key = "session-history";
  asyncData = true;
  async render(ctx, chatId, view) {
    const sessionId = view.kind === "session-history" ? view.sessionId : t("panel.view.unknownSession");
    const page = view.kind === "session-history" && Number.isInteger(view.page) ? view.page : 0;
    const detail = await ctx.sessionDetail(chatId, sessionId);
    if (detail === void 0) {
      return buildSessionHistoryCard({
        sessionId,
        title: t("panel.view.unknownSession"),
        messages: []
      }, 0);
    }
    return buildSessionHistoryCard(detail, page);
  }
};
var RepoPickerViewState = class {
  key = "picker:repo";
  asyncData = true;
  async render(ctx, _chatId, view) {
    const roots = view.kind === "picker" && view.picker === "repo" ? view.roots ?? ctx.repoRoots : [];
    const page = view.kind === "picker" && view.picker === "repo" ? view.page : 0;
    const projects = await ctx.listProjects(roots);
    return buildRepoPickerCard(projects, roots, page);
  }
};
var WorkspacePickerViewState = class {
  key = "picker:workspace";
  asyncData = true;
  async render(ctx, chatId, view) {
    const roots = view.kind === "picker" && view.picker === "workspace" ? view.roots ?? ctx.repoRoots : [];
    const page = view.kind === "picker" && view.picker === "workspace" ? view.page : 0;
    const query = view.kind === "picker" && view.picker === "workspace" ? view.query : void 0;
    const workspaces = await ctx.listWorkspaces(roots);
    const currentCwd = ctx.workspaceCwd(chatId);
    return buildWorkspacePickerCard(workspaces, currentCwd, roots, page, {
      query,
      recentPaths: ctx.recentWorkspaces(),
      favoritePaths: ctx.favoriteWorkspaces()
    });
  }
};
var WorkspaceDetailViewState = class {
  key = "workspace-detail";
  asyncData = true;
  async render(ctx, chatId, view) {
    const workspaceId = view.kind === "workspace-detail" ? view.workspaceId : "";
    const workspace = workspaceId === "" ? void 0 : await ctx.workspaceDetail(workspaceId);
    return buildWorkspaceDetailCard(workspace, ctx.workspaceCwd(chatId));
  }
};
var WorkspaceRemoveConfirmViewState = class {
  key = "workspace-remove-confirm";
  asyncData = true;
  async render(ctx, _chatId, view) {
    const workspaceId = view.kind === "workspace-remove-confirm" ? view.workspaceId : "";
    const workspace = workspaceId === "" ? void 0 : await ctx.workspaceDetail(workspaceId);
    return buildConfirmCard({
      title: t("command.confirm.remove-workspace.title"),
      message: workspace === void 0 ? t("card.workspace.unknown") : t("command.confirm.remove-workspace.message", { name: workspace.name, path: workspace.path }),
      confirmLabel: t("command.confirm.remove-workspace.submit"),
      command: "remove-workspace",
      kind: "workspace-remove-confirm",
      workspaceId
    });
  }
};
var ModelPickerViewState = class {
  key = "picker:model";
  asyncData = true;
  async render(ctx, chatId, _view) {
    const options = await ctx.loadModelOptions();
    const current = ctx.currentModelSelection(chatId);
    const withCurrent = (options ?? []).map((option) => ({
      ...option,
      current: option.value === current
    }));
    return buildModelPickerCard(withCurrent, current);
  }
};
var AgentPresetPickerViewState = class {
  key = "picker:agent-preset";
  asyncData = true;
  async render(ctx, chatId, view) {
    const page = view.kind === "picker" && view.picker === "agent-preset" ? view.page : 0;
    const presets = await ctx.loadAgentPresetOptions(chatId);
    return buildAgentPresetPickerCard(presets ?? [], page);
  }
};
var PermissionPickerViewState = class {
  key = "picker:permission";
  asyncData = true;
  async render(ctx, chatId, _view) {
    const service = ctx.permissionPresets();
    if (service === void 0) {
      return {
        config: { wide_screen_mode: true },
        header: {
          title: { tag: "plain_text", content: t("command.cmd.permission.label") },
          template: "wathet"
        },
        elements: [
          {
            tag: "markdown",
            content: t("panel.permission.serviceUnavailable")
          }
        ]
      };
    }
    const agent = await ctx.ensureAgent(chatId);
    const currentPreset = service.current(agent.session);
    const presets = service.names.map((name3) => {
      const option = service.optionOf(name3);
      return {
        name: name3,
        label: permissionPresetLabel(option.name ?? name3),
        description: option.description,
        current: name3 === currentPreset
      };
    });
    return buildPermissionPickerCard(presets);
  }
};

// src/panel/views/registry.js
function buildPanelViewRegistry() {
  const registry = new PanelViewRegistry();
  for (const state of [
    new MenuViewState(),
    new InputViewState(),
    new ConfirmViewState(),
    new SessionsViewState(),
    new SessionDetailViewState(),
    new SessionHistoryViewState(),
    new RepoPickerViewState(),
    new WorkspacePickerViewState(),
    new WorkspaceDetailViewState(),
    new WorkspaceRemoveConfirmViewState(),
    new ModelPickerViewState(),
    new AgentPresetPickerViewState(),
    new PermissionPickerViewState()
  ]) {
    registry.register(state);
  }
  return registry;
}

// src/projects.js
import { execFile } from "node:child_process";
import { readdir, stat as stat2 } from "node:fs/promises";
import { basename as basename3, join as join3, resolve as resolve2 } from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var DEFAULT_MAX_SCAN_DIRS = 4e3;
var DEFAULT_MAX_SCAN_MS = 4e3;
var SKIP_ENTRIES = /* @__PURE__ */ new Set(["node_modules", "vendor", "dist"]);
async function runGit(args, cwd, ceilingDir) {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      timeout: 5e3,
      encoding: "utf-8",
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        ...ceilingDir !== void 0 ? { GIT_CEILING_DIRECTORIES: ceilingDir } : {}
      }
    });
    return stdout.trim();
  } catch {
    return null;
  }
}
async function isValidGitMarker(parentDir) {
  const gitPath = join3(parentDir, ".git");
  let stats;
  try {
    stats = await stat2(gitPath);
  } catch {
    return false;
  }
  if (stats.isFile())
    return true;
  if (stats.isDirectory()) {
    try {
      await stat2(join3(gitPath, "HEAD"));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
async function getGitRef(dir, ceilingDir) {
  const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], dir, ceilingDir);
  if (branch && branch !== "HEAD")
    return branch;
  const tag = await runGit(["describe", "--tags", "--exact-match", "HEAD"], dir, ceilingDir);
  if (tag)
    return tag;
  const sha = await runGit(["rev-parse", "--short", "HEAD"], dir, ceilingDir);
  return sha || "unknown";
}
function describeDetachedHead(headSha) {
  return headSha ? headSha.slice(0, 7) : "unknown";
}
async function getGitCommonDir(dir, ceilingDir) {
  const out = await runGit(["rev-parse", "--git-common-dir"], dir, ceilingDir);
  return out ? resolve2(dir, out) : dir;
}
function parseWorktreeList(output) {
  const entries = [];
  let currentPath = "";
  let currentHead = "";
  let currentBranch = "";
  for (const line of [...output.split("\n"), ""]) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line.startsWith("HEAD ")) {
      currentHead = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      currentBranch = line.slice("branch ".length).replace("refs/heads/", "");
    } else if (line === "" && currentPath !== "") {
      entries.push({
        path: currentPath,
        branch: currentBranch || (currentHead !== "" ? describeDetachedHead(currentHead) : "unknown")
      });
      currentPath = "";
      currentHead = "";
      currentBranch = "";
    }
  }
  return entries;
}
async function scanRepoFromAnyWorktree(anyWorktreePath, options, ceilingDir) {
  const fallback = [
    {
      name: basename3(anyWorktreePath),
      path: anyWorktreePath,
      type: "repo",
      branch: await getGitRef(anyWorktreePath, ceilingDir)
    }
  ];
  const output = await runGit(["worktree", "list", "--porcelain"], anyWorktreePath, ceilingDir);
  if (output === null)
    return fallback;
  const entries = parseWorktreeList(output);
  if (entries.length === 0)
    return fallback;
  const first = entries[0];
  if (first === void 0)
    return fallback;
  const repoName = basename3(first.path);
  const includeWorktrees = options.includeWorktrees !== false;
  return entries.filter((_entry, index) => includeWorktrees || index === 0).map((entry, index) => ({
    name: repoName,
    path: entry.path,
    type: index === 0 ? "repo" : "worktree",
    branch: entry.branch
  }));
}
function compareProjects(a, b) {
  if (a.type !== b.type)
    return a.type === "repo" ? -1 : 1;
  return a.name.localeCompare(b.name) || a.branch.localeCompare(b.branch);
}
async function scanProjects(baseDir, maxDepth = 3, options = {}) {
  const projects = [];
  const seenRepos = /* @__PURE__ */ new Set();
  const seenPaths = /* @__PURE__ */ new Set();
  const maxScanDirs = options.maxScanDirs ?? DEFAULT_MAX_SCAN_DIRS;
  const maxScanMs = options.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const deadline = Date.now() + maxScanMs;
  let dirsVisited = 0;
  let budgetReason = null;
  const overBudget = () => {
    if (dirsVisited >= maxScanDirs) {
      budgetReason ??= "dirs";
      return true;
    }
    if (Date.now() >= deadline) {
      budgetReason ??= "time";
      return true;
    }
    return false;
  };
  const walk = async (dir, depth) => {
    if (depth > maxDepth || overBudget())
      return;
    dirsVisited += 1;
    let entries;
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    if (entries.includes(".git") && await isValidGitMarker(dir)) {
      const commonDir = await getGitCommonDir(dir, baseDir);
      if (seenRepos.has(commonDir))
        return;
      seenRepos.add(commonDir);
      for (const project of await scanRepoFromAnyWorktree(dir, options, baseDir)) {
        if (!seenPaths.has(project.path)) {
          seenPaths.add(project.path);
          projects.push(project);
        }
      }
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(".") || SKIP_ENTRIES.has(entry))
        continue;
      if (overBudget())
        return;
      const fullPath = join3(dir, entry);
      try {
        if ((await stat2(fullPath)).isDirectory()) {
          await walk(fullPath, depth + 1);
        }
      } catch {
      }
    }
  };
  await walk(baseDir, 0);
  projects.sort(compareProjects);
  if (budgetReason) {
    options.onBudgetExceeded?.({
      reason: budgetReason,
      dirsVisited,
      baseDir
    });
  }
  return projects;
}
async function scanMultipleProjects(baseDirs, maxDepth = 3, options = {}) {
  const seen = /* @__PURE__ */ new Set();
  const merged = [];
  for (const dir of baseDirs) {
    for (const project of await scanProjects(dir, maxDepth, options)) {
      if (!seen.has(project.path)) {
        seen.add(project.path);
        merged.push(project);
      }
    }
  }
  merged.sort(compareProjects);
  return merged;
}

// src/session-visibility.js
function effectiveSessionScope(configured, requested) {
  if (configured === "chat")
    return "chat";
  if (configured === "workspace" && requested === "all")
    return "workspace";
  return requested;
}
function filterSessionRowsByScope(rows, scope, options) {
  if (scope === "chat") {
    const visibleIds = new Set(options.chatSessionIds);
    return rows.filter((row) => visibleIds.has(row.sessionId));
  }
  if (scope !== "workspace")
    return [...rows];
  if (options.currentCwd === void 0) {
    const visibleIds = new Set(options.chatSessionIds);
    return rows.filter((row) => visibleIds.has(row.sessionId));
  }
  const currentKey = pathKey(options.currentCwd);
  return rows.filter((row) => row.cwd !== void 0 && pathKey(row.cwd) === currentKey);
}
function filterArchivedSessionRows(rows, archivedIds, archived) {
  if (archivedIds.size === 0)
    return archived ? [] : [...rows];
  return archived ? rows.filter((row) => archivedIds.has(row.sessionId)) : rows.filter((row) => !archivedIds.has(row.sessionId));
}
function pathKey(path) {
  const trimmed = path.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

// src/interaction-routing.js
function feishuChatForRequest(sessionMap, request) {
  const sessionId = request?.agent?.session?.id;
  if (sessionId === void 0 || sessionId === null) return void 0;
  return sessionMap.chatFor(String(sessionId));
}
function cardActionDeniedBy(action, allowedChats = [], allowedUsers = []) {
  if (allowedUsers.length > 0 && !allowedUsers.includes(action.operatorOpenId)) {
    return "user";
  }
  if (allowedChats.length > 0 && !allowedChats.includes(action.chatId)) {
    return "chat";
  }
  return void 0;
}

// src/workspaces.js
import { readdir as readdir2, stat as stat3 } from "node:fs/promises";
import { basename as basename4, dirname, resolve as resolve3 } from "node:path";
var DEFAULT_MAX_ENTRIES = 200;
var SKIPPED_NAMES = /* @__PURE__ */ new Set(["node_modules", "vendor", "dist"]);
function compareText(left, right) {
  if (left < right)
    return -1;
  if (left > right)
    return 1;
  return 0;
}
function compareDirectories(left, right) {
  return compareText(left.name, right.name) || compareText(left.path, right.path);
}
function pathKey2(path) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}
async function listWorkspaceDirectories(roots, options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : DEFAULT_MAX_ENTRIES;
  const directories = [];
  const seenPaths = /* @__PURE__ */ new Set();
  for (const root of roots) {
    if (directories.length >= maxEntries)
      break;
    const absoluteRoot = resolve3(root);
    let names;
    try {
      names = await readdir2(absoluteRoot);
    } catch {
      continue;
    }
    names.sort(compareText);
    for (const name3 of names) {
      if (directories.length >= maxEntries)
        break;
      if (name3.startsWith(".") || SKIPPED_NAMES.has(name3))
        continue;
      const path = resolve3(absoluteRoot, name3);
      const key = pathKey2(path);
      if (seenPaths.has(key))
        continue;
      try {
        if (!(await stat3(path)).isDirectory())
          continue;
      } catch {
        continue;
      }
      seenPaths.add(key);
      directories.push({ name: name3, path, root: absoluteRoot });
    }
  }
  for (const candidate of options.extraPaths ?? []) {
    if (directories.length >= maxEntries)
      break;
    const path = resolve3(candidate);
    const key = pathKey2(path);
    if (seenPaths.has(key))
      continue;
    try {
      if (!(await stat3(path)).isDirectory())
        continue;
    } catch {
      continue;
    }
    const matchingRoot = roots.map((root) => resolve3(root)).filter((root) => pathKey2(path) === pathKey2(root) || pathKey2(path).startsWith(`${pathKey2(root)}\\`) || pathKey2(path).startsWith(`${pathKey2(root)}/`)).sort((left, right) => right.length - left.length)[0];
    seenPaths.add(key);
    directories.push({ name: basename4(path), path, root: matchingRoot ?? dirname(path) });
  }
  directories.sort(compareDirectories);
  return directories;
}
async function listRegisteredWorkspaces(registry) {
  const workspaces = typeof registry?.list === "function" ? registry.list() : [];
  return Promise.all(workspaces.map(async (workspace) => {
    let status = "ok";
    if (typeof workspace.status === "function") {
      try {
        status = await workspace.status();
      } catch {
        status = "missing-dir";
      }
    }
    return {
      workspaceId: String(workspace.id),
      name: workspace.title?.trim() || basename4(workspace.path),
      path: workspace.path,
      root: dirname(workspace.path),
      registered: true,
      sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
      status
    };
  }));
}

// src/bridge.js
function sniffExtension(data) {
  const head = data.slice(0, 8);
  const startsWith = (bytes) => bytes.every((b, i) => head[i] === b);
  const text = new TextDecoder().decode(head);
  if (startsWith([37, 80, 68, 70]))
    return "pdf";
  if (startsWith([80, 75, 3, 4]) || startsWith([80, 75, 5, 6]))
    return "zip";
  if (startsWith([137, 80, 78, 71]))
    return "png";
  if (startsWith([255, 216, 255]))
    return "jpg";
  if (text.startsWith("GIF8"))
    return "gif";
  if (startsWith([82, 73, 70, 70]) && String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === "WEBP")
    return "webp";
  if (startsWith([82, 73, 70, 70]) && String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === "AVI ")
    return "avi";
  if (data[4] === 102 && data[5] === 116 && data[6] === 121 && data[7] === 112)
    return "mp4";
  if (startsWith([26, 69, 223, 163]))
    return "webm";
  if (text.startsWith('{"') || text.startsWith("[{"))
    return "json";
  if (text.startsWith("<?xml"))
    return "xml";
  const printable = [...head].every((b) => b === 9 || b === 10 || b === 13 || b >= 32 && b <= 126);
  if (printable)
    return "txt";
  return "bin";
}
function isSoloGroup(stats) {
  return stats.userCount <= 1 && stats.botCount <= 1;
}
function stripBotMention(text, message, botOpenId) {
  if (!text.includes("@") || botOpenId === void 0)
    return text;
  const tokens = (message.mentionTokens ?? []).filter((mention) => mention.openId === botOpenId).map((mention) => mention.key).filter((key) => key !== "").sort((left, right) => right.length - left.length);
  if (tokens.length === 0)
    return text;
  let cleaned = text;
  for (const token of new Set(tokens))
    cleaned = cleaned.split(token).join(" ");
  return cleaned.replace(/\s+/g, " ").trim();
}
function queueMessageText(message) {
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}
function imageMediaType(extension) {
  switch (extension) {
    case "png":
      return "image/png";
    case "jpg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    default:
      return void 0;
  }
}
async function listProjects(roots) {
  return scanMultipleProjects(roots);
}
var Bridge = class _Bridge {
  options;
  /** Bound process-local metadata for long-lived shared bots. Active chats
   * are retained while recoverable work exists; per-chat work is capped. */
  static CHAT_STATE_LIMIT = 500;
  static THREAD_IDS_PER_CHAT_LIMIT = 100;
  static TERMINAL_QUEUE_CARD_LIMIT = 40;
  static DEFAULT_MAX_QUEUED_TURNS = 50;
  static DEFAULT_MAX_PENDING_ATTACHMENTS = 20;
  dedup = new MessageDeduplicator();
  disposed = false;
  /** Epoch ms of the last accepted inbound message (any chat), for
   *  `/feishu-status`. */
  lastInboundAtValue;
  /** The streaming-card state machine (per-chat state + single render path). */
  streaming;
  /** The panel state machine (view stack + single render path). */
  panel;
  /** Panel card actions (Strategy registry; Template Method lifecycle). */
  panelActions = buildPanelActionRegistry();
  /** Panel view states (Strategy registry; async-ness declared per view). */
  panelViews = buildPanelViewRegistry();
  /** Pending coalesced panel auto-refresh timers, per chat. */
  panelRefreshTimers = /* @__PURE__ */ new Map();
  /** Approval/question card flows (one resolve path per pending interaction). */
  interactions;
  /** Last user whose accepted message started a turn, per chat (proactive
   *  @-mention target for error/approval/question posts in groups). */
  requesterOpenIds = /* @__PURE__ */ new Map();
  /** Chat type of the last accepted message per chat (`p2p` needs no @). */
  chatTypes = /* @__PURE__ */ new Map();
  /** Last accepted message/card interaction per chat (LRU order). */
  chatActivity = /* @__PURE__ */ new Map();
  /** Group topic roots/thread ids that were started by this bot. */
  ownedThreads = /* @__PURE__ */ new Map();
  /**
   * Pending inbound attachments per chat (inbound-wait-instruction): bare
   * attachment messages (file/image/video — no text) register here instead
   * of starting a turn. The next text message in the chat drains the list
   * into its turn, in order. Persisted across restarts.
   */
  pendingInbound = /* @__PURE__ */ new Map();
  /**
   * The per-item queue card registry (message-queue). One dedicated card per
   * queued message, one lifecycle state per card — NO shared "N queued" card
   * and NO recall/re-post single-card invariant. `Map<chatId, Map<itemId,
   * entry>>`; the entry carries the owning card's message id (for in-place
   * `updateCard`), the item's lifecycle state, and its text (needed to render
   * the retained marker card after the item leaves the inbox).
   */
  queueCards = /* @__PURE__ */ new Map();
  /**
   * The surface-owned, in-memory queue of a chat's pending non-steer messages
   * (message-queue). Unlike `inbox.nextTurn` — which the agent loop auto-claims
   * at its own step boundary and would bypass `deliverTurn` — these items are
   * never handed to the inbox: after the current turn ends the surface delivers
   * them ITSELF via `deliverQueuedTurn`, which opens each streaming card.
   * Persisted across restarts.
   */
  queued = /* @__PURE__ */ new Map();
  /** Per-chat promise tails. Feishu invokes event handlers without awaiting
   *  them, so every state-mutating entry point must join the same queue. */
  chatTasks = /* @__PURE__ */ new Map();
  /**
   * The user to proactively @ for a chat: the last accepted sender, only in
   * groups (a p2p chat is single-user; an @ there is noise). Returns the
   * card-markdown mention prefix, or '' when none applies.
   * @param chatId - the chat.
   * @returns `<at id="…"></at> ` or ''.
   */
  cardMentionFor(chatId) {
    if (this.chatTypes.get(chatId) !== "group")
      return "";
    const requester = this.requesterOpenIds.get(chatId);
    return requester === void 0 ? "" : `<at id="${requester}"></at> `;
  }
  /**
   * The text-message mention prefix for proactive notices (same rules as
   * {@link cardMentionFor}, but the text-channel `<at user_id="…">` form).
   * @param chatId - the chat.
   * @returns `<at user_id="…"></at> ` or ''.
   */
  textMentionFor(chatId) {
    if (this.chatTypes.get(chatId) !== "group")
      return "";
    const requester = this.requesterOpenIds.get(chatId);
    return requester === void 0 ? "" : `<at user_id="${requester}"></at> `;
  }
  /** The live agent for a chat, or `undefined` (no session or not attached). */
  liveAgent(chatId) {
    const sessionId = this.options.sessionMap.get(chatId);
    return sessionId === void 0 ? void 0 : this.options.agentStore.get(sessionId);
  }
  /** Resolve optional DSH services at the moment they are used. Cordis may
   *  finish mounting sibling rows after this plugin's apply() runs; keeping
   *  startup snapshots would leave otherwise healthy controls disabled for
   *  the whole process. Direct values remain supported for tests and older
   *  embedders. */
  sessionTitleService() {
    return this.options.getSessionTitle?.() ?? this.options.sessionTitle;
  }
  permissionPresetsService() {
    return this.options.getPermissionPresets?.() ?? this.options.permissionPresets;
  }
  planModeService() {
    return this.options.getPlanMode?.() ?? this.options.planMode;
  }
  agentDefaultModelService() {
    return this.options.getAgentDefaultModel?.() ?? this.options.agentDefaultModel;
  }
  llmService() {
    return this.options.getLlm?.() ?? this.options.llm;
  }
  agentPresetsService() {
    return this.options.getAgentPresets?.() ?? this.options.agentPresets;
  }
  disposeEvents;
  disposeStream;
  commands = new CommandRegistry();
  constructor(options) {
    this.options = options;
    const restoredState = this.restoreSurfaceState();
    this.streaming = new StreamingCardController(this.streamingHost());
    this.panel = new PanelController(this.panelHost());
    this.panel.restoreState(restoredState?.panel);
    this.interactions = new InteractionCardController(this.interactionHost());
    this.pruneInactiveChatState();
    options.transport.onMessage((message) => {
      void this.handleMessage(message).catch((error) => {
        options.logger.error(`feishu message handling failed: ${String(error)}`);
      });
    });
    options.transport.onCardAction((action) => {
      void this.handleCardAction(action).catch((error) => {
        options.logger.error(`feishu card action handling failed: ${String(error)}`);
      });
    });
    this.disposeEvents = options.onSessionEvent((sessionId, event) => {
      void this.handleEvent(sessionId, event).catch((error) => {
        options.logger.error(`session event handling failed: ${String(error)}`);
      });
    });
    this.disposeStream = options.onAssistantStream((sessionId, frame) => {
      if (this.disposed)
        return;
      try {
        this.streaming.handleAssistantStream(sessionId, frame);
      } catch (error) {
        options.logger.error(`assistant stream handling failed: ${String(error)}`);
      }
    });
    registerSurfaceCommands(this.commands, this.commandHost());
  }
  /** Restore bounded Feishu-only state without touching DSH session logs. */
  restoreSurfaceState() {
    const state = this.options.surfaceState?.load();
    if (state === void 0)
      return;
    if (Array.isArray(state.dedupIds))
      this.dedup.restore(state.dedupIds);
    for (const [chatId, files] of Object.entries(state.pendingInbound ?? {})) {
      if (Array.isArray(files)) {
        const valid = files.filter((entry) => entry !== null && typeof entry === "object");
        const restored = valid.slice(0, this.options.maxPendingAttachments ?? _Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS);
        if (restored.length < valid.length)
          this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess pending attachment(s) for chat ${chatId}`);
        if (restored.length > 0)
          this.pendingInbound.set(chatId, restored);
      }
    }
    for (const [chatId, items] of Object.entries(state.queued ?? {})) {
      if (!Array.isArray(items))
        continue;
      const valid = items.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.message?.id === "string" && entry.feishu?.chatId === chatId).map((entry) => ({ ...entry, status: "queued" }));
      const restored = valid.slice(0, this.options.maxQueuedTurns ?? _Bridge.DEFAULT_MAX_QUEUED_TURNS);
      if (restored.length < valid.length)
        this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess queued turn(s) for chat ${chatId}`);
      if (restored.length === 0)
        continue;
      this.queued.set(chatId, restored);
      this.queueCards.set(chatId, new Map(restored.map((entry) => [entry.message.id, entry])));
    }
    for (const [chatId, ids] of Object.entries(state.ownedThreads ?? {})) {
      if (Array.isArray(ids))
        this.ownedThreads.set(chatId, new Set(ids.filter((id) => typeof id === "string" && id !== "").slice(-_Bridge.THREAD_IDS_PER_CHAT_LIMIT)));
    }
    for (const [chatId, openId] of Object.entries(state.requesterOpenIds ?? {})) {
      if (typeof openId === "string" && openId !== "")
        this.requesterOpenIds.set(chatId, openId);
    }
    for (const [chatId, type] of Object.entries(state.chatTypes ?? {})) {
      if (type === "p2p" || type === "group")
        this.chatTypes.set(chatId, type);
    }
    const chatIds = /* @__PURE__ */ new Set([
      ...this.pendingInbound.keys(),
      ...this.queued.keys(),
      ...this.ownedThreads.keys(),
      ...this.requesterOpenIds.keys(),
      ...this.chatTypes.keys(),
      ...Object.keys(state.chatActivity ?? {})
    ]);
    const restoredAt = Date.now();
    const activity = [...chatIds].map((chatId) => {
      const value = state.chatActivity?.[chatId];
      return [chatId, typeof value === "number" && Number.isFinite(value) && value > 0 ? value : restoredAt];
    });
    activity.sort((left, right) => left[1] - right[1]);
    for (const [chatId, at] of activity)
      this.chatActivity.set(chatId, at);
    return state;
  }
  /** Atomically persist dedup, pending files, queued turns and topic ownership. */
  async persistSurfaceState() {
    this.pruneInactiveChatState();
    await this.options.surfaceState?.persist({
      dedupIds: this.dedup.snapshot(),
      pendingInbound: Object.fromEntries([...this.pendingInbound].filter(([, entries]) => entries.length > 0)),
      queued: Object.fromEntries([...this.queued].filter(([, entries]) => entries.length > 0)),
      ownedThreads: Object.fromEntries([...this.ownedThreads].map(([chatId, ids]) => [chatId, [...ids]])),
      requesterOpenIds: Object.fromEntries(this.requesterOpenIds),
      chatTypes: Object.fromEntries(this.chatTypes),
      chatActivity: Object.fromEntries(this.chatActivity),
      panel: this.panel.snapshotState()
    });
  }
  /** Mark one chat recently active and reclaim only unprotected LRU chats. */
  touchChatState(chatId, at = Date.now()) {
    this.chatActivity.delete(chatId);
    this.chatActivity.set(chatId, at);
    this.pruneInactiveChatState();
  }
  /** Chats with live or recoverable work must never be evicted. */
  chatStateProtected(chatId) {
    return this.streaming?.isWorking(chatId) === true || this.chatTasks.has(chatId) || (this.pendingInbound.get(chatId)?.length ?? 0) > 0 || (this.queued.get(chatId)?.length ?? 0) > 0;
  }
  /** Reclaim stale presentation/mention metadata without touching DSH
   *  sessions or recoverable surface work. */
  pruneInactiveChatState() {
    if (this.chatActivity.size <= _Bridge.CHAT_STATE_LIMIT)
      return;
    for (const chatId of [...this.chatActivity.keys()]) {
      if (this.chatActivity.size <= _Bridge.CHAT_STATE_LIMIT)
        break;
      if (this.chatStateProtected(chatId))
        continue;
      this.chatActivity.delete(chatId);
      this.requesterOpenIds.delete(chatId);
      this.chatTypes.delete(chatId);
      this.ownedThreads.delete(chatId);
      this.queueCards.delete(chatId);
      if (this.options.transport.releaseChatState !== void 0)
        this.options.transport.releaseChatState(chatId);
      else
        this.options.transport.setReplyTarget?.(chatId, void 0);
      const refreshTimer = this.panelRefreshTimers.get(chatId);
      if (refreshTimer !== void 0) {
        clearTimeout(refreshTimer);
        this.panelRefreshTimers.delete(chatId);
      }
      this.panel?.evictChat(chatId);
      this.streaming?.evictChat(chatId);
    }
  }
  /** Resume the first queued turn per chat after transport startup. */
  async recoverPendingState() {
    for (const chatId of [...this.queued.keys()]) {
      await this.enqueueChat(chatId, async () => {
        if (!this.streaming.isWorking(chatId))
          await this.drainQueue(chatId);
        await this.persistSurfaceState();
      });
    }
  }
  /** Run one state mutation after all earlier work for the same chat. */
  enqueueChat(chatId, task) {
    if (this.disposed)
      return Promise.resolve();
    const previous = this.chatTasks.get(chatId) ?? Promise.resolve();
    let queued;
    queued = previous.catch(() => {
    }).then(() => this.disposed ? void 0 : task()).finally(() => {
      if (this.chatTasks.get(chatId) === queued)
        this.chatTasks.delete(chatId);
    });
    this.chatTasks.set(chatId, queued);
    return queued;
  }
  /** The InteractionCardHost the interaction controller delegates to. */
  interactionHost() {
    return {
      transport: this.options.transport,
      logger: this.options.logger,
      sessionMap: this.options.sessionMap,
      interactionTimeoutMs: this.options.interactionTimeoutMs,
      cardMentionFor: (chatId) => this.cardMentionFor(chatId),
      requesterOpenIdFor: (chatId) => this.requesterOpenIds.get(chatId),
      syncCard: (chatId) => this.streaming.syncCard(chatId)
    };
  }
  /** The StreamingCardHost the streaming controller delegates to: Bridge
   *  owns agent resolution and proactive mentions; the controller owns the
   *  card state machine. */
  streamingHost() {
    return {
      transport: this.options.transport,
      cards: this.options.cards,
      logger: this.options.logger,
      sessionMap: this.options.sessionMap,
      agentStore: this.options.agentStore,
      defaultCwd: this.options.defaultCwd,
      reactions: this.options.reactions,
      resolveAgent: (chatId, sessionId, cwd) => this.resolveAgent(chatId, sessionId, cwd),
      resolveContextWindow: (chatId, sessionId, cwd) => this.resolveContextWindow(chatId, sessionId, cwd),
      textMentionFor: (chatId) => this.textMentionFor(chatId),
      sendLogFile: (chatId) => this.sendLogFile(chatId).then(() => {
      })
    };
  }
  /** All surface commands (the control-panel button source). */
  commandsList() {
    return this.commands.list();
  }
  /** The PanelHost the panel controller delegates to: Bridge owns the
   *  business logic (result cards, streaming-card sync); view rendering goes
   *  through the view registry (PanelViewStates). */
  panelHost() {
    return {
      transport: this.options.transport,
      logger: this.options.logger,
      renderPanelView: (chatId, view) => this.panelViews.render(this.panelViewContext(), chatId, view),
      isAsyncView: (view) => this.panelViews.isAsync(view),
      buildMenuCard: (chatId, page, recentSessions) => this.buildPanelCardFor(chatId, page, recentSessions),
      syncCard: (chatId) => this.streaming.syncCard(chatId),
      resultCard: (chatId, result) => this.replyResultCard(chatId, result),
      text: (chatId, text) => this.options.transport.sendText(chatId, text)
    };
  }
  /** The seam every panel view state renders against: the Bridge's data
   *  sources (session list, project scan, model catalog, permission presets)
   *  plus the menu-card builder. View states depend on this interface, never
   *  on Bridge internals (see `panel/views/PanelViewContext.ts`). */
  panelViewContext() {
    return {
      buildMenuCard: (chatId, page, recentSessions) => this.buildPanelCardFor(chatId, page, recentSessions),
      loadSessions: (chatId, archived, scope, query) => this.loadSessions(chatId, archived, scope, query),
      sessionVisibility: this.options.sessionVisibility ?? "all",
      sessionDetail: (chatId, sessionId) => this.sessionDetailView(chatId, sessionId),
      listProjects: (roots) => listProjects(roots),
      repoRoots: this.options.repoRoots ?? [],
      listWorkspaces: async (roots) => {
        const registry = this.options.getWorkspaceRegistry?.();
        if (registry !== void 0 && typeof registry.list === "function") {
          return listRegisteredWorkspaces(registry);
        }
        this.options.logger.warn("[feishu] workspace registry unavailable; workspace picker degraded to directory discovery");
        return listWorkspaceDirectories(roots, {
          extraPaths: [
            ...this.options.sessionMap.favoriteWorkspaces(),
            ...this.options.sessionMap.recentWorkspaces(12)
          ]
        });
      },
      workspaceDetail: async (workspaceId) => {
        const registry = this.options.getWorkspaceRegistry?.();
        const workspace = registry?.get?.(workspaceId);
        if (workspace === void 0)
          return void 0;
        const [row] = await listRegisteredWorkspaces({ list: () => [workspace] });
        return row;
      },
      workspaceCwd: (chatId) => this.options.sessionMap.cwdFor(chatId),
      recentWorkspaces: () => this.options.sessionMap.recentWorkspaces(),
      favoriteWorkspaces: () => this.options.sessionMap.favoriteWorkspaces(),
      loadModelOptions: () => this.loadModelOptions(),
      currentModelSelection: (chatId) => this.currentModelSelection(chatId),
      loadAgentPresetOptions: (chatId) => this.loadAgentPresetOptions(chatId),
      ensureAgent: (chatId) => this.ensureAgent(chatId),
      permissionPresets: () => this.permissionPresetsService(),
      canMutateSessions: this.sessionTitleService() !== void 0 || this.options.getWorkspaceRegistry?.() !== void 0,
      canForkSessions: this.options.forkSession !== void 0
    };
  }
  /** The seam every panel action runs against: navigation (the panel
   *  controller), the working-state gate, the command registry, and the
   *  Bridge's business helpers. Actions depend on this interface, never on
   *  Bridge internals (see `panel/actions/PanelAction.ts`). The context is
   *  bound to ONE panel card (`messageId`) — every navigation updates that
   *  card, so tapping an old card updates itself, never a different one. */
  panelContext(messageId) {
    return {
      services: {
        transport: this.options.transport,
        sessionMap: this.options.sessionMap,
        agentStore: this.options.agentStore,
        logger: this.options.logger,
        defaultCwd: this.options.defaultCwd,
        requireWorkingDir: this.options.requireWorkingDir,
        repoRoots: this.options.repoRoots,
        sessionVisibility: this.options.sessionVisibility ?? "all",
        sessionTitle: this.sessionTitleService(),
        forkSession: this.options.forkSession,
        getWorkspaceRegistry: this.options.getWorkspaceRegistry,
        permissionPresets: this.permissionPresetsService(),
        planMode: this.planModeService(),
        agentDefaultModel: this.agentDefaultModelService(),
        llm: this.llmService(),
        agentPresets: this.agentPresetsService(),
        listSessions: this.options.listSessions
      },
      messageId,
      openPanel: (chatId) => this.openPanel(chatId),
      pushPanel: (chatId, view) => this.pushPanel(chatId, messageId, view),
      replacePanel: (chatId, view) => this.replacePanel(chatId, messageId, view),
      popPanel: (chatId) => this.popPanel(chatId, messageId),
      popToMenu: (chatId) => this.popToMenu(chatId, messageId),
      canReturn: (chatId) => this.panel.canReturn(chatId, messageId),
      popToDetail: (chatId) => this.popToDetail(chatId, messageId),
      panelViewFor: (chatId) => this.panelViewFor(chatId, messageId),
      panelStack: (chatId) => this.panelStack(chatId, messageId),
      runPanelOperation: (chatId, title, work, finish) => this.runPanelOperation(chatId, messageId, title, work, finish),
      replyResultCard: (chatId, result) => this.replyResultCard(chatId, result),
      replyText: (chatId, text) => this.options.transport.sendText(chatId, text),
      isWorking: (chatId) => this.refuseWhileWorking(chatId),
      allowedWhileWorking: (kind) => _Bridge.ALLOWED_WHILE_WORKING.has(kind),
      findCommand: (name3) => this.commands.find(name3),
      ensureAgent: (chatId) => this.ensureAgent(chatId),
      liveAgent: (chatId) => this.liveAgent(chatId),
      canAccessSession: (chatId, sessionId) => this.canAccessSession(chatId, sessionId),
      resumeSession: (chatId, sessionId, cwd) => this.resumeSession(chatId, sessionId, cwd),
      forkSession: (chatId, sessionId, cwd) => this.forkSession(chatId, sessionId, cwd),
      exportSessionLog: (chatId, sessionId) => this.exportSessionLog(chatId, sessionId),
      loadSessions: (chatId, archived, scope, query) => this.loadSessions(chatId, archived, scope, query),
      currentModelSelection: (chatId) => this.currentModelSelection(chatId),
      selectModel: (chatId, selection) => this.selectModel(chatId, selection),
      loadModelOptions: () => this.loadModelOptions(),
      selectAgentPreset: (chatId, preset) => this.selectAgentPreset(chatId, preset),
      resetChat: (chatId) => this.resetChatState(chatId),
      resolveDirectory: (input) => resolveDirectory(input),
      parseModelArg: (raw) => parseModelArg(raw)
    };
  }
  /**
   * Persist pending surface state, then detach subscriptions and controllers.
   * @returns a promise settled after durable state is flushed.
   */
  async dispose() {
    if (this.disposed)
      return;
    this.disposed = true;
    for (const timer of this.panelRefreshTimers.values())
      clearTimeout(timer);
    this.panelRefreshTimers.clear();
    this.disposeEvents();
    this.disposeStream();
    this.interactions.dispose();
    this.streaming.dispose();
    await Promise.allSettled([...this.chatTasks.values()]);
    await this.persistSurfaceState();
    this.panel.dispose();
    this.pendingInbound.clear();
    this.queued.clear();
    this.queueCards.clear();
    this.chatTasks.clear();
    this.requesterOpenIds.clear();
    this.chatTypes.clear();
    this.chatActivity.clear();
    this.ownedThreads.clear();
  }
  /**
   * Deliver an inbound message: dedup, resolve/create the chat's session,
   * open the turn's streaming card, and hand the message to the agent.
   * @param message - the normalized inbound message.
   */
  async handleMessage(message) {
    return this.enqueueChat(message.chatId, () => this.handleMessageNow(message));
  }
  /** Serialized implementation of {@link handleMessage}. */
  async handleMessageNow(message) {
    if (!this.dedup.claim(message.messageId))
      return;
    try {
      await this.handleClaimedMessage(message);
      this.dedup.commit(message.messageId);
      await this.persistSurfaceState();
    } catch (error) {
      this.dedup.release(message.messageId);
      throw error;
    }
  }
  /** Handle one uniquely claimed message; failures release the claim. */
  async handleClaimedMessage(message) {
    if (!await this.shouldRespond(message))
      return;
    this.touchChatState(message.chatId);
    this.configureReplyTarget(message);
    if (message.unsupportedType !== void 0) {
      this.options.logger.info(`message ${message.messageId}: unsupported type ${message.unsupportedType} (chat ${message.chatId})`);
      await this.options.transport.sendText(message.chatId, t("inbound.unsupportedType", { type: message.unsupportedType }) + (message.unsupportedType === "folder" ? t("inbound.folderNote") : ""));
      return;
    }
    this.lastInboundAtValue = Date.now();
    this.options.logger.info(`inbound message ${message.messageId} in ${message.chatId} (${message.chatType}): ${message.text.slice(0, 80)}`);
    const text = stripBotMention(message.text, message, this.options.transport.getBotOpenId?.());
    const slash = parseSlash(text) ?? parseQuickAction(text);
    if (slash !== void 0) {
      this.options.logger.debug(`message ${message.messageId} -> slash command /${slash.name} (chat ${message.chatId})`);
      await this.handleCommand(message, slash);
      this.schedulePanelRefresh(message.chatId);
      return;
    }
    if (text === "" && (message.attachments?.length ?? 0) > 0) {
      this.options.logger.debug(`message ${message.messageId} -> pending attachment (chat ${message.chatId})`);
      await this.registerPending(message);
      return;
    }
    this.options.logger.debug(`message ${message.messageId} -> turn (chat ${message.chatId})`);
    await this.deliverTurn(text === message.text ? message : { ...message, text });
  }
  /** Route a slash command: surface command, DSH passthrough, or unknown. */
  async handleCommand(message, slash) {
    const command = this.commands.find(slash.name);
    if (command !== void 0) {
      if (this.refuseWhileWorking(message.chatId) && !_Bridge.ALLOWED_WHILE_WORKING.has(slash.name)) {
        this.options.logger.debug(`command /${slash.name} refused: a turn is running (chat ${message.chatId})`);
        await this.replyCommandResult(message.chatId, {
          kind: "error",
          text: t("command.error.turnRunning")
        });
        return;
      }
      const result = await command.handler({
        chatId: message.chatId,
        senderOpenId: message.senderOpenId,
        rawInput: slash.rawInput
      });
      this.options.logger.debug(`command /${slash.name} (chat ${message.chatId}) -> ${result.kind}`);
      await this.replyCommandResult(message.chatId, result);
      return;
    }
    const line = `/${slash.name}${slash.rawInput}`;
    const sessionId = this.options.sessionMap.get(message.chatId);
    let agent = sessionId === void 0 ? void 0 : this.options.agentStore.get(sessionId);
    if (this.options.executeCommand !== void 0 && sessionId !== void 0) {
      if (this.refuseWhileWorking(message.chatId)) {
        await this.replyCommandResult(message.chatId, {
          kind: "error",
          text: t("command.error.turnRunning")
        });
        return;
      }
      agent ??= await this.ensureAgent(message.chatId);
      const result = await this.options.executeCommand(agent, line);
      if (result !== void 0) {
        this.options.logger.debug(`command ${line} -> dsh passthrough (chat ${message.chatId}) -> ${result.kind}`);
        await this.replyCommandResult(message.chatId, result);
        return;
      }
    }
    if (this.options.unknownCommand === "passthrough") {
      this.options.logger.debug(`unknown command ${line}: passthrough as a turn`);
      await this.deliverTurn(message);
      return;
    }
    this.options.logger.debug(`unknown command ${line}: replying with help hint`);
    await this.options.transport.sendText(message.chatId, t("command.unknown", { line }));
  }
  /** Send a command result as a text message (empty text posts no message). */
  async replyCommandResult(chatId, result) {
    const text = result.kind === "error" ? `\u26A0\uFE0F ${result.text}` : result.text;
    if (text !== "")
      await this.options.transport.sendText(chatId, text);
  }
  /**
   * Post a panel action's FINAL result as a NEW pure-information card (no
   * buttons/inputs) — the panel principle: intermediate steps live in the
   * panel card, results leave it as an inert card (user requirement).
   * @param chatId - the chat.
   * @param result - the command result to render.
   */
  async replyResultCard(chatId, result) {
    const text = result.kind === "error" ? `\u26A0\uFE0F ${result.text}` : result.text;
    if (text === "")
      return;
    const title = result.kind === "error" ? t("result.failedTitle") : t("card.status.note.done");
    await this.options.transport.sendCard(chatId, buildResultCard(title, text, result.kind === "error")).catch(async (error) => {
      this.options.logger.warn(`result card send failed: ${String(error)}`);
      await this.options.transport.sendText(chatId, text).catch(() => {
      });
    });
  }
  /**
   * The working-state gate (state-machine matrix rule): while a turn is
   * running, only read-only commands may run; mutating commands are refused
   * with an explanation so a mid-turn session rebind/remint can never
   * corrupt the live card.
   * @param chatId - the chat.
   * @returns whether the chat is mid-turn (caller should refuse).
   */
  refuseWhileWorking(chatId) {
    return this.streaming.isWorking(chatId);
  }
  /**
   * Commands allowed while a turn is running (read-only or safe):
   * `help`/`status`/`sessions` read state, `cancel` is the stop itself,
   * `group` creates a separate chat, and `model` reads (or sets the
   * default for future sessions — never touches the running turn).
   */
  static ALLOWED_WHILE_WORKING = /* @__PURE__ */ new Set([
    "help",
    "status",
    "feishu-status",
    "schedule",
    "sessions",
    "find-session",
    "cancel",
    "group",
    "model",
    "panel"
  ]);
  /** Reset every conversation-scoped surface state. Used by workspace,
   *  session, and Agent-mode switches so retry targets, queued turns, and
   *  files awaiting an instruction can never leak into the new context. */
  resetChatState(chatId) {
    this.streaming.resetChat(chatId);
    this.pendingInbound.delete(chatId);
    this.queued.delete(chatId);
    this.queueCards.delete(chatId);
  }
  /** Whether one session is inside this chat's configured visibility scope.
   * Direct `/resume <id>` and card payloads must obey the same scope as the
   * session picker; otherwise hiding rows in the card is only cosmetic. */
  async canAccessSession(chatId, sessionId) {
    if (sessionId === "")
      return false;
    const visibility = this.options.sessionVisibility ?? "all";
    if (visibility === "all")
      return true;
    const chatSessionIds = this.options.sessionMap.sessionsFor(chatId);
    if (visibility === "chat")
      return chatSessionIds.includes(sessionId);
    const currentCwd = this.options.sessionMap.cwdFor(chatId);
    if (currentCwd === void 0 || this.options.listSessions === void 0)
      return chatSessionIds.includes(sessionId);
    try {
      const rows = await this.options.listSessions({ includeTitles: false });
      if (rows === void 0)
        return false;
      return filterSessionRowsByScope(rows, "workspace", {
        chatSessionIds,
        currentCwd
      }).some((row) => row.sessionId === sessionId);
    } catch (error) {
      this.options.logger.warn(`session visibility lookup failed: ${String(error)}`);
      return false;
    }
  }
  /**
   * The shared /resume flow (slash line and /sessions Resume button). The
   * chat must be idle; the target session must not be running elsewhere;
   * then bind the chat to the session (moving the previous binding) and
   * resume a persisted agent when none is live.
   * @param chatId - the chat to rebind.
   * @param sessionId - the session to resume.
   * @returns the surface outcome text.
   */
  /**
   * The shared /resume flow (slash line and /sessions Resume button). The
   * chat must be idle; the target session must not be running elsewhere;
   * then bind the chat to the session (moving the previous binding) and
   * resume a persisted agent when none is live. The resumed session's
   * working directory becomes the chat's pinned cwd (known via the picker
   * action value, or looked up from the session list) — otherwise the
   * working-directory gate would refuse every follow-up turn here.
   * @param chatId - the chat to rebind.
   * @param sessionId - the session to resume.
   * @param cwd - the session's working directory, when already known.
   * @returns the surface outcome text.
   */
  async resumeSession(chatId, sessionId, cwd) {
    if (this.refuseWhileWorking(chatId)) {
      return { kind: "error", text: t("command.error.turnRunning") };
    }
    if (this.options.sessionMap.get(chatId) === sessionId) {
      return { kind: "error", text: t("resume.error.sessionBusy", { sessionId }) };
    }
    if (!await this.canAccessSession(chatId, sessionId)) {
      return { kind: "error", text: t("resume.error.sessionUnavailable") };
    }
    const agent = this.options.agentStore.get(sessionId);
    if (agent !== void 0 && agent.status === "running") {
      return {
        kind: "error",
        text: t("resume.error.sessionTurnRunning", { sessionId })
      };
    }
    let resumedAgent = agent;
    if (resumedAgent === void 0) {
      try {
        resumedAgent = await this.options.agentStore.resume(sessionId);
      } catch (error) {
        this.options.logger.warn(`resume of session ${sessionId} failed: ${String(error)}`);
        return {
          kind: "error",
          text: t("resume.error.failed", { sessionId, detail: String(error) })
        };
      }
    }
    let adopted = cwd;
    if (adopted === void 0 && this.options.listSessions !== void 0) {
      try {
        const rows = await this.options.listSessions({ includeTitles: false });
        adopted = rows?.find((row) => row.sessionId === sessionId)?.cwd;
      } catch (error) {
        this.options.logger.warn(`resume cwd lookup failed: ${String(error)}`);
      }
    }
    if (adopted !== void 0)
      await this.options.sessionMap.setCwd(chatId, adopted);
    this.options.sessionMap.set(chatId, sessionId);
    const resumedPreset = this.agentPresetsService()?.composedPreset?.(resumedAgent.ctx);
    if (resumedPreset !== void 0 && resumedPreset !== "")
      await this.options.sessionMap.setAgentPreset(chatId, resumedPreset);
    await this.options.sessionMap.persist();
    this.resetChatState(chatId);
    const hint = this.options.sessionMap.cwdFor(chatId) === void 0 ? t("resume.noCwdHint") : "";
    return {
      kind: "success",
      text: t("resume.success", { sessionId }) + hint
    };
  }
  /** Fork a saved session through DSH's native controller and bind the chat to the child. */
  async forkSession(chatId, sessionId, cwd) {
    if (this.refuseWhileWorking(chatId)) {
      return { kind: "error", text: t("command.error.turnRunning") };
    }
    if (!await this.canAccessSession(chatId, sessionId)) {
      return { kind: "error", text: t("resume.error.sessionUnavailable") };
    }
    if (this.options.forkSession === void 0) {
      return { kind: "error", text: t("panel.action.sessionForkUnavailable") };
    }
    try {
      const childId = await this.options.forkSession(sessionId);
      this.options.sessionMap.rememberSession(chatId, childId);
      const resumed = await this.resumeSession(chatId, childId, cwd);
      if (resumed.kind === "error")
        return resumed;
      return { kind: "success", text: t("panel.action.sessionForked", { sessionId: childId }) };
    } catch (error) {
      this.options.logger.warn(`session fork failed for ${sessionId}: ${String(error)}`);
      return {
        kind: "error",
        text: t("panel.action.sessionForkFailed", {
          message: error instanceof Error ? error.message : String(error)
        })
      };
    }
  }
  /**
   * Load the session list for /sessions, marking the chat's current session.
   * Degrades to a bound-sessions-only listing when the query service is
   * absent (loud in the log).
   * @param chatId - the requesting chat.
   * @returns session rows, or `undefined` when listing is unavailable.
   */
  async loadSessions(chatId, archived = false, scope = this.options.sessionVisibility ?? "all", query) {
    const configuredVisibility = this.options.sessionVisibility ?? "all";
    const effectiveScope = effectiveSessionScope(configuredVisibility, scope);
    const scopeOptions = {
      chatSessionIds: this.options.sessionMap.sessionsFor(chatId),
      currentCwd: this.options.sessionMap.cwdFor(chatId)
    };
    let rows;
    let listed;
    if (this.options.listSessions !== void 0) {
      try {
        listed = await this.options.listSessions({
          scope: effectiveScope,
          ...scopeOptions,
          ...typeof query === "string" && query.trim() !== "" ? { query: query.trim() } : {}
        });
      } catch (error) {
        this.options.logger.warn(`[feishu] session list query failed; falling back to bound sessions: ${String(error)}`);
      }
    }
    if (listed === void 0) {
      this.options.logger.warn("[feishu] listSessions unavailable; /sessions degraded to bound sessions");
      rows = this.boundSessionRows(chatId);
    } else {
      const current = this.options.sessionMap.get(chatId);
      rows = listed.map((row) => ({
        ...row,
        current: row.sessionId === current
      }));
    }
    rows = filterSessionRowsByScope(rows, effectiveScope, scopeOptions);
    const archivedIds = await this.loadArchivedSessionIds();
    rows = filterArchivedSessionRows(rows, archivedIds, archived);
    const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (needle !== "") {
      rows = rows.filter((row) => row.sessionId.toLowerCase().includes(needle) || (row.title ?? "").toLowerCase().includes(needle) || (row.cwd ?? "").toLowerCase().includes(needle));
    }
    return rows;
  }
  /** Fallback rows derived only from chat->session bindings (query unavailable/failed). */
  boundSessionRows(chatId) {
    const current = this.options.sessionMap.get(chatId);
    const seen = /* @__PURE__ */ new Set();
    const bound = [];
    for (const chat of this.options.sessionMap.chats()) {
      const sessionId = this.options.sessionMap.get(chat);
      if (sessionId === void 0 || seen.has(sessionId))
        continue;
      seen.add(sessionId);
      bound.push({
        sessionId,
        title: chat === chatId ? t("sessions.degraded.thisChat") : t("sessions.degraded.chat", { chat }),
        cwd: this.options.sessionMap.cwdFor(chat),
        createdAt: 0,
        lastActivityAt: 0,
        live: this.options.agentStore.get(sessionId) !== void 0,
        persisted: false,
        current: sessionId === current
      });
    }
    return bound;
  }
  /** The host's archived session id set, or empty when the seam is absent. */
  async loadArchivedSessionIds() {
    try {
      const workspace = this.options.getWorkspaceRegistry?.();
      if (workspace === void 0)
        return /* @__PURE__ */ new Set();
      return new Set(workspace.archivedSessionIds);
    } catch (error) {
      this.options.logger.warn(`archived session list failed: ${String(error)}`);
      return /* @__PURE__ */ new Set();
    }
  }
  /** Build one session's detail view for the panel detail sub-view. */
  async sessionDetailView(chatId, sessionId) {
    const activeRows = await this.loadSessions(chatId, false);
    let row = activeRows?.find((entry) => entry.sessionId === sessionId);
    if (row === void 0) {
      const archivedRows = await this.loadSessions(chatId, true);
      row = archivedRows?.find((entry) => entry.sessionId === sessionId);
    }
    let messageCount = 0;
    let lastSummary;
    let messages = [];
    if (this.options.readSession !== void 0) {
      try {
        const log = await this.options.readSession(sessionId);
        messages = sessionHistoryMessages(log?.events);
        messageCount = messages.length;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index];
          if (message.role !== "assistant")
            continue;
          if (message.text !== "") {
            lastSummary = message.text;
            break;
          }
        }
      } catch (error) {
        this.options.logger.warn(`session detail read failed: ${String(error)}`);
      }
    }
    if (row === void 0)
      return void 0;
    const archivedIds = await this.loadArchivedSessionIds();
    return {
      sessionId,
      title: row.title,
      cwd: row.cwd,
      createdAt: row.createdAt,
      lastActivityAt: row.lastActivityAt ?? row.createdAt,
      messageCount,
      lastSummary,
      messages,
      live: row.live,
      current: row.current,
      archived: archivedIds.has(sessionId)
    };
  }
  /** Export ANY session's log as a file message (session detail action). */
  async exportSessionLog(chatId, sessionId) {
    if (!await this.canAccessSession(chatId, sessionId)) {
      return { kind: "error", text: t("resume.error.sessionUnavailable") };
    }
    if (this.options.readSession === void 0) {
      return {
        kind: "error",
        text: t("command.error.exportUnavailable")
      };
    }
    try {
      const log = await this.options.readSession(sessionId);
      const transcript = buildSessionExport(log.events);
      const fileName = `session-${sessionId}.md`;
      await this.options.transport.sendFile(chatId, fileName, new TextEncoder().encode(transcript));
      return {
        kind: "success",
        text: t("command.info.exportedEvents", { count: log.events.length, file: fileName })
      };
    } catch (error) {
      this.options.logger.warn(`session export failed: ${String(error)}`);
      const detail = String(error);
      const scopeHint = detail.includes("im:resource") ? t("inbound.unavailableUploadScope") : "";
      return { kind: "error", text: t("command.error.exportFailed", { detail }) + scopeHint };
    }
  }
  /** The panel command palette: every surface command as a button, grouped
   *  by category (session → chat → system) so the palette reads as sections
   *  regardless of registration order. */
  panelCommands() {
    const categoryOrder = ["session", "chat", "config", "diagnostics", "system"];
    const configNames = /* @__PURE__ */ new Set(["model", "mode", "permission", "plan", "schedule"]);
    const diagnosticNames = /* @__PURE__ */ new Set(["status", "feishu-status", "log", "export"]);
    const categoryFor = (command) => {
      if (command.category !== "system")
        return command.category;
      if (configNames.has(command.name))
        return "config";
      if (diagnosticNames.has(command.name))
        return "diagnostics";
      return "system";
    };
    return [...this.commands.list()].filter((command) => command.hiddenFromPanel !== true).map((command) => ({
      name: command.name,
      buttonLabel: command.buttonLabel ?? command.name,
      category: categoryFor(command)
    })).sort((a, b) => categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category));
  }
  /** Open (or page) the control panel: a fresh card + reset stack. */
  async openPanel(chatId, page = 0) {
    return this.panel.openPanel(chatId, page);
  }
  /** THE single wrapper for async panel operations (patch-first guarantee). */
  async runPanelOperation(chatId, messageId, title, work, finish) {
    await this.panel.runPanelOperation(chatId, messageId, title, work, finish);
  }
  /** PUSH a sub-view onto the panel stack and render it. */
  async pushPanel(chatId, messageId, view) {
    await this.panel.pushPanel(chatId, messageId, view);
  }
  /** POP one level (Back); the menu root never pops. */
  async popPanel(chatId, messageId) {
    await this.panel.popPanel(chatId, messageId);
  }
  /** Replace the stack top (e.g. a page flip). */
  async replacePanel(chatId, messageId, view) {
    await this.panel.replacePanel(chatId, messageId, view);
  }
  /** POP back to the menu root (keeping its page). */
  async popToMenu(chatId, messageId) {
    await this.panel.popToMenu(chatId, messageId);
  }
  /** POP back to the session detail (after a rename completes), if present. */
  async popToDetail(chatId, messageId) {
    await this.panel.popToDetail(chatId, messageId);
  }
  /** The panel view stack for a chat. */
  panelStack(chatId, messageId) {
    return this.panel.panelStack(chatId, messageId);
  }
  /** The current panel view (the stack top), defaulting to the menu root. */
  panelViewFor(chatId, messageId) {
    return this.panel.panelViewFor(chatId, messageId);
  }
  /**
   * Coalesce one best-effort re-render of the chat's newest panel card after
   * async state changes (turn transitions, slash commands). A panel card is a
   * snapshot; without this it keeps showing a stale running/session status.
   */
  schedulePanelRefresh(chatId, delayMs = 300) {
    if (this.disposed || this.panel.latestPanelCardId(chatId) === void 0)
      return;
    if (this.panelRefreshTimers.has(chatId))
      return;
    const timer = setTimeout(() => {
      this.panelRefreshTimers.delete(chatId);
      if (this.disposed)
        return;
      const messageId = this.panel.latestPanelCardId(chatId);
      if (messageId === void 0)
        return;
      void this.enqueueChat(chatId, async () => {
        if (this.disposed)
          return;
        await this.panel.showPanel(chatId, messageId);
      }).catch((error) => {
        this.options.logger.warn(`panel auto refresh failed: ${String(error)}`);
      });
    }, delayMs);
    this.panelRefreshTimers.set(chatId, timer);
  }
  /** Construct the panel card for a chat at the given command page. */
  buildPanelCardFor(chatId, page, recentSessions) {
    const agent = this.liveAgent(chatId);
    const running = agent !== void 0 && agent.status === "running";
    const stopped = this.streaming.state(chatId)?.status === "stopped";
    const output = this.streaming.lastOutput(chatId);
    const statusLine = running ? t("panel.cardMenu.running") : stopped ? t("panel.cardMenu.stopped") : output === void 0 ? t("panel.cardMenu.idle") : t("panel.cardMenu.ready");
    const sessionId = this.options.sessionMap.get(chatId);
    const pinned = this.options.sessionMap.cwdFor(chatId);
    const cwd = pinned ?? this.options.defaultCwd;
    const contextLine = pinned === void 0 && this.options.requireWorkingDir !== false ? t("panel.context.noCwd") : sessionId === void 0 ? t("panel.context.noSession", { cwd }) : t("panel.context.session", { session: sessionId, cwd });
    const model = this.currentModelSelection(chatId);
    let permission;
    const permissionService = this.permissionPresetsService();
    if (permissionService !== void 0 && agent?.session !== void 0) {
      try {
        const name3 = permissionService.current(agent.session);
        if (name3 !== void 0) {
          const option = permissionService.optionOf(name3);
          permission = permissionPresetLabel(option?.name ?? name3);
        }
      } catch {
      }
    }
    const presetService = this.agentPresetsService();
    let agentPreset;
    if (agent !== void 0) {
      try {
        agentPreset = presetService?.composedPreset?.(agent.ctx);
      } catch {
      }
    }
    agentPreset ??= this.options.sessionMap.agentPresetFor(chatId) ?? this.options.defaultAgentPreset ?? presetService?.defaultId;
    const streamingState = this.streaming.state(chatId);
    const stats = streamingState === void 0 ? void 0 : this.streaming.sessionStatsFor(chatId);
    const contextPercent = stats?.contextWindow !== void 0 && stats?.currentContextTokens !== void 0 && stats.contextWindow > 0 ? Math.min(100, Math.round(stats.currentContextTokens / stats.contextWindow * 100)) : void 0;
    const queueCount = this.queued.get(chatId)?.length ?? 0;
    const pendingCount = this.pendingInbound.get(chatId)?.length ?? 0;
    const details = [];
    if (model !== void 0)
      details.push(t("panel.context.model", { model }));
    if (permission !== void 0)
      details.push(t("panel.context.permission", { permission }));
    if (agentPreset !== void 0 && agentPreset !== "")
      details.push(t("panel.context.agentPreset", { preset: agentPreset }));
    if (contextPercent !== void 0)
      details.push(t("panel.context.contextUsage", { percent: contextPercent }));
    if (queueCount > 0)
      details.push(t("panel.context.queue", { count: queueCount }));
    if (pendingCount > 0)
      details.push(t("panel.context.pendingAttachments", { count: pendingCount }));
    const fullContextLine = details.length === 0 ? contextLine : `${contextLine}
${details.join(" \xB7 ")}`;
    const modelShort = model?.split("/").slice(-1)[0];
    const commands = this.panelCommands().map((command) => {
      if (command.name === "plan")
        return { ...command, buttonLabel: this.planModeButtonLabel(chatId) };
      if (command.name === "model" && modelShort !== void 0)
        return { ...command, buttonLabel: `${command.buttonLabel} \xB7 ${modelShort}` };
      if (command.name === "permission" && permission !== void 0)
        return { ...command, buttonLabel: `${command.buttonLabel} \xB7 ${permission}` };
      if (command.name === "mode" && agentPreset !== void 0 && agentPreset !== "")
        return { ...command, buttonLabel: `${command.buttonLabel} \xB7 ${agentPreset}` };
      return command;
    });
    const currentId = this.options.sessionMap.get(chatId);
    let dashboard;
    if (Array.isArray(recentSessions)) {
      const current = recentSessions.find((row) => row.sessionId === currentId);
      const recent = recentSessions.filter((row) => row.sessionId !== currentId).slice(0, 3);
      if (current !== void 0 || recent.length > 0)
        dashboard = { ...current !== void 0 ? { current } : {}, recent };
    }
    return buildPanelCard(`${statusLine}
${fullContextLine}`, running, commands, page, dashboard);
  }
  /** The plan-mode toggle button label for a chat's current state. */
  planModeButtonLabel(chatId) {
    const planMode = this.planModeService();
    if (planMode === void 0)
      return t("panel.planMode.plan");
    const sessionId = this.options.sessionMap.get(chatId);
    const agent = sessionId === void 0 ? void 0 : this.options.agentStore.get(sessionId);
    if (agent === void 0)
      return t("panel.planMode.plan");
    const current = planMode.get(agent);
    const active3 = current.pending ?? current.active;
    return active3 ? t("panel.planMode.leave") : t("panel.planMode.plan");
  }
  /**
   * Handle one `approval/request` (the surface's answerer): map the agent to
   * its chat, post an approval card, and wait for the card callback (or
   * timeout/abort → `'cancelled'`). Fail-closed `'unavailable'` when the
   * chat is unknown or the card cannot be posted.
   * @param request - the approval request.
   * @returns the settlement outcome.
   */
  /**
   * Handle one `approval/request` (the surface's answerer): map the agent to
   * its chat, post an approval card, and wait for the card callback (or
   * timeout/abort → `'cancelled'`). Fail-closed `'unavailable'` when the
   * chat is unknown or the card cannot be posted.
   * @param request - the approval request.
   * @returns the settlement outcome.
   */
  async handleApprovalRequest(request) {
    return this.interactions.handleApprovalRequest(request);
  }
  /**
   * Answer one `AskUserQuestionRequest` as the surface's userQuestions
   * provider: post a question card per item and collect the answers through
   * card callbacks (or the next chat message for free-text questions).
   * @param request - the questions to ask.
   * @returns the structured answers.
   */
  async askQuestions(request) {
    return this.interactions.askQuestions(request);
  }
  /** The chat's current model as a `provider/model` selection arg. */
  currentModelSelection(chatId) {
    const live = this.liveAgent(chatId);
    const switched = sessionSelection(live?.ctx)?.current;
    if (switched !== void 0) {
      return `${switched.provider}/${switched.model}`;
    }
    if (live?.options?.provider !== void 0 && live?.options?.model !== void 0) {
      return `${live.options.provider}/${live.options.model}`;
    }
    const selection = this.agentDefaultModelService()?.currentSelection();
    if (selection === void 0)
      return void 0;
    return `${selection.provider}/${selection.model}`;
  }
  /** Validate and apply a model through DSH's native Session controller. */
  async selectModel(chatId, selection) {
    const defaults = this.agentDefaultModelService();
    if (defaults === void 0)
      throw new Error("agentDefaultModel service unavailable");
    const sessionId = this.options.sessionMap.get(chatId);
    let selected = selection;
    if (sessionId !== void 0) {
      if (this.options.selectModel === void 0)
        throw new Error("sessionController model selection is unavailable");
      selected = await this.options.selectModel(sessionId, selection);
    }
    await defaults.saveSelection(selected);
    applySessionModelSwitch(this.liveAgent(chatId)?.ctx, selected, this.options.logger);
    return selected;
  }
  /** Best-effort model context window (tokens) for a chat's current model.
   *  Resolves the agent's `provider/model`, queries the llm service's
   *  optional `resolveModelInfo`, and returns `context.contextWindow`.
   *  Returns `undefined` when the model is unknown, the llm service does not
   *  expose `resolveModelInfo`, or resolution fails — the stats line omits the
   *  context group in every such case. */
  async resolveContextWindow(chatId, _sessionId, _cwd) {
    const llm = this.llmService();
    const selection = this.currentModelSelection(chatId);
    if (llm === void 0 || selection === void 0 || llm.resolveModelInfo === void 0) {
      return void 0;
    }
    const slash = selection.indexOf("/");
    if (slash <= 0 || slash === selection.length - 1)
      return void 0;
    const provider = selection.slice(0, slash);
    const model = selection.slice(slash + 1);
    try {
      const info = await llm.resolveModelInfo(provider, model);
      return info.context?.contextWindow;
    } catch (error) {
      this.options.logger.warn(`context-window ${chatId}: resolveModelInfo ${selection} failed (${String(error)})`);
      return void 0;
    }
  }
  /**
   * Load the model catalog for the /model picker: every registered provider
   * × its advisory model list (a failing provider catalog is skipped, loud
   * in the log). `undefined` when the llm service is absent.
   */
  async loadModelOptions() {
    const llm = this.llmService();
    if (llm === void 0)
      return void 0;
    const options = [];
    for (const provider of llm.listProviders()) {
      try {
        const models = await llm.listModels(provider.id);
        for (const model of models) {
          options.push({
            value: `${provider.id}/${model.id}`,
            label: `${provider.id} \xB7 ${model.name}`,
            current: false
          });
        }
      } catch (error) {
        this.options.logger.warn(`model catalog for ${provider.id} failed: ${String(error)}`);
      }
    }
    return options;
  }
  /** The Agent preset currently selected for a chat. Prefer the live
   *  composition, then the persisted session header, then the chat/default
   *  selection. This keeps upgraded maps accurate without starting an agent. */
  async currentAgentPreset(chatId) {
    const service = this.agentPresetsService();
    const live = this.liveAgent(chatId);
    if (service !== void 0 && live !== void 0) {
      const composed = service.composedPreset?.(live.ctx);
      if (composed !== void 0 && composed !== "") {
        await this.options.sessionMap.setAgentPreset(chatId, composed);
        return composed;
      }
    }
    const mapped = this.options.sessionMap.agentPresetFor(chatId);
    if (mapped !== void 0)
      return mapped;
    const sessionId = this.options.sessionMap.get(chatId);
    if (sessionId !== void 0 && this.options.agentStore.presetFor !== void 0) {
      try {
        const stored = await this.options.agentStore.presetFor(sessionId);
        if (stored !== void 0 && stored !== "") {
          await this.options.sessionMap.setAgentPreset(chatId, stored);
          return stored;
        }
      } catch (error) {
        this.options.logger.warn(`agent preset lookup for session ${sessionId} failed: ${String(error)}`);
      }
    }
    return this.options.defaultAgentPreset ?? service?.defaultId;
  }
  /** Load every configured Agent preset for the Feishu mode picker. Broken
   *  presets remain visible with their diagnostic, but cannot be selected. */
  async loadAgentPresetOptions(chatId) {
    const service = this.agentPresetsService();
    if (service === void 0)
      return void 0;
    const [presets, current] = await Promise.all([
      service.list(),
      this.currentAgentPreset(chatId)
    ]);
    return presets.map((preset) => ({
      id: preset.id,
      label: preset.name ?? preset.id,
      description: preset.description,
      broken: preset.broken,
      current: preset.id === current
    }));
  }
  /** Select an Agent preset for subsequent turns. A new session is minted
   *  intentionally: switching the tool/kernel composition inside a session
   *  that already contains tool history is unsafe. The old session stays in
   *  history and can still be resumed. */
  async selectAgentPreset(chatId, presetId) {
    if (this.refuseWhileWorking(chatId))
      return { kind: "error", text: t("command.error.turnRunning") };
    const service = this.agentPresetsService();
    if (service === void 0)
      return { kind: "error", text: t("panel.action.agentPresetUnavailable") };
    let preset;
    try {
      preset = await service.resolve(presetId);
    } catch {
      return { kind: "error", text: t("panel.action.agentPresetUnknown", { preset: presetId }) };
    }
    if (preset.broken !== void 0) {
      return {
        kind: "error",
        text: t("panel.action.agentPresetBroken", {
          preset: preset.name ?? preset.id,
          detail: preset.broken
        })
      };
    }
    const current = await this.currentAgentPreset(chatId);
    if (current === preset.id)
      return { kind: "success", text: t("panel.action.agentPresetAlreadySelected", { preset: preset.name ?? preset.id }) };
    await this.options.sessionMap.setAgentPreset(chatId, preset.id);
    await this.options.sessionMap.remint(chatId);
    this.resetChatState(chatId);
    return { kind: "success", text: t("panel.action.agentPresetSwitched", { preset: preset.name ?? preset.id }) };
  }
  /**
   * Ensure a session and live agent exist for the chat (used by the dsh web
   * command wrappers, which execute against an agent). Mints a session on a
   * fresh chat — documented wrapper behavior. For a persisted session with no
   * live agent, RESUME before create — a bare create on a session the
   * persisted state already owns throws ("persisted state already owns this
   * identity") and wedges the surface (user report: /permission showed "The
   * panel view could not be rendered" and every later panel button went
   * dead).
   * @param chatId - the chat.
   * @returns a live agent bound to the chat's session.
   */
  async ensureAgent(chatId) {
    const sessionId = await this.options.sessionMap.ensure(chatId);
    const live = this.options.agentStore.get(sessionId);
    if (live !== void 0)
      return live;
    const cwd = this.options.sessionMap.cwdFor(chatId) ?? this.options.defaultCwd;
    try {
      return await this.options.agentStore.resume(sessionId);
    } catch (resumeError) {
      this.options.logger.warn(`resume of session ${sessionId} failed: ${String(resumeError)}`);
    }
    try {
      return await this.options.agentStore.create(sessionId, cwd, this.options.sessionMap.agentPresetFor(chatId));
    } catch (createError) {
      this.options.logger.error(`session ${sessionId} unusable (${String(createError)}); rebinding a fresh session`);
      const freshId = await this.options.sessionMap.remint(chatId);
      this.resetChatState(chatId);
      return this.options.agentStore.create(freshId, cwd, this.options.sessionMap.agentPresetFor(chatId));
    }
  }
  /** The normal turn flow: session resolution, streaming card, followup. */
  async deliverTurn(message) {
    if (this.interactions.answerFreeText(message.chatId, message.text, message.senderOpenId)) {
      this.options.logger.debug(`message ${message.messageId}: captured as free-text question answer`);
      return;
    }
    if (this.options.requireWorkingDir !== false && this.options.sessionMap.cwdFor(message.chatId) === void 0) {
      this.options.logger.debug(`message ${message.messageId}: refused by working-directory gate (no cwd)`);
      await this.panel.openPanelView(message.chatId, {
        kind: "picker",
        picker: "workspace",
        page: 0
      });
      return;
    }
    const live = this.liveAgent(message.chatId);
    if (live !== void 0 && live.inbox !== void 0 && this.streaming.isWorking(message.chatId)) {
      const queue = this.queued.get(message.chatId) ?? [];
      const limit = this.options.maxQueuedTurns ?? _Bridge.DEFAULT_MAX_QUEUED_TURNS;
      if (queue.length >= limit) {
        this.options.logger.warn(`message ${message.messageId} refused: queued-turn limit ${limit} reached (chat ${message.chatId})`);
        await this.options.transport.sendText(message.chatId, t("queue.full", { limit }));
        return;
      }
      const queued = createSurfaceUserMessage({
        content: await this.inboundContent(message),
        source: { kind: "user" }
      });
      const entry = {
        cardMessageId: void 0,
        status: "queued",
        text: queueMessageText(queued),
        message: queued,
        feishu: message
      };
      this.queueCardEntries(message.chatId).set(queued.id, entry);
      this.queuedFor(message.chatId).push(entry);
      await this.renderQueueItem(message.chatId, queued.id, entry);
      this.options.logger.debug(`message ${message.messageId} -> queued (chat ${message.chatId})`);
      return;
    }
    this.streaming.rememberPrompt(message.chatId, message.text);
    this.requesterOpenIds.set(message.chatId, message.senderOpenId);
    this.chatTypes.set(message.chatId, message.chatType === "group" ? "group" : "p2p");
    const content = await this.inboundContent(message);
    this.drainPending(message.chatId, content);
    await this.streaming.beginTurn(message.chatId, message.messageId, turnTitle(message.text));
    const sessionId = await this.options.sessionMap.ensure(message.chatId);
    const cwd = this.options.sessionMap.cwdFor(message.chatId) ?? this.options.defaultCwd;
    const agent = await this.resolveAgent(message.chatId, sessionId, cwd);
    this.options.logger.info(`delivering message ${message.messageId} to agent`);
    agent.followup(createSurfaceUserMessage({
      content,
      source: { kind: "user" }
    }));
  }
  /**
   * The queue-item card registry for a chat (get-or-create). One dedicated
   * card per queued message, keyed by its message id.
   * @param chatId - the chat.
   * @returns the per-chat item→entry map.
   */
  queueCardEntries(chatId) {
    let entries = this.queueCards.get(chatId);
    if (entries === void 0) {
      entries = /* @__PURE__ */ new Map();
      this.queueCards.set(chatId, entries);
    }
    return entries;
  }
  /**
   * The surface-owned pending queue for a chat (get-or-create), in arrival
   * order (message-queue). The SOURCE OF TRUTH for which non-steer queued
   * messages are still waiting to be delivered; {@link queueCardEntries} is the
   * per-item card registry (which also retains terminal/sent/removed marker
   * cards).
   * @param chatId - the chat.
   * @returns the ordered pending queue.
   */
  queuedFor(chatId) {
    let queue = this.queued.get(chatId);
    if (queue === void 0) {
      queue = [];
      this.queued.set(chatId, queue);
    }
    return queue;
  }
  /** The still-pending queue item for an item id in a chat, or `undefined`
   *  when the item was already delivered/steered/removed (message-queue).
   *  @param chatId - the chat.
   *  @param itemId - the item's (stable) message id.
   *  @returns the pending entry, or `undefined` when not in the active queue. */
  queuedItem(chatId, itemId) {
    return this.queued.get(chatId)?.find((entry) => entry.message.id === itemId);
  }
  /** Take one item out of a chat's pending surface queue (message-queue). The
   *  per-item card registry keeps the entry, so the retained card still renders.
   *  @param chatId - the chat.
   *  @param itemId - the item's (stable) message id. */
  removeQueued(chatId, itemId) {
    const queue = this.queued.get(chatId);
    if (queue === void 0)
      return;
    const index = queue.findIndex((entry) => entry.message.id === itemId);
    if (index >= 0)
      queue.splice(index, 1);
    if (queue.length === 0)
      this.queued.delete(chatId);
  }
  /** Keep pending entries plus only the newest terminal marker cards. */
  pruneQueueCards(chatId) {
    const entries = this.queueCards.get(chatId);
    if (entries === void 0)
      return;
    const detachedIds = [...entries].filter(([, entry]) => entry.status === "sent" || entry.status === "steering" || entry.status === "steered" || entry.status === "removed").map(([itemId]) => itemId);
    const excess = detachedIds.length - _Bridge.TERMINAL_QUEUE_CARD_LIMIT;
    for (let index = 0; index < excess; index++)
      entries.delete(detachedIds[index]);
    if (entries.size === 0)
      this.queueCards.delete(chatId);
  }
  /**
   * Render one queue item's dedicated card (message-queue) from its registry
   * entry. When the card was already posted, it is updated IN PLACE via
   * `updateCard` (never delete+send); a first-post failure falls back to a
   * fresh `sendCard`. Card-render failures log and leave the registry state
   * untouched (the next mutation re-renders).
   * @param chatId - the chat.
   * @param itemId - the item's message id.
   * @param entry - the item's lifecycle entry.
   */
  async renderQueueItem(chatId, itemId, entry) {
    const card = buildQueueItemCard({ id: itemId, text: entry.text, status: entry.status }, this.streaming.isWorking(chatId));
    if (entry.cardMessageId !== void 0) {
      try {
        await this.options.transport.updateCard(entry.cardMessageId, card);
      } catch (error) {
        this.options.logger.warn(`queue item card update failed (chat ${chatId}): ${String(error)}`);
      } finally {
        this.pruneQueueCards(chatId);
      }
      return;
    }
    try {
      const sent = await this.options.transport.sendCard(chatId, card);
      entry.cardMessageId = sent.messageId;
    } catch (error) {
      this.options.logger.warn(`queue item card send failed (chat ${chatId}): ${String(error)}`);
    } finally {
      this.pruneQueueCards(chatId);
    }
  }
  /**
   * One queue-item card button callback (message-queue). Each queued message
   * has its OWN card with its OWN lifecycle state: Steer (only while a turn
   * runs) marks the item `steering` and steers the running turn (via
   * `agent.steer` — the surface queue no longer feeds the agent inbox); Edit
   * opens the inline edit form (`editing`); Edit submit replaces the text and
   * returns to `queued`; Edit cancel returns to `queued` unchanged; Remove
   * marks the item `removed`. The item stays in the surface queue (pending
   * delivery) for every non-terminal state. Terminal state cards (steered/sent/
   * removed) are RETAINED with their marker — never recalled. When the item
   * raced the drain a notice posts.
   * @param action - the normalized card callback.
   */
  async handleQueueCardAction(action) {
    const agent = this.liveAgent(action.chatId);
    if (action.value.kind === "queue-steer" && agent === void 0) {
      this.options.logger.warn(`queue card action ${action.value.kind} ignored: no live agent for chat ${action.chatId}`);
      return;
    }
    const kind = action.value.kind;
    const id = action.value.id;
    if (id === void 0) {
      this.options.logger.warn(`queue card action ${kind} ignored: missing item id`);
      return;
    }
    const messageId = id;
    const entry = this.queueCards.get(action.chatId)?.get(id);
    if (entry === void 0) {
      this.options.logger.warn(`queue card action ${kind} ignored: unknown item ${id} (chat ${action.chatId})`);
      return;
    }
    const pending = this.queuedItem(action.chatId, messageId) !== void 0;
    switch (kind) {
      case "queue-steer": {
        if (!this.streaming.isWorking(action.chatId)) {
          this.options.logger.info(`queue steer ignored: no turn running (chat ${action.chatId})`);
          await this.renderQueueItem(action.chatId, id, entry);
          break;
        }
        if (pending) {
          this.removeQueued(action.chatId, messageId);
          this.streaming.noteSteer(action.chatId, id);
          entry.status = "steering";
          agent.steer(entry.message);
          this.options.logger.debug(`queue steer ${id} -> running turn, card steering (chat ${action.chatId})`);
        } else {
          await this.markItemConsumed(action.chatId, id, entry);
        }
        await this.renderQueueItem(action.chatId, id, entry);
        break;
      }
      case "queue-edit": {
        if (pending) {
          entry.status = "editing";
          this.options.logger.debug(`queue edit open ${id} (chat ${action.chatId})`);
          await this.renderQueueItem(action.chatId, id, entry);
        } else {
          await this.markItemConsumed(action.chatId, id, entry);
        }
        break;
      }
      case "queue-edit-submit": {
        const text = action.value.text ?? action.formValue?.text;
        if (text === void 0 || text === "") {
          this.options.logger.warn(`queue edit submit ${id} ignored: no replacement text (chat ${action.chatId})`);
          await this.renderQueueItem(action.chatId, id, entry);
          break;
        }
        if (pending) {
          const stableId = entry.message.id;
          let replacedPrompt = false;
          const content = entry.message.content.map((block) => {
            if (!replacedPrompt && block.type === "text") {
              replacedPrompt = true;
              return { ...block, text };
            }
            return block;
          });
          if (!replacedPrompt)
            content.unshift({ type: "text", text });
          const rewritten = createSurfaceUserMessage({
            // Preserve attachment/path notes and every non-text block;
            // editing changes only the user's leading instruction.
            content,
            source: { kind: "user" }
          });
          entry.message = { ...rewritten, id: stableId };
          entry.text = text;
          entry.status = "queued";
          this.options.logger.debug(`queue edit ${id} -> queued (chat ${action.chatId})`);
          await this.renderQueueItem(action.chatId, id, entry);
        } else {
          await this.markItemConsumed(action.chatId, id, entry);
        }
        break;
      }
      case "queue-edit-cancel": {
        entry.status = "queued";
        this.options.logger.debug(`queue edit cancel ${id} -> queued (chat ${action.chatId})`);
        await this.renderQueueItem(action.chatId, id, entry);
        break;
      }
      case "queue-remove": {
        if (pending) {
          this.removeQueued(action.chatId, messageId);
          entry.status = "removed";
          this.options.logger.debug(`queue remove ${id} -> removed (chat ${action.chatId})`);
          await this.renderQueueItem(action.chatId, id, entry);
        } else {
          await this.markItemConsumed(action.chatId, id, entry);
        }
        break;
      }
      default: {
        this.options.logger.warn(`unknown queue card action kind: ${kind}`);
      }
    }
  }
  /**
   * An item-steering/editing/removing action raced the surface drain — the
   * item was already delivered (or consumed another way). Mark it `sent` (if
   * still queued/editing) and render its retained marker card.
   * @param chatId - the chat.
   * @param itemId - the item's message id.
   * @param entry - the item's lifecycle entry.
   */
  async markItemConsumed(chatId, itemId, entry) {
    if (entry.status === "queued" || entry.status === "editing") {
      entry.status = "sent";
    }
    await this.options.transport.sendText(chatId, t("queue.alreadyConsumed"));
    await this.renderQueueItem(chatId, itemId, entry);
  }
  /**
   * Deliver one queued item as its own turn (message-queue). Called from
   * {@link drainQueue} on `turn/end` when the surface-owned queue for a chat is
   * non-empty; the item goes out as a normal turn (rememberPrompt → beginTurn →
   * followup) so it opens its OWN streaming card, exactly like a freshly
   * arrived message. The queue gate and working-directory gate are deliberately
   * bypassed — a queued message must go out regardless of cwd (today's
   * behavior) and must never be re-queued. Uses the resolved content already
   * built when it was queued (no re-download of attachments, no duplicate
   * receipt card).
   * @param chatId - the chat.
   * @param item - the queued item to deliver.
   */
  async deliverQueuedTurn(chatId, item) {
    const source = item.feishu;
    this.touchChatState(chatId);
    this.requesterOpenIds.set(chatId, source.senderOpenId);
    this.chatTypes.set(chatId, source.chatType === "group" ? "group" : "p2p");
    this.streaming.rememberPrompt(chatId, item.text);
    await this.streaming.beginTurn(chatId, source.messageId, turnTitle(item.text));
    const sessionId = await this.options.sessionMap.ensure(chatId);
    const cwd = this.options.sessionMap.cwdFor(chatId) ?? this.options.defaultCwd;
    const agent = await this.resolveAgent(chatId, sessionId, cwd);
    this.options.logger.info(`delivering queued message ${item.message.id} to agent`);
    agent.followup(item.message);
    this.options.logger.debug(`queue drain (chat ${chatId}): delivered ${item.message.id} -> sent`);
  }
  /**
   * Release a chat's pending surface queue (message-queue). Called on
   * `turn/end`: the owning turn is over, so any queued non-steer message can
   * now run as its own turn. One item is delivered per turn/end — a delivery
   * (followup) starts a turn, and delivering the next immediately would put it
   * in the agent inbox where the loop auto-claims it without a streaming card.
   * The chain continues on the next turn/end. Each delivered item is marked
   * `sent` (retained marker) and removed from the pending queue.
   * @param chatId - the chat.
   */
  async drainQueue(chatId) {
    const queue = this.queued.get(chatId);
    if (queue === void 0)
      return;
    if (queue.length === 0) {
      this.queued.delete(chatId);
      return;
    }
    const item = queue[0];
    if (item === void 0)
      return;
    if (item.status !== "queued" && item.status !== "editing") {
      queue.shift();
      if (queue.length === 0)
        this.queued.delete(chatId);
      return;
    }
    try {
      await this.deliverQueuedTurn(chatId, item);
      item.status = "sent";
    } catch (error) {
      this.options.logger.error(`queue drain delivery failed: ${String(error)}`);
      item.status = "queued";
      await this.renderQueueItem(chatId, item.message.id, item);
      return;
    }
    queue.shift();
    if (queue.length === 0)
      this.queued.delete(chatId);
    await this.renderQueueItem(chatId, item.message.id, item);
  }
  /**
   * Reconcile the per-item queue cards after a session event (message-queue).
   * Three transitions the surface observes here: (a) on `turn/end` it drains the
   * surface-owned queue — each queued non-steer message is delivered as its own
   * turn (opening its streaming card) and its card is marked `sent`; (b) on a
   * turn boundary the running state flips, so a pending card's Steer
   * availability re-renders; (c) a steered message's `user/message` event (the
   * trace got its steering row) marks the steered item's card `steered`.
   * Best-effort — fires only when the chat has a queue-card registry.
   * @param chatId - the chat.
   * @param event - the session event just rendered.
   */
  async syncQueueAfterEvent(chatId, event) {
    const entries = this.queueCards.get(chatId);
    if (entries === void 0 || entries.size === 0)
      return;
    if (event.type === "turn/end") {
      await this.drainQueue(chatId);
    }
    const turnBoundary = event.type === "turn/start" || event.type === "turn/end";
    for (const [itemId, entry] of [...entries]) {
      if (turnBoundary && (entry.status === "queued" || entry.status === "editing")) {
        await this.renderQueueItem(chatId, itemId, entry);
      }
    }
    if (event.type === "user/message") {
      const itemId = event.data.id;
      const entry = entries.get(itemId);
      if (entry !== void 0 && entry.status === "steering") {
        this.options.logger.debug(`queue steered (chat ${chatId}): message ${itemId} consumed into the turn`);
        entry.status = "steered";
        await this.renderQueueItem(chatId, itemId, entry);
      }
    }
  }
  /**
   * Build the agent-visible content blocks for one inbound message. Text
   * messages pass through unchanged. Image attachments are downloaded and
   * committed through the attachment seam, then injected as `image` content
   * blocks; file attachments post a receipt card and contribute a
   * file-name note. Failures notice loudly and degrade to text-only — the
   * message is never silently dropped.
   * @param message - the normalized inbound message.
   * @returns the content blocks for the agent's user message.
   */
  async inboundContent(message) {
    const blocks = [];
    if (message.text !== "")
      blocks.push({ type: "text", text: message.text });
    for (const attachment of message.attachments ?? []) {
      await this.inboundFile(message, attachment, blocks);
    }
    if (blocks.length === 0)
      blocks.push({ type: "text", text: message.text });
    return blocks;
  }
  /** Download + persist one inbound file under the chat's working directory,
   *  post the receipt card, and append a note with the REAL saved path to
   *  `blocks` (the agent reads the file with its workspace tools). Failures
   *  notice loudly and still let the turn run text-only. */
  async inboundFile(message, attachment, blocks) {
    const pending = await this.saveInboundFileAttachment(message, attachment);
    try {
      await this.options.transport.sendCard(message.chatId, buildInboundFileCard(pending.name, pending.savedPath, 1));
    } catch (error) {
      this.options.logger.warn(`file receipt card failed: ${String(error)}`);
    }
    if (pending.imageAttachment !== void 0)
      blocks.push({ type: "image", attachment: pending.imageAttachment });
    else if (pending.fileAttachment !== void 0)
      blocks.push({ type: "file", attachment: pending.fileAttachment });
    blocks.push({
      type: "text",
      text: pending.savedPath === void 0 ? `[user sent a file: ${pending.name}]` : `[user sent a file: ${pending.name} \u2014 saved at ${pending.savedPath}. You can read it with your file tools.]`
    });
  }
  /**
   * Download one inbound attachment and persist it under the chat's working
   * directory. Files stream through the message-resource API; images are
   * downloaded as bytes and re-wrapped as a stream, so BOTH land in the same
   * attachment bucket as plain files (a Feishu image is just a file to the
   * agent — it reads it with its workspace tools; there is no image content
   * block / visual input path). Failures notice loudly and return an entry
   * with no path (the message is never silently dropped, and a broken
   * attachment never wedges the chat).
   * @param message - the owning message.
   * @param attachment - the attachment to download.
   * @returns the pending entry (name + real path when the save succeeded).
   */
  async saveInboundFileAttachment(message, attachment) {
    const name3 = attachment.name ?? attachment.key;
    let savedPath;
    let imageAttachment;
    let fileAttachment;
    try {
      let stream;
      let head;
      if (attachment.kind === "image") {
        const downloaded = await this.options.transport.downloadImage(message.messageId, attachment.key);
        const bytes = Buffer.from(downloaded.data);
        head = new Uint8Array(bytes.subarray(0, 16));
        const mediaType = imageMediaType(sniffExtension(head));
        if (mediaType !== void 0 && this.options.saveInboundImage !== void 0) {
          try {
            imageAttachment = await this.options.saveInboundImage({
              data: new Uint8Array(bytes),
              mediaType,
              name: name3
            });
          } catch (error) {
            this.options.logger.warn(`inbound image ${attachment.key}: native image admission failed, keeping file fallback (${String(error)})`);
          }
        }
        const body = new Readable({ read() {
        } });
        body.push(head);
        body.push(bytes.subarray(head.length));
        body.push(null);
        stream = body;
        this.options.logger.debug(`inbound image ${attachment.key}: downloaded (${downloaded.data.length} bytes, ${message.chatId})`);
      } else {
        const downloaded = await this.options.transport.downloadFile(message.messageId, attachment.key);
        stream = downloaded.stream;
        head = downloaded.head;
        this.options.logger.debug(`inbound file ${attachment.key}: downloaded (${message.chatId})`);
      }
      const save = this.options.saveInboundFile;
      if (save !== void 0) {
        const extension = sniffExtension(head);
        const saved = await save({
          chatId: message.chatId,
          appId: this.options.appId ?? "unknown",
          attachment,
          stream,
          extension
        });
        savedPath = saved.path;
        fileAttachment = saved.fileAttachment;
        this.options.logger.debug(`inbound file ${attachment.key}: saved to ${saved.path} (${message.chatId})`);
      } else {
        this.options.logger.warn(`inbound file ${attachment.key}: save seam absent, name-only note (${message.chatId})`);
      }
    } catch (error) {
      this.options.logger.warn(`inbound file ${attachment.key} download failed: ${String(error)}`);
    }
    return { attachment, name: name3, savedPath, imageAttachment, fileAttachment };
  }
  /**
   * Inbound-wait-instruction: register a bare attachment message (no text)
   * as pending. Each attachment is downloaded and saved to the workspace; a
   * NEW receipt card posts for each (the previous cards are kept — each file
   * is traceable in chat history), showing the running count. NO turn starts;
   * the user's follow-up text message drains the pending list into its turn.
   * @param message - the bare attachment message.
   */
  async registerPending(message) {
    const pending = this.pendingInbound.get(message.chatId) ?? [];
    const limit = this.options.maxPendingAttachments ?? _Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS;
    const attachments = message.attachments ?? [];
    const available = Math.max(0, limit - pending.length);
    const accepted = attachments.slice(0, available);
    const dropped = attachments.length - accepted.length;
    if (dropped > 0) {
      this.options.logger.warn(`message ${message.messageId}: ${dropped} attachment(s) refused because pending limit ${limit} was reached (chat ${message.chatId})`);
      try {
        await this.options.transport.sendText(message.chatId, t("inbound.pendingLimit", { limit, dropped }));
      } catch (error) {
        this.options.logger.warn(`pending attachment limit notice failed: ${String(error)}`);
      }
    }
    if (accepted.length === 0)
      return;
    const placeholders = accepted.map((attachment) => ({
      attachment,
      name: attachment.name ?? attachment.key,
      savedPath: void 0,
      imageAttachment: void 0,
      fileAttachment: void 0
    }));
    pending.push(...placeholders);
    this.pendingInbound.set(message.chatId, pending);
    for (let i = 0; i < placeholders.length; i += 1) {
      const placeholder = placeholders[i];
      if (placeholder === void 0)
        continue;
      const saved = await this.saveInboundFileAttachment(message, placeholder.attachment);
      placeholder.name = saved.name;
      placeholder.savedPath = saved.savedPath;
      placeholder.imageAttachment = saved.imageAttachment;
      placeholder.fileAttachment = saved.fileAttachment;
      const count = pending.length;
      this.options.logger.debug(`inbound pending ${placeholder.attachment.kind} ${placeholder.attachment.key}: ${saved.savedPath ?? "no path"} (${count} pending, chat ${message.chatId})`);
      try {
        await this.options.transport.sendCard(message.chatId, buildInboundFileCard(saved.name, saved.savedPath, count));
      } catch (error) {
        this.options.logger.warn(`pending receipt card failed: ${String(error)}`);
      }
    }
  }
  /**
   * Inbound-wait-instruction: drain the chat's pending attachments into the
   * current turn — the saved-path notes are injected BEFORE the message's own
   * content, in arrival order, and the list is cleared. Called by
   * `deliverTurn` for every text message; no-op when nothing is pending.
   * @param chatId - the chat.
   * @param blocks - the content blocks being built for the turn; pending
   *   notes are prepended in place.
   */
  drainPending(chatId, blocks) {
    const pending = this.pendingInbound.get(chatId);
    if (pending === void 0 || pending.length === 0)
      return;
    this.pendingInbound.delete(chatId);
    const notes = pending.flatMap((file) => [
      ...file.imageAttachment === void 0 ? file.fileAttachment === void 0 ? [] : [{ type: "file", attachment: file.fileAttachment }] : [{ type: "image", attachment: file.imageAttachment }],
      {
        type: "text",
        text: file.savedPath === void 0 ? `[user sent a file: ${file.name}]` : `[user sent a file: ${file.name} \u2014 saved at ${file.savedPath}. You can read it with your file tools.]`
      }
    ]);
    this.options.logger.debug(`inbound pending drained: ${pending.length} file(s) into turn (chat ${chatId})`);
    blocks.unshift(...notes);
  }
  /** Route replies into the accepted Feishu topic when topic mode is active. */
  configureReplyTarget(message) {
    if (message.chatType === "group" && (this.options.groupMentionMode ?? "always") === "topic") {
      this.options.transport.setReplyTarget?.(message.chatId, {
        messageId: message.messageId,
        replyInThread: true
      });
      return;
    }
    this.options.transport.setReplyTarget?.(message.chatId, void 0);
  }
  /** Whether an inbound reply belongs to a topic previously claimed by the bot. */
  ownsTopic(message) {
    const owned = this.ownedThreads.get(message.chatId);
    if (owned === void 0)
      return false;
    return [message.threadId, message.rootId, message.replyToMessageId].some((id) => id !== void 0 && owned.has(id));
  }
  /** Remember every stable identifier available for an accepted topic root. */
  rememberTopic(message) {
    let owned = this.ownedThreads.get(message.chatId);
    if (owned === void 0) {
      owned = /* @__PURE__ */ new Set();
      this.ownedThreads.set(message.chatId, owned);
    }
    for (const id of [message.messageId, message.threadId, message.rootId, message.replyToMessageId]) {
      if (id !== void 0 && id !== "") {
        owned.delete(id);
        owned.add(id);
      }
    }
    while (owned.size > _Bridge.THREAD_IDS_PER_CHAT_LIMIT) {
      const oldestId = owned.values().next().value;
      if (oldestId === void 0)
        break;
      owned.delete(oldestId);
    }
  }
  /**
   * The group mention gate (botmux-compatible). p2p messages always pass;
   * group messages follow `groupMentionMode`; both must pass the chat and
   * user allowlists.
   * @param message - the normalized inbound message.
   * @returns whether the surface should respond to this message.
   */
  async shouldRespond(message) {
    const allowed = this.options.allowedChats ?? [];
    if (allowed.length > 0 && !allowed.includes(message.chatId)) {
      this.options.logger.info(`ignoring message from chat ${message.chatId}: not in allowlist`);
      return false;
    }
    const allowedUsers = this.options.allowedUsers ?? [];
    if (allowedUsers.length > 0 && !allowedUsers.includes(message.senderOpenId)) {
      this.options.logger.info(`ignoring message from user ${message.senderOpenId}: not in user allowlist`);
      return false;
    }
    if (message.chatType === "p2p") {
      this.options.logger.debug(`message ${message.messageId}: p2p chat -> respond (no mention gate)`);
      return true;
    }
    if (message.text === "" && (message.attachments?.length ?? 0) > 0) {
      this.options.logger.debug(`message ${message.messageId}: bare attachment -> register (mention gate bypassed)`);
      return true;
    }
    const mode = this.options.groupMentionMode ?? "always";
    const botOpenId = this.options.transport.getBotOpenId();
    const mentioned = botOpenId !== void 0 && message.mentions.includes(botOpenId);
    switch (mode) {
      case "never":
        this.options.logger.debug(`message ${message.messageId}: group mode 'never' -> respond`);
        return true;
      case "ambient": {
        const mentionsOther = botOpenId !== void 0 && message.mentions.some((id) => id !== botOpenId);
        if (mentionsOther && !mentioned) {
          this.options.logger.info("ignoring group message: redirect to another member (ambient)");
          return false;
        }
        this.options.logger.debug(`message ${message.messageId}: group mode 'ambient' -> respond (mentioned=${mentioned})`);
        return true;
      }
      case "topic": {
        if (mentioned) {
          this.rememberTopic(message);
          this.options.logger.debug(`message ${message.messageId}: topic claimed by bot mention`);
          return true;
        }
        if (this.ownsTopic(message)) {
          this.rememberTopic(message);
          this.options.logger.debug(`message ${message.messageId}: accepted inside an owned topic`);
          return true;
        }
        const stats = await this.options.transport.chatStats(message.chatId);
        if (stats !== void 0 && isSoloGroup(stats)) {
          this.rememberTopic(message);
          return true;
        }
        this.options.logger.info("ignoring group message: topic is not owned and bot was not mentioned");
        return false;
      }
      case "always": {
        if (mentioned) {
          this.options.logger.debug(`message ${message.messageId}: group mode 'always', bot mentioned -> respond`);
          return true;
        }
        const stats = await this.options.transport.chatStats(message.chatId);
        if (stats !== void 0 && isSoloGroup(stats)) {
          this.options.logger.info(`group message accepted via solo-group relaxation (${stats.userCount}u/${stats.botCount}b)`);
          return true;
        }
        this.options.logger.info(`ignoring group message: bot not mentioned (mode ${mode})`);
        return false;
      }
      default:
        return false;
    }
  }
  /**
   * Resolve the agent for a chat: live agent first, then resume the mapped
   * persisted session, then create fresh, then — when the mapped id is
   * unusable (id collision with an on-disk log) — rebind a fresh id and
   * create. The ladder keeps the chat usable across restarts.
   * @param chatId - the Feishu chat id.
   * @param sessionId - the mapped session id.
   * @returns the agent to deliver into.
   */
  async resolveAgent(chatId, sessionId, cwd) {
    const live = this.options.agentStore.get(sessionId);
    if (live !== void 0) {
      this.options.logger.debug(`agent resolve ${chatId}: live agent for session ${sessionId}`);
      return live;
    }
    this.options.logger.debug(`agent resolve ${chatId}: session ${sessionId} not live, trying resume`);
    try {
      return await this.options.agentStore.resume(sessionId);
    } catch (resumeError) {
      this.options.logger.warn(`resume of session ${sessionId} failed: ${String(resumeError)}`);
    }
    this.options.logger.debug(`agent resolve ${chatId}: resume failed, creating session ${sessionId}`);
    try {
      return await this.options.agentStore.create(sessionId, cwd, this.options.sessionMap.agentPresetFor(chatId));
    } catch (createError) {
      this.options.logger.error(`session ${sessionId} unusable (${String(createError)}); rebinding a fresh session`);
      const freshId = await this.options.sessionMap.remint(chatId);
      this.options.logger.debug(`agent resolve ${chatId}: rebinding fresh session ${freshId}`);
      return this.options.agentStore.create(freshId, cwd, this.options.sessionMap.agentPresetFor(chatId));
    }
  }
  /**
   * Render one session event into the owning chat's streaming card.
   * @param sessionId - the session that produced the event.
   * @param event - the session event.
   */
  async handleEvent(sessionId, event) {
    const chatId = this.options.sessionMap.chatFor(sessionId);
    if (chatId === void 0)
      return this.handleEventNow(sessionId, event);
    return this.enqueueChat(chatId, async () => {
      await this.handleEventNow(sessionId, event);
      await this.persistSurfaceState();
    });
  }
  /** Serialized implementation of {@link handleEvent}. */
  async handleEventNow(sessionId, event) {
    this.options.logger.debug(`session event ${event.type} from ${sessionId}`);
    await this.streaming.handleEvent(sessionId, event);
    const chatId = this.options.sessionMap.chatFor(sessionId);
    if (chatId !== void 0 && this.queueCards.has(chatId)) {
      await this.syncQueueAfterEvent(chatId, event);
    }
    if (chatId !== void 0 && (event.type === "turn/start" || event.type === "turn/end"))
      this.schedulePanelRefresh(chatId);
  }
  /**
   * Route one card button callback. Buttons are the surface's command
   * entry point — no slash message needed (everything-is-a-card).
   * @param action - the normalized card callback.
   */
  async handleCardAction(action) {
    return this.enqueueChat(action.chatId, async () => {
      await this.handleCardActionNow(action);
      await this.persistSurfaceState();
    });
  }
  /** Serialized implementation of {@link handleCardAction}. */
  async handleCardActionNow(action) {
    const allowedUsers = this.options.allowedUsers ?? [];
    const allowedChats = this.options.allowedChats ?? [];
    const deniedBy = cardActionDeniedBy(action, allowedChats, allowedUsers);
    if (deniedBy === "user") {
      this.options.logger.info(`ignoring card action from user ${action.operatorOpenId}: not in user allowlist`);
      return;
    }
    if (deniedBy === "chat") {
      this.options.logger.info(`ignoring card action from chat ${action.chatId}: not in chat allowlist`);
      return;
    }
    this.touchChatState(action.chatId);
    const kind = action.value.kind;
    this.options.logger.info(`card action ${kind ?? "?"} from ${action.operatorOpenId} in ${action.chatId}`);
    this.options.logger.debug(`card action ${kind ?? "?"} on card ${action.messageId} (chat ${action.chatId})`);
    switch (kind) {
      case "stop":
      case "copy":
      case "retry":
      case "row-details":
      case "toggle-rows":
      case "send-produced":
      case "send-log": {
        await this.streaming.handleStreamingAction(action);
        break;
      }
      case "repo-pick":
      case "repo-page":
      case "workspace-pick":
      case "workspace-page":
      case "workspace-find":
      case "workspace-add":
      case "workspace-inspect":
      case "workspace-rename":
      case "workspace-remove":
      case "workspace-remove-confirm":
      case "workspace-favorite-toggle":
      case "panel":
      case "panel-page":
      case "panel-back":
      case "panel-refresh":
      case "panel-input-submit":
      case "panel-confirm":
      case "command":
      case "resume-session":
      case "session-select":
      case "session-history":
      case "session-history-page":
      case "session-switch":
      case "session-page":
      case "sessions-archived-toggle":
      case "session-scope":
      case "session-find":
      case "session-rename":
      case "session-archive":
      case "session-export":
      case "session-fork":
      case "permission-pick":
      case "model-pick":
      case "model-page":
      case "agent-preset-pick":
      case "agent-preset-page": {
        this.options.logger.debug(`panel action ${kind} on card ${action.messageId} (chat ${action.chatId}) -> registry`);
        await this.panelActions.handle(this.panelContext(action.messageId), action);
        break;
      }
      case "approval":
      case "question":
      case "question-toggle":
      case "question-submit":
      case "question-cancel": {
        await this.interactions.handleCardAction(action);
        break;
      }
      case "queue-steer":
      case "queue-edit":
      case "queue-edit-submit":
      case "queue-edit-cancel":
      case "queue-remove": {
        await this.handleQueueCardAction(action);
        break;
      }
      default: {
        this.options.logger.warn(`unknown card action kind: ${kind ?? "(missing)"}`);
      }
    }
  }
  /** Register the built-in surface commands. */
  /** The SurfaceCommandHost the surface command set delegates to: Bridge
   *  owns panel navigation, session/agent resolution, and the streaming
   *  controller; the command module owns the command copy. Option-backed
   *  fields are GETTERS — the original handlers read `this.options.X` at
   *  call time, and tests mutate options after construction. */
  /** Read the dsh-feishu log and ship it to the chat (`/log` + the error-card
   *  "Export log" button). Returns a user-facing result. */
  async sendLogFile(chatId) {
    if (this.options.logExportEnabled !== true) {
      this.options.logger.warn(`log export denied for chat ${chatId}: configure an allowlist or allowLogExport`);
      return { kind: "error", text: t("command.error.logExportDisabled") };
    }
    const file = readLogFile(this.options.dataDir);
    if (!file.ok)
      return { kind: "error", text: file.error };
    try {
      await this.options.transport.sendFile(chatId, file.name, file.content);
      this.options.logger.info(`log export ${file.name}: ${file.content.length} bytes -> chat ${chatId}`);
      return { kind: "success", text: t("command.info.logSent", { count: file.content.length }) };
    } catch (error) {
      this.options.logger.warn(`log export ${chatId} failed: ${String(error)}`);
      return {
        kind: "error",
        text: t("command.error.logSendFailedDetail", { detail: String(error) })
      };
    }
  }
  commandHost() {
    const bridge = this;
    return {
      get transport() {
        return bridge.options.transport;
      },
      get sessionMap() {
        return bridge.options.sessionMap;
      },
      get agentStore() {
        return bridge.options.agentStore;
      },
      get logger() {
        return bridge.options.logger;
      },
      get executeCommand() {
        return bridge.options.executeCommand;
      },
      get readSession() {
        return bridge.options.readSession;
      },
      get listSchedules() {
        return bridge.options.listSchedules;
      },
      get permissionPresets() {
        return bridge.permissionPresetsService();
      },
      get planMode() {
        return bridge.planModeService();
      },
      get agentDefaultModel() {
        return bridge.agentDefaultModelService();
      },
      get llm() {
        return bridge.llmService();
      },
      get agentPresets() {
        return bridge.agentPresetsService();
      },
      get listSessions() {
        return bridge.options.listSessions;
      },
      get getWorkspaceRegistry() {
        return bridge.options.getWorkspaceRegistry;
      },
      get groupMentionMode() {
        return bridge.options.groupMentionMode;
      },
      get appId() {
        return bridge.options.appId;
      },
      get transportMode() {
        return bridge.options.transportMode;
      },
      get unknownCommand() {
        return bridge.options.unknownCommand;
      },
      get lastInboundAt() {
        return bridge.lastInboundAtValue;
      },
      openPanel: (chatId) => bridge.openPanel(chatId),
      // Typed slash commands open a FRESH, INDEPENDENT card seeded with the
      // view — never pilot/update the chat's existing panel card. Each typed
      // command is its own state machine; a later command must not touch an
      // earlier card (the `#panel` fix).
      pushPanel: async (chatId, view) => {
        await bridge.panel.openPanelView(chatId, view);
      },
      ensureAgent: (chatId) => bridge.ensureAgent(chatId),
      resumeSession: (chatId, sessionId, cwd) => bridge.resumeSession(chatId, sessionId, cwd),
      selectAgentPreset: (chatId, preset) => bridge.selectAgentPreset(chatId, preset),
      currentModelSelection: (chatId) => bridge.currentModelSelection(chatId),
      selectModel: (chatId, selection) => bridge.selectModel(chatId, selection),
      currentAgentPreset: (chatId) => bridge.currentAgentPreset(chatId),
      isWorking: (chatId) => bridge.refuseWhileWorking(chatId),
      resetChat: (chatId) => bridge.resetChatState(chatId),
      lastOutput: (chatId) => bridge.streaming.lastOutput(chatId),
      liveAgent: (chatId) => bridge.liveAgent(chatId),
      sendLog: (chatId) => bridge.sendLogFile(chatId)
    };
  }
};

// src/cards/streaming.js
var DEFAULT_MAX_RETRIES = 4;
var DEFAULT_MAX_RETRY_DELAY_MS = 5e3;
var DEFAULT_GLOBAL_INTERVAL_MS = 200;
var sleep = (ms) => new Promise((resolve5) => setTimeout(resolve5, ms));
var StreamingCardManager = class {
  transport;
  active = /* @__PURE__ */ new Map();
  /** The most recently opened card's message id per chat, kept after the
   *  card retires so the bridge can still re-render it (e.g. the rows
   *  collapse toggle on a finished card). */
  lastMessageIds = /* @__PURE__ */ new Map();
  throttleMs;
  maxRetries;
  maxRetryDelayMs;
  globalIntervalMs;
  /** Earliest instant the next updateCard may start across ALL chats. */
  globalNextAt = 0;
  logger;
  /**
   * @param transport - the Feishu transport used to send and patch cards.
   * @param options - throttle tuning.
   */
  constructor(transport, options = {}) {
    this.transport = transport;
    this.throttleMs = Math.max(0, options.throttleMs ?? 400);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.maxRetryDelayMs = Math.max(this.throttleMs, options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
    this.globalIntervalMs = Math.max(0, options.globalIntervalMs ?? DEFAULT_GLOBAL_INTERVAL_MS);
    this.logger = options.logger ?? { warn: () => {
    }, debug: () => {
    } };
  }
  /**
   * The message id of the most recently opened card for a chat, or
   * `undefined` when none was opened yet (or it was superseded/cleared).
   */
  lastMessageId(chatId) {
    return this.lastMessageIds.get(chatId);
  }
  /**
   * Open a new streaming card for one chat, replacing any stale active card
   * (flushed as done first). Resolves once the card is posted.
   * @param chatId - the chat to post the card in.
   * @param title - the card header title for this turn.
   */
  async open(chatId, title) {
    const stale = this.active.get(chatId);
    if (stale !== void 0) {
      this.logger.debug(`streaming open ${chatId}: finalizing stale card ${stale.messageId} first`);
      await this.finalize(chatId, "done");
    }
    const card = buildCard({ title, content: "", rows: [], status: "working" });
    const { messageId } = await this.transport.sendCard(chatId, card);
    this.logger.debug(`streaming open ${chatId}: card ${messageId} '${title}'`);
    this.lastMessageIds.set(chatId, messageId);
    this.active.set(chatId, {
      chatId,
      messageId,
      pending: null,
      flushing: false,
      flushPromise: null,
      closed: false,
      /** Earliest instant the next updateCard attempt may start. */
      nextAttemptAt: 0,
      /** Consecutive failed attempts for the current snapshot. */
      failures: 0,
      /** Last successful serialized card JSON (dedupe identical patches). */
      lastSent: void 0
    });
  }
  /**
   * Stage the next snapshot for a chat. The newest snapshot wins; the
   * manager applies its own throttle and single-flight scheduling.
   * @param chatId - the chat whose card to update.
   * @param snapshot - the new card content.
   */
  patch(chatId, snapshot) {
    const card = this.active.get(chatId);
    if (card === void 0 || card.closed) {
      this.logger.debug(`streaming patch ${chatId}: ignored (${card === void 0 ? "no active card" : "card closed"})`);
      return;
    }
    card.pending = snapshot;
    if (!card.flushing)
      void this.flush(card);
  }
  /**
   * Mark the card terminal: apply the pending terminal snapshot, wait for an
   * in-flight flush to finish, then retire the active entry.
   * @param chatId - the chat whose card to finalize.
   * @param status - terminal status (`done`, `error`, or `stopped`).
   */
  async finalize(chatId, status) {
    const card = this.active.get(chatId);
    if (card === void 0 || card.closed)
      return;
    card.closed = true;
    this.logger.debug(`streaming finalize ${chatId}: card ${card.messageId} -> ${status}`);
    if (card.pending !== null) {
      card.pending = { ...card.pending, status };
    }
    if (card.flushing && card.flushPromise !== null)
      await card.flushPromise;
    else if (card.pending !== null)
      await this.flush(card);
    this.active.delete(chatId);
  }
  /** Discard the active card without further patching. */
  close(chatId) {
    const card = this.active.get(chatId);
    if (card === void 0)
      return;
    card.closed = true;
    this.active.delete(chatId);
  }
  /** Whether a chat currently has an active streaming card. */
  isActive(chatId) {
    return this.active.has(chatId);
  }
  /**
      * Flush pending patches until quiescent, coalescing in-flight updates.
      * Throttle is enforced per attempt: after one updateCard settles, the next
      * attempt starts no earlier than throttleMs after the previous attempt
      * STARTED (so a fast stream cannot turn into back-to-back patches).
      * A failed patch keeps the latest snapshot and retries with backoff.
  * A shared global minimum interval caps total updateCard throughput.
      * @param card - the active card entry to drain.
      */
  async flush(card) {
    if (card.flushing)
      return card.flushPromise;
    card.flushing = true;
    const run = this.drain(card).catch((error) => {
      this.logger.warn(`streaming card flush crashed (continuing): ${String(error)}`);
    }).finally(() => {
      card.flushing = false;
      card.flushPromise = null;
    });
    card.flushPromise = run;
    await run;
  }
  async drain(card) {
    while (card.pending !== null) {
      const waitMs = Math.max(card.nextAttemptAt, this.globalNextAt) - Date.now();
      if (waitMs > 0) {
        await sleep(waitMs);
        continue;
      }
      if (card.pending === null)
        break;
      const snapshot = card.pending;
      card.pending = null;
      const payload = buildCard(snapshot);
      const serialized = JSON.stringify(payload);
      if (serialized === card.lastSent) {
        card.nextAttemptAt = Date.now() + this.throttleMs;
        continue;
      }
      this.globalNextAt = Date.now() + this.globalIntervalMs;
      const startedAt = Date.now();
      try {
        this.logger.debug(`streaming patch ${card.chatId}: card ${card.messageId} -> ${snapshot.status} (${snapshot.content.length} chars, ${snapshot.rows.length} rows)`);
        await this.transport.updateCard(card.messageId, payload);
        card.lastSent = serialized;
        card.failures = 0;
        card.nextAttemptAt = startedAt + this.throttleMs;
      } catch (error) {
        card.failures += 1;
        if (card.failures > this.maxRetries) {
          this.logger.warn(`streaming card patch failed after ${card.failures} attempts, giving up: ${String(error)}`);
          card.failures = 0;
          card.nextAttemptAt = 0;
          if (card.pending === null)
            break;
          continue;
        }
        if (card.pending === null)
          card.pending = snapshot;
        const delay = Math.min(
          this.maxRetryDelayMs,
          Math.max(this.throttleMs, 100) * 2 ** (card.failures - 1)
        );
        card.nextAttemptAt = Date.now() + delay;
        this.logger.warn(`streaming card patch failed (retry ${card.failures}/${this.maxRetries} in ${delay}ms, continuing): ${String(error)}`);
      }
    }
  }
};

// src/console-exporter.js
import { appendFileSync, existsSync as existsSync4, mkdirSync, renameSync, rmSync, statSync as statSync2 } from "node:fs";
import { dirname as dirname2 } from "node:path";
var DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
var DEFAULT_LOG_MAX_FILES = 3;
function safeStringify(value) {
  if (value instanceof Error)
    return value.stack ?? value.message;
  try {
    const json = JSON.stringify(value);
    return json === void 0 ? String(value) : json;
  } catch {
    return String(value);
  }
}
function formatMessage(message) {
  const time = new Date(message.ts).toISOString();
  return `[${time}] ${message.name} [${message.type}]`;
}
function consoleExporter(logFile, options = {}) {
  const debugEnabled = process.env.FEISHU_DEBUG === "1";
  const loggerName = options.loggerName ?? "feishu";
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_LOG_MAX_FILES;
  const ownsRecord = (message) => message.name === loggerName || message.name.startsWith(`${loggerName}.`) || message.name.startsWith(`${loggerName}:`) || message.name.startsWith(`${loggerName}/`);
  const rotateIfNeeded = (incomingBytes) => {
    if (logFile === void 0 || !existsSync4(logFile))
      return;
    if (statSync2(logFile).size + incomingBytes <= maxBytes)
      return;
    for (let index = maxFiles; index >= 1; index -= 1) {
      const target = `${logFile}.${index}`;
      if (index === maxFiles && existsSync4(target))
        rmSync(target, { force: true });
      const source = index === 1 ? logFile : `${logFile}.${index - 1}`;
      if (existsSync4(source))
        renameSync(source, target);
    }
  };
  return {
    // cordis filters by exporter.levels before export(): debug is level 3,
    // the logger default is 1, so without this debug never reaches us.
    levels: { default: 3 },
    export(message) {
      if (!ownsRecord(message))
        return;
      if (message.type === "debug" && !debugEnabled)
        return;
      const line = formatMessage(message);
      if (logFile !== void 0) {
        try {
          mkdirSync(dirname2(logFile), { recursive: true });
          const record = `${line} ${message.args.map((arg) => typeof arg === "string" ? arg : safeStringify(arg)).join(" ")}
`;
          rotateIfNeeded(Buffer.byteLength(record));
          appendFileSync(logFile, record);
        } catch {
        }
      }
      console.error(line, ...message.args);
    }
  };
}

// src/locale.js
function resolveLocale(config) {
  if (config.locale !== void 0)
    return config.locale;
  const env = process.env.FEISHU_LOCALE;
  if (isLocale(env))
    return env;
  return "zh-CN";
}

// src/memory-transport.js
import { mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync2, rmSync as rmSync2, writeFileSync } from "node:fs";
import { join as join4 } from "node:path";
import { Readable as Readable2 } from "node:stream";
var MemoryTransport = class {
  handler;
  actionHandler;
  timer = null;
  botOpenId;
  stats;
  seededAttachments;
  replyTargets = /* @__PURE__ */ new Map();
  seq = 0;
  inboxDir;
  actionsDir;
  outboxDir;
  pollIntervalMs;
  malformedInputGraceMs;
  malformedInbox = /* @__PURE__ */ new Map();
  malformedActions = /* @__PURE__ */ new Map();
  constructor(options) {
    this.inboxDir = join4(options.dir, "inbox");
    this.actionsDir = join4(options.dir, "actions");
    this.outboxDir = join4(options.dir, "outbox");
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.malformedInputGraceMs = Math.max(1e3, this.pollIntervalMs * 5);
    this.botOpenId = options.botOpenId;
    this.stats = options.chatStats;
    this.seededAttachments = options.attachments ?? /* @__PURE__ */ new Map();
  }
  /** The bot's own open id configured for this transport. */
  getBotOpenId() {
    return this.botOpenId;
  }
  /** Membership counts configured for this transport. */
  async chatStats(_chatId) {
    return this.stats;
  }
  /** Create a fake group; the chat id derives from the name. */
  async createGroup(name3, _memberOpenIds) {
    return { chatId: `oc_group_${name3.replace(/[^a-z0-9_-]/gi, "")}` };
  }
  /** Create the directories and begin polling the inbox and actions. */
  async start() {
    mkdirSync2(this.inboxDir, { recursive: true });
    mkdirSync2(this.actionsDir, { recursive: true });
    mkdirSync2(this.outboxDir, { recursive: true });
    for (const file of readdirSync(this.outboxDir)) {
      if (!file.endsWith(".json"))
        continue;
      try {
        const record = JSON.parse(readFileSync2(join4(this.outboxDir, file), "utf8"));
        if (Number.isSafeInteger(record?.seq) && record.seq > this.seq)
          this.seq = record.seq;
      } catch {
      }
    }
    this.timer = setInterval(() => {
      this.drainInbox();
      this.drainActions();
    }, this.pollIntervalMs);
  }
  /** Stop polling the inbox. */
  async stop() {
    if (this.timer !== null)
      clearInterval(this.timer);
    this.timer = null;
    this.handler = void 0;
    this.actionHandler = void 0;
    this.replyTargets.clear();
    this.malformedInbox.clear();
    this.malformedActions.clear();
  }
  /** Register the single inbound-message handler (last registration wins). */
  onMessage(handler) {
    this.handler = handler;
  }
  /** Register the single card-button handler (last registration wins). */
  onCardAction(handler) {
    this.actionHandler = handler;
  }
  /** Mirror the real transport's topic routing for integration assertions. */
  setReplyTarget(chatId, target) {
    if (target === void 0)
      this.replyTargets.delete(chatId);
    else
      this.replyTargets.set(chatId, target);
  }
  /** Release topic-routing state for an inactive chat. */
  releaseChatState(chatId) {
    this.replyTargets.delete(chatId);
  }
  /** Deliver a card action directly (same-process) for tests. */
  deliverAction(action) {
    this.actionHandler?.(action);
  }
  /** Record a text send in the outbox. */
  async sendText(chatId, text) {
    this.record({ kind: "text", chatId, text });
  }
  /** Record a file send in the outbox (the integration-test /export seam).
   *  `content` is the raw bytes (binary-safe). */
  async sendFile(chatId, fileName, content) {
    this.record({ kind: "file", chatId, fileName, content: [...content] });
  }
  /** Test-only path upload seam mirroring the real streaming transport. */
  async sendFilePath(chatId, fileName, path) {
    await this.sendFile(chatId, fileName, new Uint8Array(readFileSync2(path)));
  }
  /** Record an image send in the outbox (the send_file tool's image path). */
  async sendImage(chatId, fileName, bytes) {
    this.record({ kind: "image", chatId, fileName, content: [...bytes] });
  }
  /** Test-only image path upload seam. */
  async sendImagePath(chatId, fileName, path) {
    await this.sendImage(chatId, fileName, new Uint8Array(readFileSync2(path)));
  }
  /** Record a reaction add (two-stage ack seam). */
  async addReaction(messageId, emojiType) {
    const reactionId = `reaction-${++this.seq}`;
    this.record({
      kind: "reaction",
      messageId,
      emojiType,
      action: "add",
      reactionId
    });
    return reactionId;
  }
  /** Record a reaction remove (two-stage ack seam). */
  async removeReaction(messageId, reactionId) {
    this.record({ kind: "reaction", messageId, action: "remove", reactionId });
  }
  /** Record a card send; the created message id is the outbox seq. */
  async sendCard(chatId, card) {
    const messageId = `mem-${++this.seq}`;
    this.record({ kind: "card", chatId, messageId, card });
    return { messageId };
  }
  /** Record a card update in the outbox. */
  async updateCard(messageId, card) {
    this.record({ kind: "patch", messageId, card });
  }
  /** Record a message recall in the outbox. */
  async deleteMessage(messageId) {
    this.record({ kind: "delete", messageId });
  }
  /** Resolve an inbound image's bytes from the seeded attachment map. */
  async downloadImage(_messageId, key) {
    const seeded = this.seededAttachments.get(key);
    if (seeded === void 0) {
      throw new Error(`memory transport: no seeded image for key ${key}`);
    }
    return { data: seeded.data, mediaType: seeded.mediaType ?? "image/png" };
  }
  /** Stream an inbound file from the seeded attachment map. The head (first
   *  16 bytes, or the whole file when smaller) is returned separately and
   *  re-pushed into the stream, mirroring the Lark transport's shape. */
  async downloadFile(_messageId, key) {
    const seeded = this.seededAttachments.get(key);
    if (seeded === void 0) {
      throw new Error(`memory transport: no seeded file for key ${key}`);
    }
    const data = Buffer.from(seeded.data);
    const head = new Uint8Array(data.subarray(0, 16));
    const stream = new Readable2({ read() {
    } });
    stream.push(head);
    stream.push(data.subarray(head.length));
    stream.push(null);
    return { stream, head };
  }
  /** Direct same-process delivery (bypasses the file channel) for tests. */
  deliver(message) {
    this.handler?.(message);
  }
  /** All outbox records, oldest first. */
  outbox() {
    let files;
    try {
      files = readdirSync(this.outboxDir).filter((file) => file.endsWith(".json"));
    } catch {
      return [];
    }
    return files.map((file) => {
      try {
        return JSON.parse(readFileSync2(join4(this.outboxDir, file), "utf8"));
      } catch {
        return void 0;
      }
    }).filter((record) => record !== void 0).sort((a, b) => a.seq - b.seq);
  }
  /** Deliver every pending inbox file to the handler, then remove it. */
  drainInbox() {
    let files;
    try {
      files = readdirSync(this.inboxDir).filter((file) => file.endsWith(".json"));
    } catch {
      return;
    }
    for (const file of files) {
      const path = join4(this.inboxDir, file);
      let message;
      try {
        message = JSON.parse(readFileSync2(path, "utf8"));
      } catch {
        if (!this.shouldDropMalformed(path, this.malformedInbox))
          continue;
        rmSync2(path, { force: true });
        continue;
      }
      this.malformedInbox.delete(path);
      try {
        this.handler?.(message);
      } catch {
      } finally {
        rmSync2(path, { force: true });
      }
    }
  }
  /** Deliver every pending action file to the handler, then remove it. */
  drainActions() {
    let files;
    try {
      files = readdirSync(this.actionsDir).filter((file) => file.endsWith(".json"));
    } catch {
      return;
    }
    for (const file of files) {
      const path = join4(this.actionsDir, file);
      let action;
      try {
        action = JSON.parse(readFileSync2(path, "utf8"));
      } catch {
        if (!this.shouldDropMalformed(path, this.malformedActions))
          continue;
        rmSync2(path, { force: true });
        continue;
      }
      this.malformedActions.delete(path);
      try {
        this.actionHandler?.(action);
      } catch {
      } finally {
        rmSync2(path, { force: true });
      }
    }
  }
  /** Retain a possibly half-written JSON file briefly, then discard it. */
  shouldDropMalformed(path, seen) {
    const now = Date.now();
    const firstSeen = seen.get(path);
    if (firstSeen === void 0) {
      seen.set(path, now);
      return false;
    }
    if (now - firstSeen < this.malformedInputGraceMs)
      return false;
    seen.delete(path);
    return true;
  }
  record(record) {
    this.seq += 1;
    const target = "chatId" in record ? this.replyTargets.get(record.chatId) : void 0;
    const full = { ...record, ...target === void 0 ? {} : { replyTarget: target }, seq: this.seq, at: Date.now() };
    writeFileSync(join4(this.outboxDir, `${String(this.seq).padStart(6, "0")}.json`), JSON.stringify(full), "utf8");
  }
};
function createMemoryTransport(options) {
  return new MemoryTransport(options);
}

// src/proxy.js
import { createRequire } from "node:module";
var require2 = createRequire(import.meta.url);
var DEFAULT_FEISHU_PROXY_URL = "";
var INVALID_PROXY_MESSAGE = "Invalid Feishu proxy URL configuration.";
var INITIALIZATION_ERROR_MESSAGE = "Feishu proxy networking initialization failed.";
var ProxyConfigurationError = class extends Error {
  constructor(message = INVALID_PROXY_MESSAGE) {
    super(message);
    this.name = "ProxyConfigurationError";
  }
};
function validateProxyUrl(candidate) {
  if (typeof candidate !== "string" || candidate.trim() === "") {
    throw new ProxyConfigurationError();
  }
  const proxyUrl = candidate.trim();
  const schemeSeparator = proxyUrl.indexOf("://");
  const authority = schemeSeparator === -1 ? "" : proxyUrl.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
  if (authority === "" || authority.includes("@") || proxyUrl.includes("#")) {
    throw new ProxyConfigurationError();
  }
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new ProxyConfigurationError();
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || parsed.hostname === "" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    throw new ProxyConfigurationError();
  }
  return proxyUrl;
}
function resolveFeishuProxyUrl(config = {}) {
  const candidate = config.proxyUrl ?? process.env.FEISHU_PROXY_URL ?? DEFAULT_FEISHU_PROXY_URL;
  if (candidate === void 0 || candidate === null || String(candidate).trim() === "")
    return "";
  return validateProxyUrl(String(candidate));
}
function loadAxios() {
  const loaded = require2("axios");
  return loaded.default ?? loaded;
}
function loadHttpsProxyAgent() {
  const loaded = require2("https-proxy-agent");
  return loaded.HttpsProxyAgent ?? loaded.default ?? loaded;
}
function loadUndici() {
  return require2("undici");
}
function createDisposableProxyFetch(proxyUrl, deps = {}) {
  if (proxyUrl === void 0 || proxyUrl === null || String(proxyUrl).trim() === "") {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function")
      throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
    return { fetch: (input, init) => fetchImpl(input, init), dispose: async () => {
    } };
  }
  const validatedProxyUrl = validateProxyUrl(proxyUrl);
  try {
    const loaded = deps.ProxyAgent === void 0 || deps.fetch === void 0 ? loadUndici() : void 0;
    const ProxyAgent = deps.ProxyAgent ?? loaded?.ProxyAgent;
    const fetchImpl = deps.fetch ?? loaded?.fetch;
    if (typeof ProxyAgent !== "function" || typeof fetchImpl !== "function") {
      throw new TypeError("invalid Undici proxy dependency");
    }
    const dispatcher = new ProxyAgent(validatedProxyUrl);
    let disposalPromise;
    return {
      fetch: (input, init) => fetchImpl(input, { ...init, dispatcher }),
      dispose: () => {
        disposalPromise ??= closeProxyDispatcher(dispatcher);
        return disposalPromise;
      }
    };
  } catch {
    throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
  }
}
async function closeProxyDispatcher(dispatcher) {
  if (typeof dispatcher?.close === "function") {
    await dispatcher.close();
  } else if (typeof dispatcher?.destroy === "function") {
    await dispatcher.destroy();
  }
}
function createProxyNetwork(proxyUrl, deps = {}) {
  const direct = proxyUrl === void 0 || proxyUrl === null || String(proxyUrl).trim() === "";
  const validatedProxyUrl = direct ? "" : validateProxyUrl(proxyUrl);
  try {
    const axios = deps.axios ?? loadAxios();
    const HttpsProxyAgent = direct ? void 0 : deps.HttpsProxyAgent ?? loadHttpsProxyAgent();
    if (typeof axios?.create !== "function" || !direct && typeof HttpsProxyAgent !== "function") {
      throw new TypeError("invalid proxy networking dependency");
    }
    const agent = direct ? void 0 : new HttpsProxyAgent(validatedProxyUrl);
    const httpInstance = axios.create(direct ? { proxy: false } : { proxy: false, httpAgent: agent, httpsAgent: agent });
    httpInstance.interceptors.request.use((request) => {
      if (request.headers && !request.headers["User-Agent"]) {
        request.headers["User-Agent"] = "dsh-feishu";
      }
      return request;
    }, void 0, { synchronous: true });
    httpInstance.interceptors.response.use((response) => {
      if (response.config.$return_headers) {
        return { data: response.data, headers: response.headers };
      }
      return response.data;
    });
    return { httpInstance, agent };
  } catch {
    throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
  }
}

// src/session-map.js
import { randomUUID as randomUUID2 } from "node:crypto";
import { readFileSync as readFileSync3, writeFileSync as writeFileSync2 } from "node:fs";
import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
var SessionMap = class {
  file;
  mint;
  byChat = /* @__PURE__ */ new Map();
  bySession = /* @__PURE__ */ new Map();
  cwds = /* @__PURE__ */ new Map();
  agentPresets = /* @__PURE__ */ new Map();
  sessionHistory = /* @__PURE__ */ new Map();
  recentWorkspacePaths = [];
  favoriteWorkspacePaths = [];
  loaded = false;
  persistenceDisabled = false;
  persistenceTail = Promise.resolve();
  logger;
  constructor(file, mint = () => `feishu-${randomUUID2()}`, logger) {
    this.file = file;
    this.mint = mint;
    this.logger = logger;
  }
  /**
   * Load persisted mappings. A missing or unreadable file is a no-op; a
   * malformed file logs nothing here (callers surface it) and leaves the map
   * empty.
   */
  async load() {
    if (this.loaded)
      return;
    this.loaded = true;
    try {
      const raw = readFileSync3(this.file, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3 || parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries))
        throw new Error("unsupported or malformed session map document");
      const byChat = /* @__PURE__ */ new Map();
      const bySession = /* @__PURE__ */ new Map();
      const cwds = /* @__PURE__ */ new Map();
      const agentPresets = /* @__PURE__ */ new Map();
      const sessionHistory = /* @__PURE__ */ new Map();
      let recentWorkspacePaths = [];
      const favoriteWorkspacePaths = [];
      const pathKey3 = (path) => process.platform === "win32" ? path.toLowerCase() : path;
      const addRecentWorkspace = (path) => {
        const key = pathKey3(path);
        recentWorkspacePaths = [
          path,
          ...recentWorkspacePaths.filter((entry) => pathKey3(entry) !== key)
        ].slice(0, 20);
      };
      for (const [chatId, sessionId] of Object.entries(parsed.entries)) {
        if (chatId === "" || typeof sessionId !== "string" || sessionId === "")
          throw new Error(`invalid session id for chat ${chatId}`);
        const priorChat = bySession.get(sessionId);
        if (priorChat !== void 0 && priorChat !== chatId)
          throw new Error(`session ${sessionId} is assigned to multiple chats`);
        byChat.set(chatId, sessionId);
        bySession.set(sessionId, chatId);
        sessionHistory.set(chatId, [sessionId]);
      }
      if (parsed.version >= 2 && parsed.cwds !== void 0) {
        for (const [chatId, cwd] of Object.entries(parsed.cwds)) {
          if (typeof cwd === "string" && cwd !== "")
            cwds.set(chatId, cwd);
        }
      }
      if (parsed.version >= 3 && parsed.sessionHistory !== void 0) {
        for (const [chatId, sessionIds] of Object.entries(parsed.sessionHistory)) {
          if (!Array.isArray(sessionIds))
            continue;
          const history = [];
          for (const sessionId of sessionIds) {
            if (typeof sessionId === "string" && sessionId !== "" && !history.includes(sessionId))
              history.push(sessionId);
          }
          const current = byChat.get(chatId);
          if (current !== void 0 && !history.includes(current))
            history.push(current);
          sessionHistory.set(chatId, history);
        }
      }
      if (parsed.version >= 3 && parsed.agentPresets !== void 0) {
        for (const [chatId, preset] of Object.entries(parsed.agentPresets)) {
          if (typeof preset === "string" && preset !== "")
            agentPresets.set(chatId, preset);
        }
      }
      if (parsed.version >= 3 && Array.isArray(parsed.recentWorkspaces)) {
        for (const path of [...parsed.recentWorkspaces].reverse()) {
          if (typeof path === "string" && path !== "")
            addRecentWorkspace(path);
        }
      }
      if (parsed.version >= 3 && Array.isArray(parsed.favoriteWorkspaces)) {
        for (const path of parsed.favoriteWorkspaces) {
          if (typeof path === "string" && path !== "" && !favoriteWorkspacePaths.some((entry) => pathKey3(entry) === pathKey3(path)))
            favoriteWorkspacePaths.push(path);
        }
      }
      for (const cwd of [...cwds.values()].reverse()) {
        if (!recentWorkspacePaths.some((entry) => pathKey3(entry) === pathKey3(cwd)))
          addRecentWorkspace(cwd);
      }
      this.byChat = byChat;
      this.bySession = bySession;
      this.cwds = cwds;
      this.agentPresets = agentPresets;
      this.sessionHistory = sessionHistory;
      this.recentWorkspacePaths = recentWorkspacePaths;
      this.favoriteWorkspacePaths = favoriteWorkspacePaths;
      if (parsed.version < 3) {
        try {
          writeFileSync2(`${this.file}.v${parsed.version}.backup`, raw, { encoding: "utf8", flag: "wx" });
        } catch (error) {
          if (error?.code !== "EEXIST")
            this.logger?.warn(`session map: legacy backup failed: ${String(error)}`);
        }
        await this.persist();
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        this.persistenceDisabled = true;
        this.logger?.error(`session map load failed; preserving ${this.file} without overwriting it: ${String(error)}`);
      }
    }
    this.logger?.debug(`session map: loaded ${this.byChat.size} chat binding(s) from ${this.file}`);
  }
  /**
   * Ensure a chat has a session id, minting (and durably persisting) one
   * when absent.
   * @param chatId - the Feishu chat id.
   * @returns the session id bound to the chat.
   */
  async ensure(chatId) {
    const existing = this.byChat.get(chatId);
    if (existing !== void 0)
      return existing;
    const sessionId = this.mint();
    this.logger?.debug(`session map: minted ${sessionId} for chat ${chatId}`);
    this.set(chatId, sessionId);
    await this.persist();
    return sessionId;
  }
  /**
   * Look up the session id for a chat.
   * @param chatId - the Feishu chat id.
   * @returns the bound session id, or `undefined`.
   */
  get(chatId) {
    return this.byChat.get(chatId);
  }
  /**
   * Reverse lookup: the chat owning a session.
   * @param sessionId - the dsh session id.
   * @returns the bound chat id, or `undefined`.
   */
  chatFor(sessionId) {
    return this.bySession.get(sessionId);
  }
  /**
   * Set (and persist) the working directory a chat's sessions are created
   * in. Applies to sessions created after the change.
   * @param chatId - the Feishu chat id.
   * @param cwd - the absolute working directory.
   */
  async setCwd(chatId, cwd) {
    const previous = this.cwds.get(chatId);
    if (previous !== cwd) {
      this.logger?.debug(`session map: chat ${chatId} cwd ${previous ?? "(none)"} -> ${cwd}`);
    }
    this.cwds.set(chatId, cwd);
    this.addRecentWorkspace(cwd);
    await this.persist();
  }
  /**
   * The working directory pinned for a chat, or `undefined` when unset (the
   * deployment default applies).
   * @param chatId - the Feishu chat id.
   */
  cwdFor(chatId) {
    return this.cwds.get(chatId);
  }
  /** Clear a chat's pinned workspace without touching its current session. */
  async clearCwd(chatId) {
    if (this.cwds.delete(chatId))
      await this.persist();
  }
  /** Persist the Agent preset used for the chat's next newly-created session. */
  async setAgentPreset(chatId, preset) {
    if (preset === "")
      return;
    this.agentPresets.set(chatId, preset);
    await this.persist();
  }
  /** The Agent preset selected for this chat, or undefined for deployment default. */
  agentPresetFor(chatId) {
    return this.agentPresets.get(chatId);
  }
  /**
   * Bind a chat to a session id, replacing any prior binding (both
   * directions are kept consistent).
   * @param chatId - the Feishu chat id.
   * @param sessionId - the dsh session id.
   */
  set(chatId, sessionId) {
    const previous = this.byChat.get(chatId);
    if (previous !== void 0 && previous !== sessionId)
      this.bySession.delete(previous);
    const priorChat = this.bySession.get(sessionId);
    if (priorChat !== void 0 && priorChat !== chatId)
      this.byChat.delete(priorChat);
    if (previous !== sessionId) {
      this.logger?.debug(`session map: chat ${chatId} ${previous === void 0 ? "" : `was ${previous}, `}now ${sessionId}`);
    }
    this.byChat.set(chatId, sessionId);
    this.bySession.set(sessionId, chatId);
    this.rememberSession(chatId, sessionId);
  }
  /** Every session that has ever been bound to this Feishu chat. */
  sessionsFor(chatId) {
    return [...this.sessionHistory.get(chatId) ?? []];
  }
  /** Recently used workspace paths, newest first. */
  recentWorkspaces(limit = 6) {
    return this.recentWorkspacePaths.slice(0, Math.max(0, limit));
  }
  /** Workspace paths explicitly marked as favourites. */
  favoriteWorkspaces() {
    return [...this.favoriteWorkspacePaths];
  }
  /** Whether a workspace path is currently a favourite. */
  isFavoriteWorkspace(path) {
    return this.hasPath(this.favoriteWorkspacePaths, path);
  }
  /** Toggle a workspace favourite and persist the preference. */
  async toggleFavoriteWorkspace(path) {
    const key = this.pathKey(path);
    const index = this.favoriteWorkspacePaths.findIndex((entry) => this.pathKey(entry) === key);
    let favorite;
    if (index >= 0) {
      this.favoriteWorkspacePaths.splice(index, 1);
      favorite = false;
    } else {
      this.favoriteWorkspacePaths.unshift(path);
      favorite = true;
    }
    this.addRecentWorkspace(path);
    await this.persist();
    return favorite;
  }
  /** Record a chat/session relationship without changing the active binding. */
  rememberSession(chatId, sessionId) {
    let history = this.sessionHistory.get(chatId);
    if (history === void 0) {
      history = [];
      this.sessionHistory.set(chatId, history);
    }
    if (!history.includes(sessionId))
      history.push(sessionId);
  }
  /** Add a path to the bounded MRU list without persisting independently. */
  addRecentWorkspace(path) {
    const key = this.pathKey(path);
    this.recentWorkspacePaths = [path, ...this.recentWorkspacePaths.filter((entry) => this.pathKey(entry) !== key)].slice(0, 20);
  }
  hasPath(paths, path) {
    const key = this.pathKey(path);
    return paths.some((entry) => this.pathKey(entry) === key);
  }
  pathKey(path) {
    return process.platform === "win32" ? path.toLowerCase() : path;
  }
  /**
   * Rebinding recovery: bind a chat to a fresh session id, replacing the
   * previous binding (both directions are kept consistent) and persisting.
   * Used when the mapped session became unusable (e.g. an id collision).
   * @param chatId - the Feishu chat id.
   * @returns the fresh session id.
   */
  async remint(chatId) {
    const sessionId = this.mint();
    this.logger?.debug(`session map: remint chat ${chatId} -> fresh session ${sessionId}`);
    this.set(chatId, sessionId);
    await this.persist();
    return sessionId;
  }
  /**
   * Persist the mapping through serialized atomic replacements.
   * @returns a promise settled after this snapshot reaches disk.
   */
  persist() {
    if (this.persistenceDisabled) {
      this.logger?.warn(`session map persist skipped because ${this.file} did not load safely`);
      return Promise.resolve();
    }
    const data = {
      version: 3,
      entries: Object.fromEntries(this.byChat),
      cwds: Object.fromEntries(this.cwds),
      agentPresets: Object.fromEntries(this.agentPresets),
      sessionHistory: Object.fromEntries(this.sessionHistory),
      recentWorkspaces: this.recentWorkspacePaths,
      favoriteWorkspaces: this.favoriteWorkspacePaths
    };
    const content = JSON.stringify(data, null, 2);
    const write = this.persistenceTail.then(() => writeFileAtomic(this.file, content, {
      mode: 384,
      dirMode: 448
    }));
    this.persistenceTail = write.catch(() => {
    });
    return write;
  }
  /** All chat ids in the map. */
  chats() {
    return [...this.byChat.keys()];
  }
  /** Number of mapped chats. */
  get size() {
    return this.byChat.size;
  }
};

// src/session-query.js
var SESSION_LIST_TTL_MS = 1500;
var SESSION_TITLE_TTL_MS = 6e4;
var SESSION_TITLE_CACHE_LIMIT = 4096;
var SESSION_QUERY_TIMEOUT_MS = 1e4;
async function withQueryTimeout(run, ms, label) {
  if (!(ms > 0))
    return run(void 0);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error(`${label} timed out after ${ms}ms`);
      error.name = "TimeoutError";
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
var sessionCaches = /* @__PURE__ */ new WeakMap();
function rememberTitle(titles, sessionId, title) {
  titles.set(sessionId, { title, at: Date.now() });
  while (titles.size > SESSION_TITLE_CACHE_LIMIT) {
    const oldest = titles.keys().next().value;
    if (oldest === void 0)
      break;
    titles.delete(oldest);
  }
}
function cacheFor(ctx) {
  let state = sessionCaches.get(ctx);
  if (state !== void 0)
    return state;
  state = {
    records: void 0,
    recordsAt: 0,
    recordsInflight: null,
    titles: /* @__PURE__ */ new Map(),
    // In-flight batch title read; concurrent listSessions calls share it.
    titleInflight: null
  };
  sessionCaches.set(ctx, state);
  try {
    ctx.on("session/event", (session, event) => {
      if (event?.type !== "session/title")
        return;
      const sessionId = session?.id === void 0 ? "" : String(session.id);
      if (sessionId === "")
        return;
      if (typeof event.data?.title === "string" && event.data.title !== "")
        rememberTitle(state.titles, sessionId, event.data.title);
      else
        state.titles.delete(sessionId);
    });
  } catch {
  }
  return state;
}
function readProjectedMeta(ctx, record) {
  const projections = ctx.get("sessionProjections");
  if (projections === void 0 || typeof projections.getProjectionsFromCache !== "function")
    return void 0;
  try {
    const snapshot = projections.getProjectionsFromCache(record.header, ["title", "sessionListMetadata"]);
    if (snapshot === void 0 || snapshot.values === void 0)
      return void 0;
    const values = snapshot.values;
    const hasTitle = Object.prototype.hasOwnProperty.call(values, "title");
    const value = values.title;
    const meta = values.sessionListMetadata;
    const lastPromptAt = typeof meta?.lastPromptAt === "number" && meta.lastPromptAt > 0 ? meta.lastPromptAt : void 0;
    if (!hasTitle && lastPromptAt === void 0)
      return void 0;
    return {
      known: hasTitle,
      title: hasTitle && typeof value === "string" ? value : void 0,
      ...lastPromptAt !== void 0 ? { lastActivityAt: lastPromptAt } : {}
    };
  } catch {
    return void 0;
  }
}
async function listRawRecords(ctx, state, timeoutMs) {
  const sessionQuery = ctx.get("sessionQuery");
  if (sessionQuery === void 0)
    return void 0;
  const now = Date.now();
  if (state.records !== void 0 && now - state.recordsAt < SESSION_LIST_TTL_MS)
    return state.records;
  if (state.recordsInflight !== null)
    return state.recordsInflight;
  state.recordsInflight = (async () => {
    try {
      const records = await withQueryTimeout((signal) => sessionQuery.listSessions(signal), timeoutMs, "session list");
      state.records = records;
      state.recordsAt = Date.now();
      return records;
    } finally {
      state.recordsInflight = null;
    }
  })();
  return state.recordsInflight;
}
async function listSessions(ctx, options = {}) {
  const sessionQuery = ctx.get("sessionQuery");
  if (sessionQuery === void 0) {
    ctx.logger.warn("[feishu] sessionQuery service unavailable; /sessions is degraded");
    return void 0;
  }
  const state = cacheFor(ctx);
  const timeoutMs = options.timeoutMs ?? SESSION_QUERY_TIMEOUT_MS;
  const records = await listRawRecords(ctx, state, timeoutMs);
  if (records === void 0)
    return void 0;
  const rows = records.map((record) => ({
    sessionId: String(record.header.id),
    title: void 0,
    cwd: record.header.cwd,
    createdAt: record.header.createdAt,
    lastActivityAt: record.header.createdAt,
    live: record.live,
    persisted: record.persisted
  }));
  const scoped = options.scope === void 0 ? rows : filterSessionRowsByScope(rows, options.scope, {
    chatSessionIds: options.chatSessionIds ?? [],
    currentCwd: options.currentCwd
  });
  if (options.includeTitles === false || scoped.length === 0)
    return scoped;
  const byId = new Map(records.map((record) => [String(record.header.id), record]));
  const now = Date.now();
  const titles = /* @__PURE__ */ new Map();
  const unresolved = [];
  for (const row of scoped) {
    const record = byId.get(row.sessionId);
    const projected = record === void 0 ? void 0 : readProjectedMeta(ctx, record);
    if (projected?.lastActivityAt !== void 0)
      row.lastActivityAt = projected.lastActivityAt;
    const cached = state.titles.get(row.sessionId);
    if (cached !== void 0 && now - cached.at < SESSION_TITLE_TTL_MS) {
      if (cached.title !== void 0)
        titles.set(row.sessionId, cached.title);
      continue;
    }
    if (projected?.known === true) {
      if (projected.title !== void 0)
        titles.set(row.sessionId, projected.title);
      rememberTitle(state.titles, row.sessionId, projected.title);
      continue;
    }
    unresolved.push(row.sessionId);
  }
  if (unresolved.length > 0) {
    if (state.titleInflight !== null) {
      await state.titleInflight;
      return listSessions(ctx, options);
    }
    state.titleInflight = (async () => {
      let observations = [];
      try {
        observations = await withQueryTimeout((signal) => sessionQuery.readTitleSnapshots(unresolved, signal), timeoutMs, "session title lookup");
      } catch (error) {
        ctx.logger.warn(`[feishu] session title lookup failed: ${String(error)}`);
      }
      if (!Array.isArray(observations))
        observations = [];
      for (const observation of observations) {
        if (observation.status !== "fulfilled")
          continue;
        const title = observation.value?.title?.title;
        if (typeof title === "string" && title !== "") {
          titles.set(String(observation.sessionId), title);
          rememberTitle(state.titles, String(observation.sessionId), title);
        }
      }
      for (const sessionId of unresolved) {
        if (!titles.has(sessionId) && !state.titles.has(sessionId))
          rememberTitle(state.titles, sessionId, void 0);
      }
    })();
    try {
      await state.titleInflight;
    } finally {
      state.titleInflight = null;
    }
  }
  let result = scoped.map((row) => ({ ...row, title: titles.get(row.sessionId) }));
  const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
  if (query !== "") {
    result = result.filter((row) => row.sessionId.toLowerCase().includes(query) || (row.title ?? "").toLowerCase().includes(query) || (row.cwd ?? "").toLowerCase().includes(query));
  }
  result.sort((left, right) => (right.lastActivityAt ?? right.createdAt ?? 0) - (left.lastActivityAt ?? left.createdAt ?? 0));
  return result;
}

// src/surface-state.js
import { readFileSync as readFileSync4 } from "node:fs";
import { writeFileAtomic as writeFileAtomic2 } from "@deepseek-ai/dsh-atomic-write";
var SurfaceStateStore = class {
  file;
  logger;
  writable = true;
  persistenceTail = Promise.resolve();
  constructor(file, logger) {
    this.file = file;
    this.logger = logger;
  }
  load() {
    try {
      const parsed = JSON.parse(readFileSync4(this.file, "utf8"));
      if (parsed === null || typeof parsed !== "object" || parsed.version !== 1)
        throw new Error("unsupported or malformed state document");
      return parsed;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return void 0;
      this.writable = false;
      this.logger?.error(`surface state load failed; preserving ${this.file} without overwriting it: ${String(error)}`);
      return void 0;
    }
  }
  /**
   * Queue one complete state snapshot for atomic replacement.
   * @returns a promise settled after the write or its logged failure.
   */
  persist(state) {
    if (!this.writable)
      return Promise.resolve();
    const content = JSON.stringify({ version: 1, ...state }, null, 2);
    const write = this.persistenceTail.then(() => writeFileAtomic2(this.file, content, {
      mode: 384,
      dirMode: 448
    }));
    const reported = write.catch((error) => {
      this.logger?.error(`surface state persist failed: ${String(error)}`);
    });
    this.persistenceTail = reported;
    return reported;
  }
};

// src/transport.js
import { PassThrough } from "node:stream";
import { createReadStream } from "node:fs";
import { Client, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";

// src/rich-text.js
function styledText(text, style) {
  let out = text;
  if (style?.includes("bold"))
    out = `**${out}**`;
  if (style?.includes("italic"))
    out = `*${out}*`;
  if (style?.includes("lineThrough"))
    out = `~~${out}~~`;
  if (style?.includes("underline"))
    out = `<u>${out}</u>`;
  return out;
}
function serializeElement(element, attachments) {
  if (element === null || typeof element !== "object")
    return "";
  switch (element.tag) {
    case "text":
      return styledText(element.text ?? "", element.style);
    case "a": {
      const label = element.text ?? element.href ?? "";
      return element.href === void 0 || element.href === "" ? label : `[${label}](${element.href})`;
    }
    case "at": {
      const name3 = element.user_name ?? element.user_id ?? "";
      return name3 === "" ? "@" : `@${name3}`;
    }
    case "code_block":
      return `\`\`\`${element.language ?? ""}
${element.text ?? ""}
\`\`\``;
    case "hr":
      return "---";
    case "emotion":
      return element.emoji_type ?? "";
    case "img": {
      const key = element.image_key;
      if (typeof key !== "string" || key === "")
        return "";
      attachments.push({ kind: "image", key });
      return `<image ${attachments.length}>`;
    }
    case "media": {
      const key = element.file_key;
      if (typeof key !== "string" || key === "")
        return "";
      const name3 = element.file_name;
      attachments.push({
        kind: "file",
        key,
        ...typeof name3 === "string" && name3 !== "" ? { name: name3 } : {}
      });
      return `<video ${attachments.length}>`;
    }
    case "file": {
      const key = element.file_key;
      if (typeof key !== "string" || key === "")
        return "";
      const name3 = element.file_name;
      attachments.push({
        kind: "file",
        key,
        ...typeof name3 === "string" && name3 !== "" ? { name: name3 } : {}
      });
      return `<file ${attachments.length}>`;
    }
    default:
      return "";
  }
}
function serializeMarkdown(md2, keys) {
  const attachments = [];
  const byKey = new Map(keys.map((entry, index) => [entry.key, index]));
  const text = md2.replace(/!\[(img|video|file)\]\(([^)]+)\)/g, (match, kind, rawKey) => {
    const key = String(rawKey).trim();
    const index = byKey.get(key);
    if (index === void 0)
      return match;
    const entry = keys[index];
    if (entry === void 0)
      return match;
    if (attachments.length === 0) {
      for (const k of keys) {
        if (k.kind === "image")
          attachments.push({ kind: "image", key: k.key });
        else
          attachments.push({ kind: "file", key: k.key });
      }
    }
    void kind;
    return `<${entry.placeholder} ${index + 1}>`;
  });
  return { text, attachments };
}
function postBody(parsed) {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return void 0;
  if (Array.isArray(parsed.content) || typeof parsed.md === "string")
    return parsed;
  const usable = (candidate) => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate) && (Array.isArray(candidate.content) || typeof candidate.md === "string" || typeof candidate.title === "string");
  for (const locale of ["zh_cn", "en_us", "ja_jp"]) {
    const candidate = parsed[locale];
    if (usable(candidate))
      return candidate;
  }
  for (const candidate of Object.values(parsed)) {
    if (usable(candidate)) {
      return candidate;
    }
  }
  return void 0;
}
function withTitle(text, title) {
  const heading = typeof title === "string" ? title.trim() : "";
  if (heading === "")
    return text;
  return text.trim() === "" ? heading : `${heading}
${text}`;
}
function serializePost(content) {
  let raw;
  try {
    raw = JSON.parse(content);
  } catch {
    return void 0;
  }
  const parsed = postBody(raw);
  if (parsed === void 0)
    return void 0;
  const md2 = parsed.md;
  if (typeof md2 === "string" && md2.trim() !== "") {
    const keys = [];
    for (const group of Array.isArray(parsed.content) ? parsed.content : []) {
      if (!Array.isArray(group))
        continue;
      for (const element of group) {
        if (element.tag === "img" && typeof element.image_key === "string" && element.image_key !== "") {
          keys.push({ key: element.image_key, kind: "image", placeholder: "image" });
        } else if ((element.tag === "media" || element.tag === "file") && typeof element.file_key === "string" && element.file_key !== "") {
          keys.push({
            key: element.file_key,
            kind: "file",
            placeholder: element.tag === "media" ? "video" : "file"
          });
        }
      }
    }
    if (keys.length > 0) {
      const { text: text2, attachments: attachments2 } = serializeMarkdown(md2, keys);
      if (attachments2.length > 0) {
        return { text: withTitle(text2, parsed.title), attachments: attachments2 };
      }
    }
    return { text: withTitle(md2, parsed.title), attachments: [] };
  }
  const attachments = [];
  const groups = (Array.isArray(parsed.content) ? parsed.content : []).filter((group) => Array.isArray(group)).map((group) => group.map((element) => serializeElement(element, attachments)).join(""));
  const text = withTitle(groups.join("\n").trim(), parsed.title);
  if (text === "" && attachments.length === 0)
    return void 0;
  return { text, attachments };
}

// src/transport.js
var FeishuApiError = class extends Error {
  operation;
  code;
  constructor(operation, code, message) {
    super(`feishu ${operation} failed: ${message} (code ${code})`);
    this.name = "FeishuApiError";
    this.operation = operation;
    this.code = code;
  }
};
var MENTION_PATTERN = /<at[^>]*>.*?<\/at>/g;
var SUPPORTED_MESSAGE_TYPES = /* @__PURE__ */ new Set(["text", "image", "file", "post", "media", "video", "audio"]);
var KNOWN_UNSUPPORTED_MESSAGE_TYPES = /* @__PURE__ */ new Set([
  "folder",
  "sticker",
  "share_chat",
  "share_user",
  "system",
  "merge",
  "merge_forward",
  "interactive",
  "card",
  "share_group_chat",
  "share_user_card",
  "cloud_file",
  "calendar",
  "location"
]);
function parseAttachment(content, messageType) {
  try {
    const parsed = JSON.parse(content);
    if (messageType === "image") {
      const key2 = parsed.image_key;
      if (typeof key2 === "string" && key2 !== "")
        return { kind: "image", key: key2 };
      return void 0;
    }
    const key = parsed.file_key;
    if (typeof key === "string" && key !== "") {
      const name3 = parsed.file_name;
      return { kind: "file", key, ...typeof name3 === "string" && name3 !== "" ? { name: name3 } : {} };
    }
    return void 0;
  } catch {
    return void 0;
  }
}
function normalizeMessageEvent(data) {
  const message = data.message;
  if (!SUPPORTED_MESSAGE_TYPES.has(message.message_type)) {
    if (KNOWN_UNSUPPORTED_MESSAGE_TYPES.has(message.message_type)) {
      return {
        messageId: message.message_id,
        chatId: message.chat_id,
        chatType: message.chat_type === "group" ? "group" : "p2p",
        senderOpenId: data.sender?.sender_id?.open_id ?? "",
        text: "",
        attachments: [],
        mentions: [],
        mentionTokens: [],
        unsupportedType: message.message_type,
        ...message.root_id === void 0 ? {} : { rootId: message.root_id },
        ...message.thread_id === void 0 ? {} : { threadId: message.thread_id },
        ...message.parent_id === void 0 ? {} : { replyToMessageId: message.parent_id },
        createdAt: Number(message.create_time) || Date.now()
      };
    }
    return void 0;
  }
  const senderOpenId = data.sender?.sender_id?.open_id ?? "";
  let text = "";
  let attachments = [];
  if (message.message_type === "text") {
    try {
      const parsed = JSON.parse(message.content);
      text = parsed.text ?? "";
    } catch {
      return void 0;
    }
    text = text.replace(MENTION_PATTERN, " ").replace(/\s+/g, " ").trim();
  } else if (message.message_type === "post") {
    const serialized = serializePost(message.content);
    if (serialized === void 0) {
      return void 0;
    }
    text = serialized.text;
    attachments = [...serialized.attachments];
  } else {
    const attachment = parseAttachment(message.content, message.message_type);
    if (attachment === void 0)
      return void 0;
    attachments = [attachment];
  }
  return {
    messageId: message.message_id,
    chatId: message.chat_id,
    chatType: message.chat_type === "group" ? "group" : "p2p",
    senderOpenId,
    text,
    attachments,
    mentions: (message.mentions ?? []).map((mention) => mention.id?.open_id).filter((id) => id !== void 0 && id !== ""),
    mentionTokens: (message.mentions ?? []).flatMap((mention) => {
      const key = mention.key;
      if (typeof key !== "string" || key === "")
        return [];
      const openId = mention.id?.open_id;
      const name3 = mention.name;
      return [{
        key,
        ...typeof openId === "string" && openId !== "" ? { openId } : {},
        ...typeof name3 === "string" && name3 !== "" ? { name: name3 } : {}
      }];
    }),
    ...message.root_id === void 0 ? {} : { rootId: message.root_id },
    ...message.thread_id === void 0 ? {} : { threadId: message.thread_id },
    ...message.parent_id === void 0 ? {} : { replyToMessageId: message.parent_id },
    createdAt: Number(message.create_time) || Date.now()
  };
}
function parseBotOpenId(response) {
  const body = response;
  const openId = body.bot?.open_id ?? body.data?.open_id;
  return openId !== void 0 && openId !== "" ? openId : void 0;
}
function normalizeCardAction(data) {
  const messageId = data.context?.open_message_id ?? data.open_message_id;
  const chatId = data.context?.open_chat_id ?? data.open_chat_id;
  const operatorOpenId = data.operator?.open_id ?? "";
  const value = data.action?.value;
  if (messageId === void 0 || chatId === void 0 || typeof value !== "object" || value === null) {
    return void 0;
  }
  const rawForm = data.action?.form_value;
  const formValue = typeof rawForm === "object" && rawForm !== null ? rawForm : void 0;
  const option = data.action?.option;
  return {
    messageId,
    chatId,
    operatorOpenId,
    value,
    ...option !== void 0 ? { option } : {},
    ...formValue !== void 0 ? { formValue } : {}
  };
}
var LarkTransport = class {
  client;
  ws;
  dispatcher = new EventDispatcher({});
  handler;
  actionHandler;
  logger;
  botOpenIdValue;
  statsCache = /* @__PURE__ */ new Map();
  /** Per-chat reply target used by topic mode. */
  replyTargets = /* @__PURE__ */ new Map();
  /** Live long-connection state, maintained by the WSClient callbacks. */
  connectionStateValue = "reconnecting";
  running = false;
  dispatcherRegistered = false;
  lifecycleGeneration = 0;
  constructor(options) {
    const { appId, appSecret } = options.credentials;
    this.logger = options.logger;
    const { httpInstance, agent } = createProxyNetwork(options.proxyUrl);
    this.client = new Client({ appId, appSecret, httpInstance });
    this.ws = new WSClient({
      appId,
      appSecret,
      autoReconnect: true,
      handshakeTimeoutMs: 15e3,
      httpInstance,
      agent,
      onReady: () => {
        this.connectionStateValue = "ready";
        this.logger?.info("feishu long connection ready");
        this.logger?.debug("transport ws state -> ready");
      },
      onError: (error) => {
        this.connectionStateValue = "error";
        this.logger?.error(`feishu long connection failed: ${error.message}`);
        this.logger?.debug(`transport ws state -> error: ${error.message}`);
      },
      onReconnecting: () => {
        this.connectionStateValue = "reconnecting";
        this.logger?.warn("feishu long connection reconnecting");
        this.logger?.debug("transport ws state -> reconnecting");
      },
      onReconnected: () => {
        this.connectionStateValue = "ready";
        this.logger?.info("feishu long connection reconnected");
        this.logger?.debug("transport ws state -> ready (reconnected)");
      }
    });
  }
  /** The live long-connection state for the `/feishu-status` diagnostic. */
  connectionState() {
    return this.connectionStateValue;
  }
  /** Connect the long connection and begin delivering messages. */
  async start() {
    if (this.running)
      return;
    this.running = true;
    const generation = ++this.lifecycleGeneration;
    if (!this.dispatcherRegistered) {
      this.dispatcher.register({
        "im.message.receive_v1": (data) => {
          const message = normalizeMessageEvent(data);
          if (message !== void 0)
            this.handler?.(message);
          return void 0;
        },
        "card.action.trigger": (data) => {
          const action = normalizeCardAction(data);
          if (action !== void 0)
            this.actionHandler?.(action);
          return {};
        }
      });
      this.dispatcherRegistered = true;
    }
    await this.resolveBotOpenId().catch((error) => {
      this.logger?.warn(`bot open id resolution failed: ${String(error)}`);
    });
    if (!this.running || generation !== this.lifecycleGeneration)
      return;
    await this.ws.start({ eventDispatcher: this.dispatcher });
    if (!this.running || generation !== this.lifecycleGeneration)
      this.ws.close({ force: true });
  }
  /**
   * Create a group chat via `im.v1.chat.create`; the given members are
   * invited at creation time and the FIRST member (the requesting user from
   * `/group`) becomes the group owner, so the bot is not the owner.
   * @param name - the group name.
   * @param memberOpenIds - members to invite (open ids).
   * @returns the new chat id.
   */
  async createGroup(name3, memberOpenIds) {
    const response = await this.client.im.v1.chat.create({
      data: {
        name: name3,
        user_id_list: [...memberOpenIds],
        ...memberOpenIds.length > 0 ? { owner_id: memberOpenIds[0] } : {}
      },
      params: { user_id_type: "open_id" }
    });
    this.assertOk(response, "im.v1.chat.create");
    const chatId = response.data?.chat_id;
    if (chatId === void 0) {
      throw new FeishuApiError("im.v1.chat.create", -1, "response carried no chat_id");
    }
    return { chatId };
  }
  /** Fetch and cache the bot's own open id (`bot/v3/info`). */
  async resolveBotOpenId() {
    const response = await this.client.request({
      method: "GET",
      url: "/open-apis/bot/v3/info"
    });
    const code = response?.code ?? -1;
    if (code !== 0) {
      throw new FeishuApiError("bot.v3.info", code, response?.msg ?? "unknown error");
    }
    const openId = parseBotOpenId(response);
    if (openId !== void 0) {
      this.botOpenIdValue = openId;
      this.logger?.debug(`bot open id resolved: ${openId}`);
    } else {
      this.logger?.warn("bot/v3/info succeeded but carried no bot open id \u2014 group mention detection is disabled");
    }
  }
  /** The bot's own open id, or `undefined` until resolved. */
  getBotOpenId() {
    return this.botOpenIdValue;
  }
  /**
   * Membership counts for a chat, cached for 5 minutes (`im.v1.chat.get`).
   * @param chatId - the chat id.
   * @returns counts, or `undefined` when the API is unavailable.
   */
  async chatStats(chatId) {
    const cached = this.statsCache.get(chatId);
    if (cached !== void 0 && Date.now() - cached.at < 5 * 6e4)
      return cached.stats;
    try {
      const response = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
      const code = response.code ?? -1;
      if (code !== 0)
        return void 0;
      const userCount = Number(response.data?.user_count);
      const botCount = Number(response.data?.bot_count);
      if (!Number.isFinite(userCount) || !Number.isFinite(botCount))
        return void 0;
      const stats = { userCount, botCount };
      this.statsCache.set(chatId, { stats, at: Date.now() });
      return stats;
    } catch {
      return void 0;
    }
  }
  /** Disconnect the long connection. */
  async stop() {
    const wasRunning = this.running;
    this.running = false;
    this.lifecycleGeneration++;
    this.handler = void 0;
    this.actionHandler = void 0;
    this.statsCache.clear();
    this.replyTargets.clear();
    if (wasRunning)
      this.ws.close({ force: true });
  }
  /** Register the single inbound-message handler (last registration wins). */
  onMessage(handler) {
    this.handler = handler;
  }
  /** Register the single card-button handler (last registration wins). */
  onCardAction(handler) {
    this.actionHandler = handler;
  }
  /** Route subsequent sends for a chat into one Feishu topic. */
  setReplyTarget(chatId, target) {
    if (target === void 0)
      this.replyTargets.delete(chatId);
    else
      this.replyTargets.set(chatId, target);
  }
  /** Release transport-owned caches for an inactive chat. */
  releaseChatState(chatId) {
    this.replyTargets.delete(chatId);
    this.statsCache.delete(chatId);
  }
  /** Send a plain text message to a chat. */
  async sendText(chatId, text) {
    this.logger?.debug(`transport sendText -> ${chatId}: ${text.slice(0, 80)}`);
    await this.createMessage(chatId, "text", JSON.stringify({ text }));
  }
  /** Upload a file and deliver it as a file message (`/export`). */
  async sendFile(chatId, fileName, content) {
    this.logger?.debug(`transport sendFile -> ${chatId}: ${fileName} (${content.byteLength} bytes)`);
    await this.uploadFile(chatId, fileName, Buffer.from(content));
  }
  /** Stream a filesystem file without buffering it in the DSH process. */
  async sendFilePath(chatId, fileName, path) {
    this.logger?.debug(`transport sendFilePath -> ${chatId}: ${fileName}`);
    await this.uploadFile(chatId, fileName, createReadStream(path));
  }
  async uploadFile(chatId, fileName, file) {
    const uploaded = await this.client.im.v1.file.create({
      data: { file_type: "stream", file_name: fileName, file }
    });
    const fileKey = uploaded === null ? void 0 : uploaded.file_key;
    if (fileKey === void 0) {
      throw new FeishuApiError("im.v1.file.create", -1, "response carried no file_key");
    }
    await this.createMessage(chatId, "file", JSON.stringify({ file_key: fileKey }));
  }
  /** Upload an image (im.v1.image.create) and post it as an image message. */
  async sendImage(chatId, fileName, bytes) {
    this.logger?.debug(`transport sendImage -> ${chatId}: ${fileName} (${bytes.byteLength} bytes)`);
    await this.uploadImage(chatId, Buffer.from(bytes));
  }
  /** Stream a filesystem image without buffering it in the DSH process. */
  async sendImagePath(chatId, fileName, path) {
    this.logger?.debug(`transport sendImagePath -> ${chatId}: ${fileName}`);
    await this.uploadImage(chatId, createReadStream(path));
  }
  async uploadImage(chatId, image) {
    const uploaded = await this.client.im.v1.image.create({
      data: { image_type: "message", image }
    });
    const imageKey = uploaded === null ? void 0 : uploaded.image_key;
    if (imageKey === void 0) {
      throw new FeishuApiError("im.v1.image.create", -1, "response carried no image_key");
    }
    await this.createMessage(chatId, "image", JSON.stringify({ image_key: imageKey }));
  }
  /** Add an emoji reaction to a message (two-stage ack). */
  async addReaction(messageId, emojiType) {
    this.logger?.debug(`transport addReaction ${messageId}: ${emojiType}`);
    const response = await this.client.im.v1.messageReaction.create({
      data: { reaction_type: { emoji_type: emojiType } },
      path: { message_id: messageId }
    });
    this.assertOk(response, "im.v1.message.reaction.create");
    return response.data?.reaction_id;
  }
  /** Remove a reaction previously added by this bot. */
  async removeReaction(messageId, reactionId) {
    this.logger?.debug(`transport removeReaction ${messageId}: ${reactionId}`);
    const response = await this.client.im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId }
    });
    this.assertOk(response, "im.v1.message.reaction.delete");
  }
  /** Send an interactive card; resolves with the created message id. */
  async sendCard(chatId, card) {
    const response = await this.createMessage(chatId, "interactive", JSON.stringify(card));
    const messageId = response.data?.message_id;
    if (messageId === void 0) {
      throw new FeishuApiError("im.v1.message.create", -1, "response carried no message_id");
    }
    this.logger?.debug(`transport sendCard -> ${chatId}: ${messageId} (${card.header?.title?.content ?? "(no title)"})`);
    return { messageId };
  }
  /** Update an already-sent card in place (silent: no unread notification). */
  async updateCard(messageId, card) {
    this.logger?.debug(`transport updateCard ${messageId}: ${card.header?.title?.content ?? "(no title)"}`);
    const response = await this.client.im.v1.message.patch({
      data: { content: JSON.stringify(card) },
      path: { message_id: messageId }
    });
    this.assertOk(response, "im.v1.message.patch");
  }
  /** Recall (delete) a previously sent message; never throws (fire-and-forget). */
  async deleteMessage(messageId) {
    this.logger?.debug(`transport deleteMessage ${messageId}`);
    try {
      await this.client.im.v1.message.delete({ path: { message_id: messageId } });
    } catch (error) {
      this.logger?.warn(`message recall failed for ${messageId}: ${String(error)}`);
    }
  }
  /**
   * Download an inbound image message's bytes (`im.v1.image.get`). The image
   * resource endpoint returns the raw raster bytes (not JSON); the declared
   * media type is derived from the message event. Throws on unknown/stale
   * keys or a missing `im:resource` scope.
   */
  /**
   * Download an inbound image message's bytes via the message-resource
   * endpoint (`/messages/{message_id}/resources/{image_key}?type=image`).
   * User-sent images are only reachable here — `im.v1.image.get` can only
   * fetch bot-uploaded images. Routed through the raw client request (not
   * the generated `messageResource.get`, which sends `{}` as a GET body and
   * trips gateway 411s — botmux lesson).
   * @param messageId - the owning message's id.
   * @param key - the normalized `image_key`.
   */
  async downloadImage(messageId, key) {
    this.logger?.debug(`transport downloadImage ${key} (message ${messageId})`);
    const bytes = await this.downloadMessageResource(messageId, key);
    return { data: bytes, mediaType: "image/png" };
  }
  /**
   * Stream an inbound file message's body via the message-resource endpoint
   * (`/messages/{message_id}/resources/{file_key}?type=file`).
   * User-sent files are only reachable here — `im.v1.file.get` can only
   * fetch bot-uploaded files. Streamed (not buffered) because the resource
   * API serves files up to ~100 MB — the caller pipes the body straight to
   * disk (botmux lesson). The leading bytes are returned separately for type
   * sniffing and pushed back into the stream, so the caller can sniff the
   * extension and still consume the full body.
   * @param messageId - the owning message's id.
   * @param key - the normalized `file_key`.
   */
  async downloadFile(messageId, key) {
    this.logger?.debug(`transport downloadFile ${key} (message ${messageId})`);
    const response = await this.client.request({
      method: "GET",
      url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`,
      params: { type: "file" },
      responseType: "stream",
      $return_headers: true
    });
    const stream = response?.data;
    if (stream === void 0) {
      throw new FeishuApiError("im.v1.messageResource.get (file)", -1, "response carried no resource bytes");
    }
    const contentType = response?.headers?.["content-type"] ?? "";
    if (contentType.includes("application/json")) {
      const text = await collectStream(stream);
      const envelope = JSON.parse(text);
      const code = envelope?.code ?? -1;
      if (code !== 0) {
        throw new FeishuApiError("im.v1.messageResource.get (file)", code, envelope?.msg ?? "unknown error");
      }
    }
    const { stream: relay, head } = await relayHead(stream, 16);
    return { stream: relay, head };
  }
  /**
   * GET one image message resource (`im.v1.messageResource.get`) as bytes.
   *
   * `$return_headers` makes the SDK surface the raw body plus its headers
   * (the SDK's own generated download code does the same). The response
   * interceptor unwraps `resp.data`, so with `responseType: 'arraybuffer'`
   * the body IS the bytes — there is no `{file: ...}` envelope to read.
   * A JSON error envelope (e.g. 403 on a withdrawn message) is detected
   * via the content type and surfaced as a {@link FeishuApiError}, never
   * injected as image bytes.
   */
  async downloadMessageResource(messageId, key) {
    const response = await this.client.request({
      method: "GET",
      url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`,
      params: { type: "image" },
      responseType: "arraybuffer",
      $return_headers: true
    });
    const bytes = response?.data;
    if (bytes === void 0 || bytes.byteLength === 0) {
      throw new FeishuApiError("im.v1.messageResource.get (image)", -1, "response carried no resource bytes");
    }
    const contentType = response?.headers?.["content-type"] ?? "";
    if (contentType.includes("application/json")) {
      const envelope = JSON.parse(new TextDecoder().decode(bytes));
      const code = envelope?.code ?? -1;
      if (code !== 0) {
        throw new FeishuApiError("im.v1.messageResource.get (image)", code, envelope?.msg ?? "unknown error");
      }
    }
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }
  /** Create a message in a chat; assert the API succeeded. */
  async createMessage(chatId, msgType, content) {
    const replyTarget = this.replyTargets.get(chatId);
    if (replyTarget !== void 0) {
      const response2 = await this.client.im.v1.message.reply({
        data: {
          msg_type: msgType,
          content,
          reply_in_thread: replyTarget.replyInThread
        },
        path: { message_id: replyTarget.messageId }
      });
      this.assertOk(response2, "im.v1.message.reply");
      return response2;
    }
    const response = await this.client.im.v1.message.create({
      data: { receive_id: chatId, msg_type: msgType, content },
      params: { receive_id_type: "chat_id" }
    });
    this.assertOk(response, "im.v1.message.create");
    return response;
  }
  assertOk(response, operation) {
    const code = response.code ?? -1;
    if (code !== 0) {
      throw new FeishuApiError(operation, code, response.msg ?? "unknown error");
    }
  }
};
function createLarkTransport(credentials, logger, proxyUrl) {
  return new LarkTransport({
    credentials,
    ...logger === void 0 ? {} : { logger },
    proxyUrl
  });
}
async function relayHead(stream, size) {
  const relay = new PassThrough();
  const headChunks = [];
  let headTotal = 0;
  let resolveHead;
  const headReady = new Promise((resolve5) => {
    resolveHead = resolve5;
  });
  stream.on("data", (chunk) => {
    if (headTotal < size) {
      const want = size - headTotal;
      headChunks.push(chunk.length > want ? chunk.subarray(0, want) : chunk);
      headTotal += Math.min(chunk.length, want);
      if (headTotal >= size)
        resolveHead();
    }
    relay.write(chunk);
  });
  stream.on("end", () => {
    resolveHead();
    relay.end();
  });
  stream.on("error", (error) => {
    resolveHead();
    relay.destroy(error);
  });
  if (size <= 0)
    resolveHead();
  await headReady;
  return { stream: relay, head: new Uint8Array(Buffer.concat(headChunks)) };
}
function concatBytes(chunks) {
  let length = 0;
  for (const chunk of chunks)
    length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return new TextDecoder().decode(concatBytes(chunks));
}

// src/plugin.js
var name = "feishu";
var Config = z.object({
  appId: z.string().required(false),
  appSecret: z.string().role("secret").required(false),
  proxyUrl: z.string().required(false),
  defaultCwd: z.string().required(false),
  dataDir: z.string().required(false),
  provider: z.string().required(false),
  model: z.string().required(false),
  agentPreset: z.string().required(false),
  cardThrottleMs: z.natural().min(1).required(false),
  interactionTimeoutMs: z.natural().min(1e3).required(false),
  apiKeyEnv: z.string().required(false),
  groupMentionMode: z.union([z.const("always"), z.const("never"), z.const("ambient"), z.const("topic")]).required(false),
  allowedChats: z.array(z.string()).required(false),
  allowedUsers: z.array(z.string()).required(false),
  allowLogExport: z.boolean().required(false),
  logMaxBytes: z.natural().min(1024).required(false),
  logMaxFiles: z.natural().min(1).required(false),
  maxQueuedTurns: z.natural().min(1).required(false),
  maxPendingAttachments: z.natural().min(1).required(false),
  unknownCommand: z.union([z.const("error"), z.const("passthrough")]).required(false),
  repoRoots: z.array(z.string()).required(false),
  requireWorkingDir: z.boolean().required(false),
  sessionVisibility: z.union([z.const("all"), z.const("workspace"), z.const("chat")]).required(false),
  locale: z.union([z.const("en-US"), z.const("zh-CN")]).required(false),
  reactions: z.object({
    received: z.string().required(false),
    done: z.string().required(false),
    error: z.string().required(false),
    stopped: z.string().required(false)
  }).required(false)
});
function resolveCredentials(config) {
  const appId = config.appId ?? process.env.FEISHU_APP_ID;
  const appSecret = config.appSecret ?? process.env.FEISHU_APP_SECRET;
  if (appId === void 0 || appSecret === void 0)
    return void 0;
  return { appId, appSecret };
}
function dshHome() {
  return process.env.DSH_HOME ?? join5(homedir(), ".dsh");
}
function defaultDataDir() {
  return join5(dshHome(), "feishu");
}
function resolveAllowedUsers(config) {
  if (config.allowedUsers !== void 0 && config.allowedUsers.length > 0) {
    return config.allowedUsers;
  }
  const env = process.env.FEISHU_ALLOWED_USERS;
  if (env === void 0 || env.trim() === "")
    return void 0;
  return env.split(",").map((id) => id.trim()).filter((id) => id !== "");
}
function resolveAllowedChats(config) {
  if (config.allowedChats !== void 0 && config.allowedChats.length > 0) {
    return config.allowedChats;
  }
  const env = process.env.FEISHU_ALLOWED_CHATS;
  if (env === void 0 || env.trim() === "")
    return void 0;
  return env.split(",").map((id) => id.trim()).filter((id) => id !== "");
}
function resolveGroupMentionMode(config) {
  if (config.groupMentionMode !== void 0)
    return config.groupMentionMode;
  const env = process.env.FEISHU_GROUP_MENTION_MODE;
  if (env === "always" || env === "never" || env === "ambient" || env === "topic")
    return env;
  return void 0;
}
function resolveUnknownCommand(config) {
  if (config.unknownCommand !== void 0)
    return config.unknownCommand;
  const env = process.env.FEISHU_UNKNOWN_COMMAND;
  if (env === "error" || env === "passthrough")
    return env;
  return void 0;
}
function defaultTransportFactory(dataDir) {
  if (process.env.FEISHU_TRANSPORT === "memory") {
    const dir = process.env.FEISHU_MEMORY_DIR ?? join5(dataDir, "memory");
    const mockStats = parseMockChatStats();
    return (_credentials, _logger) => createMemoryTransport({
      dir,
      // Mention-gate integration tests inject the bot's open id; absent,
      // group messages without an @-mention are ignored (the gate).
      ...process.env.FEISHU_MOCK_BOT_OPEN_ID !== void 0 ? { botOpenId: process.env.FEISHU_MOCK_BOT_OPEN_ID } : {},
      // Solo-group relaxation tests inject member counts ('2u,1b').
      ...mockStats !== void 0 ? { chatStats: mockStats } : {},
      // Inbound-attachment integration tests seed download bytes from
      // FEISHU_MEMORY_ATTACHMENTS: `<key>.bin` holds the bytes, and an
      // optional `<key>.mediaType` file declares the media type.
      ...process.env.FEISHU_MEMORY_ATTACHMENTS !== void 0 ? { attachments: loadMemoryAttachments(process.env.FEISHU_MEMORY_ATTACHMENTS) } : {}
    });
  }
  return (credentials, logger, proxyUrl) => createLarkTransport(credentials, logger, proxyUrl);
}
function loadMemoryAttachments(dir) {
  const map = /* @__PURE__ */ new Map();
  let files;
  try {
    files = readdirSync2(dir);
  } catch {
    return map;
  }
  for (const file of files) {
    if (!file.endsWith(".bin"))
      continue;
    const key = file.slice(0, -".bin".length);
    const data = new Uint8Array(readFileSync5(join5(dir, file)));
    let mediaType;
    try {
      mediaType = readFileSync5(join5(dir, `${key}.mediaType`), "utf8").trim();
    } catch {
    }
    map.set(key, mediaType === void 0 ? { data } : { data, mediaType });
  }
  return map;
}
function parseMockChatStats() {
  const env = process.env.FEISHU_MOCK_CHAT_STATS;
  if (env === void 0)
    return void 0;
  const users = /(\d+)u/.exec(env)?.[1];
  const bots = /(\d+)b/.exec(env)?.[1];
  if (users === void 0 || bots === void 0)
    return void 0;
  return { userCount: Number(users), botCount: Number(bots) };
}
async function apply(ctx, config, deps = {}) {
  ctx.logger.exporter(consoleExporter(logFilePath(config.dataDir ?? defaultDataDir()), {
    loggerName: name,
    maxBytes: config.logMaxBytes,
    maxFiles: config.logMaxFiles
  }));
  const logger = ctx.logger;
  const locale = resolveLocale(config);
  const translate = createTranslator(locale);
  setActiveLocale(locale);
  logger.debug(`[feishu] locale=${locale}`);
  const credentials = resolveCredentials(config);
  if (credentials === void 0) {
    const logSetupHint = () => logger.debug(
      "[feishu] starting in not-configured mode: set FEISHU_APP_ID / FEISHU_APP_SECRET or the appId/appSecret config keys"
    );
    const ready = ctx.get("appReady");
    if (ready === void 0) logSetupHint();
    else ctx.effect(() => ready.onReady(logSetupHint), "feishu: startup setup hint");
    registerStatusCommand(ctx, () => ({
      kind: "error",
      text: translate("config.credentialsMissing")
    }));
    return;
  }
  ctx.logger.info(`[feishu] starting surface for app ${credentials.appId}`);
  const proxyUrl = resolveFeishuProxyUrl(config);
  const dataDir = config.dataDir ?? defaultDataDir();
  const sessionMap = new SessionMap(join5(dataDir, "session-map.json"), void 0, logger);
  await sessionMap.load();
  const surfaceState = new SurfaceStateStore(join5(dataDir, "surface-state.json"), logger);
  logger.debug(`[feishu] dataDir=${dataDir}`);
  const allowedUsers = resolveAllowedUsers(config);
  const allowedChats = resolveAllowedChats(config);
  const groupMentionMode = resolveGroupMentionMode(config);
  const unknownCommand = resolveUnknownCommand(config);
  logger.debug(`[feishu] routing: allowedChats=${allowedChats !== void 0 && allowedChats.length > 0 ? allowedChats.join(",") : "(all)"} allowedUsers=${allowedUsers !== void 0 && allowedUsers.length > 0 ? allowedUsers.length : "(all)"} groupMentionMode=${groupMentionMode ?? "always"} unknownCommand=${unknownCommand ?? "reply"}`);
  const transportFactory = deps.createTransport ?? defaultTransportFactory(dataDir);
  const transport = transportFactory(credentials, logger, proxyUrl);
  const cards = new StreamingCardManager(transport, {
    throttleMs: config.cardThrottleMs ?? 400,
    logger
  });
  const agentStore = {
    get: (sessionId) => ctx.get("agents")?.get(sessionId),
    presetFor: (sessionId) => storedAgentPreset(ctx, sessionId, logger),
    resume: async (sessionId) => {
      const agents = ctx.get("agents");
      if (agents === void 0) {
        throw new Error("agents service unavailable; cannot resume a session");
      }
      const resolved = resolveAgentOptions(ctx, config);
      const storedPreset = await storedAgentPreset(ctx, sessionId, logger);
      const composition = await resolveAgentComposition(ctx, storedPreset ?? config.agentPreset);
      logger.debug(`[feishu] agent options resume session=${String(sessionId)} provider=${resolved?.provider ?? "(none)"} model=${resolved?.model ?? "(none)"} preset=${composition.agentPreset ?? "(none)"}`);
      const { agent } = await agents.resume({
        resumeSessionId: sessionId,
        ...resolved !== void 0 ? { agentOptions: resolved } : {},
        ...composition.setup !== void 0 ? { setup: composition.setup } : {}
      });
      return agent;
    },
    create: async (sessionId, cwd, requestedPreset) => {
      const agents = ctx.get("agents");
      if (agents === void 0) {
        throw new Error("agents service unavailable; cannot create a session");
      }
      const resolved = resolveAgentOptions(ctx, config);
      const composition = await resolveAgentComposition(ctx, requestedPreset ?? config.agentPreset);
      logger.debug(`[feishu] agent options create session=${String(sessionId)} provider=${resolved?.provider ?? "(none)"} model=${resolved?.model ?? "(none)"} preset=${composition.agentPreset ?? "(none)"}`);
      const { agent } = await agents.create({
        sessionId,
        meta: {
          cwd,
          ...composition.agentPreset !== void 0 ? { agentPreset: composition.agentPreset } : {}
        },
        ...resolved !== void 0 ? { agentOptions: resolved } : {},
        ...composition.setup !== void 0 ? { setup: composition.setup } : {}
      });
      const registry = ctx.get("workspaceRegistry");
      if (registry !== void 0) {
        try {
          const workspace = await registry.create(cwd, basename5(cwd));
          await workspace.attachSession(sessionId);
        } catch (error) {
          logger.warn(`[feishu] attach session ${String(sessionId)} to workspace failed: ${String(error)}`);
        }
      }
      return agent;
    }
  };
  const bridge = new Bridge({
    transport,
    sessionMap,
    agentStore,
    onSessionEvent: (listener) => ctx.on("session/event", (session, event) => {
      listener(session.id, event);
    }),
    // Live model output is an agent-scoped publication since dsh 0.1.5 (the
    // in-flight stream left the session event log): `agent/assistant-stream`
    // carries one `{agent, frame}` payload, and the agent's live session id
    // is what the surface maps back to a chat.
    onAssistantStream: (listener) => ctx.on("agent/assistant-stream", (payload) => {
      listener(payload.agent.session.id, payload.frame);
    }),
    cards,
    defaultCwd: config.defaultCwd ?? process.cwd(),
    ...config.agentPreset !== void 0 ? { defaultAgentPreset: config.agentPreset } : {},
    dataDir,
    surfaceState,
    logger,
    appId: credentials.appId,
    transportMode: process.env.FEISHU_TRANSPORT === "memory" ? "memory" : "lark",
    ...groupMentionMode !== void 0 ? { groupMentionMode } : {},
    ...allowedChats !== void 0 ? { allowedChats } : {},
    ...allowedUsers !== void 0 ? { allowedUsers } : {},
    ...unknownCommand !== void 0 ? { unknownCommand } : {},
    ...config.repoRoots !== void 0 ? { repoRoots: config.repoRoots } : {},
    ...config.requireWorkingDir !== void 0 ? { requireWorkingDir: config.requireWorkingDir } : {},
    ...config.sessionVisibility !== void 0 ? { sessionVisibility: config.sessionVisibility } : {},
    ...config.reactions !== void 0 ? { reactions: config.reactions } : {},
    ...config.interactionTimeoutMs !== void 0 ? { interactionTimeoutMs: config.interactionTimeoutMs } : {},
    ...config.maxQueuedTurns !== void 0 ? { maxQueuedTurns: config.maxQueuedTurns } : {},
    ...config.maxPendingAttachments !== void 0 ? { maxPendingAttachments: config.maxPendingAttachments } : {},
    logExportEnabled: config.allowLogExport === true || allowedChats !== void 0 && allowedChats.length > 0 || allowedUsers !== void 0 && allowedUsers.length > 0,
    executeCommand: (agent, line) => executeDshCommand(ctx, agent, line),
    listSessions: (options) => listSessions(ctx, options),
    listSchedules: async (sessionId) => {
      const schedule = ctx.get("schedule");
      if (schedule === void 0)
        throw new Error("schedule service unavailable");
      return schedule.list({ sessionId });
    },
    selectModel: async (sessionId, selection) => {
      const controller = ctx.get("sessionController");
      if (controller === void 0 || typeof controller.selectModel !== "function")
        throw new Error("sessionController service unavailable");
      const result = await controller.selectModel({ sessionId, ...selection });
      return result.selected;
    },
    readSession: (sessionId) => {
      const sessionQuery = ctx.get("sessionQuery");
      if (sessionQuery === void 0) {
        throw new Error("sessionQuery service unavailable");
      }
      return sessionQuery.readSession(sessionId);
    },
    forkSession: async (sessionId) => {
      const controller = ctx.get("sessionController");
      if (controller === void 0 || typeof controller.fork !== "function") {
        throw new Error("sessionController service unavailable");
      }
      const result = await controller.fork({ sessionId });
      return String(result.sessionId);
    },
    // Host session-management seam (dsh web parity for rename/archive). The
    // Session rename/archive seams: `sessionTitle` is mounted by dsh-base;
    // `workspaceRegistry` comes from this bundle's storage×3 + workspace
    // rows. Absent, the session detail view hides those actions.
    getSessionTitle: () => ctx.get("sessionTitle"),
    // workspaceRegistry initializes asynchronously after apply, so it is
    // resolved lazily at use time — a startup snapshot would be permanently
    // undefined. Absent, the session detail view hides archive actions.
    getWorkspaceRegistry: () => {
      const registry = ctx.get("workspaceRegistry");
      return registry === void 0 ? void 0 : registry;
    },
    // Inbound-file seam: persist one downloaded file under the chat's
    // working directory at `.dsh_feishu/attachments/<appId>/<chatId>/<name>.<ext>`
    // (hidden subdirectory; bucketed per app + chat so the WeChat-style
    // `(1)`/`(2)` dedupe actually fires when the SAME chat re-sends a file
    // with the same name — a per-message bucket would never collide and
    // dedupe would be dead code). The name is the user's original
    // `file_name` when present (sanitized), falling back to the resource
    // key. Files are kept permanently.
    saveInboundFile: async ({ chatId, appId, attachment, stream, extension }) => {
      const cwd = sessionMap.cwdFor(chatId) ?? config.defaultCwd ?? process.cwd();
      const safeAppId = appId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const safeChatId = chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const dir = join5(cwd, ".dsh_feishu", "attachments", safeAppId, safeChatId);
      mkdirSync3(dir, { recursive: true });
      const { fileName, path } = reserveAttachmentFile(dir, attachment.name, attachment.key, extension);
      try {
        await pipeline(stream, createWriteStream(path, { flags: "w" }));
      } catch (error) {
        rmSync3(path, { force: true });
        throw error;
      }
      let fileAttachment;
      if (attachment.kind !== "image") {
        const attachments = ctx.get("attachments");
        if (attachments !== void 0) {
          try {
            fileAttachment = await attachments.saveFileStream({
              data: createReadStream2(path),
              name: fileName
            });
          } catch (error) {
            logger.warn(`[feishu] native file admission failed for ${path}, keeping workspace fallback: ${String(error)}`);
          }
        }
      }
      return { path, ...fileAttachment === void 0 ? {} : { fileAttachment } };
    },
    saveInboundImage: async (input) => {
      const attachments = ctx.get("attachments");
      if (attachments === void 0)
        throw new Error("attachments service unavailable");
      return attachments.saveImage(input);
    },
    // Feature-detect the two stateful web-command services (both mounted by
    // dsh-base); absent, the /permission and /plan wrappers degrade.
    getPermissionPresets: () => ctx.get("permissionPresets"),
    getPlanMode: () => ctx.get("planMode"),
    getAgentDefaultModel: () => ctx.get("agentDefaultModel"),
    getLlm: () => ctx.get("llm"),
    getAgentPresets: () => ctx.get("agentPresets")
  });
  logger.debug(`[feishu] host services: sessionTitle=${ctx.get("sessionTitle") !== void 0} workspaceRegistry=${ctx.get("workspaceRegistry") !== void 0} permissionPresets=${ctx.get("permissionPresets") !== void 0} planMode=${ctx.get("planMode") !== void 0} agentDefaultModel=${ctx.get("agentDefaultModel") !== void 0} llm=${ctx.get("llm") !== void 0} agentPresets=${ctx.get("agentPresets") !== void 0} attachments=${ctx.get("attachments") !== void 0}`);
  ctx.on("approval/request", (request, next) => {
    if (feishuChatForRequest(sessionMap, request) === void 0)
      return next();
    return bridge.handleApprovalRequest(request);
  }, { prepend: true });
  ctx.on("user-questions/request", (request, next) => {
    if (feishuChatForRequest(sessionMap, request) === void 0)
      return next();
    return bridge.askQuestions(request);
  }, { prepend: true });
  let disposed = false;
  ctx.effect(() => async () => {
    disposed = true;
    await bridge.dispose();
    await Promise.all([
      sessionMap.persist(),
      transport.stop().catch((error) => {
        ctx.logger.warn(`[feishu] bridge stop failed: ${String(error)}`);
      })
    ]);
  });
  const disposeSendFile = registerSendFileTool(ctx, {
    transport,
    sessionMap,
    appId: credentials.appId,
    logger,
    recentChatIds: () => [...bridge.chatActivity.keys()].reverse()
  });
  if (disposeSendFile !== void 0) {
    ctx.effect(() => () => disposeSendFile());
  }
  const disposeSendMessage = registerFeishuMessageTool(ctx, {
    transport,
    sessionMap,
    logger,
    recentChatIds: () => [...bridge.chatActivity.keys()].reverse()
  });
  if (disposeSendMessage !== void 0) {
    ctx.effect(() => () => disposeSendMessage());
  }
  promoteAmbientApiKey(ctx, config);
  void transport.start().then(async () => {
    if (disposed) {
      await transport.stop();
      return;
    }
    await bridge.recoverPendingState();
    ctx.logger.info("[feishu] bridge ready");
  }).catch((error) => ctx.logger.error(`[feishu] bridge start failed: ${String(error)}`));
}
function promoteAmbientApiKey(ctx, config) {
  const envName = config.apiKeyEnv ?? "DEEPSEEK_API_KEY";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
    ctx.logger.warn(`[feishu] apiKeyEnv ${JSON.stringify(envName)} is not a valid credential reference`);
    return;
  }
  const ambient = process.env[envName];
  const credentials = ctx.get("credentials");
  if (ambient === void 0 || ambient === "" || credentials === void 0)
    return;
  void (async () => {
    try {
      if (await credentials.resolve(envName) === void 0) {
        await credentials.set(envName, ambient);
        ctx.logger.info(`[feishu] stored ${envName} into the dsh credentials seam`);
      }
    } catch (error) {
      ctx.logger.warn(`[feishu] could not store ${envName} into the credentials seam: ${String(error)}`);
    }
  })();
}
function resolveAgentOptions(ctx, config) {
  const selection = ctx.get("agentDefaultModel")?.currentSelection();
  const provider = config.provider ?? selection?.provider;
  const model = config.model ?? selection?.model;
  if (provider === void 0 && model === void 0)
    return void 0;
  return {
    ...provider !== void 0 ? { provider } : {},
    ...model !== void 0 ? { model } : {}
  };
}
async function executeDshCommand(ctx, agent, line) {
  const commands = ctx.get("commands");
  if (commands === void 0)
    return void 0;
  try {
    const execution = await commands.execute(agent, line, [], new AbortController().signal);
    if (execution === void 0)
      return void 0;
    return execution.result.kind === "success" ? { kind: "success", text: execution.result.text ?? "" } : { kind: "error", text: execution.result.text };
  } catch (error) {
    ctx.logger.warn(`[feishu] dsh command ${line} failed: ${String(error)}`);
    return void 0;
  }
}
function registerStatusCommand(ctx, status) {
  const commands = ctx.get("commands");
  if (commands === void 0) {
    ctx.logger.debug("[feishu] commands service unavailable; slash commands disabled");
    return;
  }
  commands.register({
    name: "feishu-status",
    description: "Show the dsh-feishu bridge status",
    handler: () => status()
  });
}

// src/plugin-runtime.ts
var runtimeConfigSchema = Config;
var mountRuntimeSurface = apply;

// src/setup-admin.ts
import { randomUUID as randomUUID4 } from "node:crypto";
import { toDataURL } from "qrcode";

// src/setup/cookies.js
function splitSetCookieHeader(header) {
  if (!header)
    return [];
  const parts = [];
  let start = 0;
  let inExpires = false;
  for (let i = 0; i < header.length; i += 1) {
    const slice = header.slice(Math.max(0, i - 8), i + 1).toLowerCase();
    if (slice.endsWith("expires="))
      inExpires = true;
    if (inExpires && header[i] === ";")
      inExpires = false;
    if (!inExpires && header[i] === ",") {
      parts.push(header.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(header.slice(start).trim());
  return parts.filter(Boolean);
}
function parseSetCookie(responseUrl, header) {
  const url = new URL(responseUrl);
  const parts = header.split(";").map((part) => part.trim()).filter(Boolean);
  const first = parts.shift();
  if (!first)
    return null;
  const eq = first.indexOf("=");
  if (eq <= 0)
    return null;
  const cookie = {
    name: first.slice(0, eq),
    value: first.slice(eq + 1),
    domain: url.hostname,
    path: "/",
    secure: false,
    httpOnly: false,
    hostOnly: true
  };
  for (const part of parts) {
    const partEq = part.indexOf("=");
    const key = (partEq >= 0 ? part.slice(0, partEq) : part).trim().toLowerCase();
    const value = partEq >= 0 ? part.slice(partEq + 1).trim() : "";
    if (key === "domain" && value) {
      cookie.domain = value.toLowerCase();
      cookie.hostOnly = false;
    } else if (key === "path" && value) {
      cookie.path = value;
    } else if (key === "secure") {
      cookie.secure = true;
    } else if (key === "httponly") {
      cookie.httpOnly = true;
    } else if (key === "expires" && value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed))
        cookie.expiresAt = parsed;
    } else if (key === "max-age" && value) {
      const seconds = Number(value);
      if (Number.isFinite(seconds))
        cookie.expiresAt = Date.now() + seconds * 1e3;
    } else if (key === "samesite" && value) {
      cookie.sameSite = value;
    }
  }
  return cookie;
}
function pruneExpiredCookies(cookies) {
  const now = Date.now();
  return cookies.filter((cookie) => cookie.expiresAt === void 0 || cookie.expiresAt > now);
}
function domainMatches(hostname, cookie) {
  const host = hostname.toLowerCase();
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  if (cookie.hostOnly)
    return host === domain;
  return host === domain || host.endsWith(`.${domain}`);
}
function pathMatches(requestPath, cookiePath) {
  if (requestPath === cookiePath)
    return true;
  if (!requestPath.startsWith(cookiePath))
    return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}
function getCookieHeader(cookies, requestUrl) {
  const url = new URL(requestUrl);
  return pruneExpiredCookies(cookies).filter((cookie) => {
    if (cookie.secure && url.protocol !== "https:")
      return false;
    if (!domainMatches(url.hostname, cookie))
      return false;
    return pathMatches(url.pathname || "/", cookie.path || "/");
  }).sort((a, b) => b.path.length - a.path.length).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}
var DEFAULT_BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
var MutableCookieJar = class {
  cookies;
  constructor(cookies = []) {
    this.cookies = pruneExpiredCookies(cookies);
  }
  /** Snapshot of the jar for persistence. */
  toJSON() {
    this.cookies = pruneExpiredCookies(this.cookies);
    return this.cookies.map((cookie) => ({ ...cookie }));
  }
  /** GET a URL and return its final text. */
  async fetchText(fetcher, url) {
    const result = await this.fetchRaw(fetcher, url, { method: "GET" });
    return await result.response.text();
  }
  /** GET a URL and return its final text plus the final URL (post-redirects). */
  async fetchTextWithUrl(fetcher, url) {
    const result = await this.fetchRaw(fetcher, url, { method: "GET" });
    return { text: await result.response.text(), finalUrl: result.finalUrl };
  }
  /**
   * Fetch one URL, following redirects manually while accumulating cookies.
   * @param fetcher - injectable fetch (defaults are passed by the caller).
   * @param url - request URL.
   * @param init - request options; `redirect` is forced to `manual`.
   * @param maxHops - redirect cap (default 10).
   */
  async fetchRaw(fetcher, url, init = {}, maxHops = 10) {
    let current = url;
    let referer;
    for (let hop = 0; hop <= maxHops; hop += 1) {
      const headers = new Headers(init.headers);
      const cookieHeader = getCookieHeader(this.cookies, current);
      if (cookieHeader)
        headers.set("cookie", cookieHeader);
      headers.set("user-agent", headers.get("user-agent") ?? DEFAULT_BROWSER_USER_AGENT);
      if (referer && !headers.has("referer"))
        headers.set("referer", referer);
      const response = await fetcher(current, { ...init, headers, redirect: "manual" });
      this.loadFromResponse(current, response.headers);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location)
          return { response, finalUrl: current };
        referer = current;
        current = new URL(location, current).toString();
        continue;
      }
      return { response, finalUrl: current };
    }
    throw new Error("Too many redirects while accessing the Feishu Open Platform");
  }
  loadFromResponse(responseUrl, headers) {
    const rawSetCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : splitSetCookieHeader(headers.get("set-cookie"));
    for (const raw of rawSetCookies) {
      const cookie = parseSetCookie(responseUrl, raw);
      if (!cookie)
        continue;
      const idx = this.cookies.findIndex((item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path);
      if (cookie.expiresAt !== void 0 && cookie.expiresAt <= Date.now()) {
        if (idx >= 0)
          this.cookies.splice(idx, 1);
        continue;
      }
      if (idx >= 0)
        this.cookies[idx] = cookie;
      else
        this.cookies.push(cookie);
    }
    this.cookies = pruneExpiredCookies(this.cookies);
  }
};

// src/setup/session.js
import { chmodSync, existsSync as existsSync6, mkdirSync as mkdirSync4, readFileSync as readFileSync6, renameSync as renameSync2, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { basename as basename6, dirname as dirname3, join as join6 } from "node:path";
function feishuSessionFilePath(env = process.env) {
  const override = env.DSH_FEISHU_SESSION;
  if (override && override !== "")
    return override;
  return join6(homedir2(), ".dsh-feishu", "feishu-session.json");
}
function readStoredCookiesFromSessionFile(filePath) {
  if (!existsSync6(filePath))
    return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync6(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const cookies = parsed.cookies;
  if (!Array.isArray(cookies))
    return null;
  return pruneExpiredCookies(cookies.filter(isStoredCookieRecord).map((cookie) => ({ ...cookie })));
}
function writeStoredCookiesToSessionFile(filePath, cookies) {
  const dir = dirname3(filePath);
  mkdirSync4(dir, { recursive: true });
  try {
    chmodSync(dir, 448);
  } catch {
  }
  const tmpPath = join6(dir, `.${basename6(filePath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync3(tmpPath, JSON.stringify({ cookies: pruneExpiredCookies(cookies) }, null, 2), {
      encoding: "utf8",
      mode: 384
    });
    renameSync2(tmpPath, filePath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
  }
  try {
    chmodSync(filePath, 384);
  } catch {
  }
}
function extractOpenPlatformCsrfToken(html) {
  const match = html.match(/\bwindow\.csrfToken\s*=\s*(['"])([^'"]+)\1/) ?? html.match(/\bcsrfToken\s*:\s*(['"])([^'"]+)\1/);
  return match?.[2] ?? null;
}
function extractBalancedJsonObject(input, start) {
  if (input[start] !== "{")
    return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < input.length; i += 1) {
    const char = input[i];
    if (inString) {
      if (escaped)
        escaped = false;
      else if (char === "\\")
        escaped = true;
      else if (char === '"')
        inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{")
      depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0)
        return input.slice(start, i + 1);
    }
  }
  return null;
}
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString2(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value)
      return value;
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
  }
  return void 0;
}
function extractOpenPlatformSessionIdentity(html) {
  const marker = /\bwindow\.user\s*=\s*/g;
  const match = marker.exec(html);
  if (!match)
    return null;
  const start = match.index + match[0].length;
  const json = extractBalancedJsonObject(html, start);
  if (!json)
    return null;
  let user;
  try {
    user = asRecord(JSON.parse(json));
  } catch {
    return null;
  }
  const userId = pickString2(user, ["id", "userId", "user_id"]);
  const userName = pickString2(user, ["name", "userName", "user_name"]) ?? pickString2(asRecord(user.displayName), ["value"]);
  const tenantId = pickString2(user, ["tenantId", "tenant_id"]);
  const tenantName = pickString2(asRecord(user.tenantDisplayName), ["value"]) ?? pickString2(user, ["tenantName", "tenant_name"]);
  if (!userId || !userName || !tenantId || !tenantName)
    return null;
  const email = pickString2(user, ["email"]);
  return { userId, userName, ...email ? { email } : {}, tenantId, tenantName };
}
function isStoredCookieRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const cookie = value;
  return typeof cookie.name === "string" && typeof cookie.value === "string" && typeof cookie.domain === "string" && typeof cookie.path === "string" && typeof cookie.secure === "boolean" && typeof cookie.httpOnly === "boolean" && typeof cookie.hostOnly === "boolean";
}

// src/setup/client.js
var OpenPlatformApiError = class extends Error {
  payload;
  status;
  constructor(message, payload, status) {
    super(message);
    this.payload = payload;
    this.status = status;
  }
};
function summarizeOpenPlatformPayload(payload) {
  if (!payload || typeof payload !== "object")
    return String(payload);
  const record = payload;
  const summary = {};
  for (const key of ["code", "msg", "message", "error", "error_msg"]) {
    if (record[key] !== void 0)
      summary[key] = record[key];
  }
  return JSON.stringify(summary).slice(0, 500);
}
async function createOpenPlatformApiClient(cookies, options = {}) {
  const fetcher = options.fetchImpl ?? fetch;
  const session = new MutableCookieJar(cookies);
  let csrfToken = null;
  let apiOrigin = "https://open.feishu.cn";
  let referer = `${apiOrigin}/app`;
  let identity;
  try {
    const page = await session.fetchTextWithUrl(fetcher, `${apiOrigin}/app`);
    apiOrigin = new URL(page.finalUrl).origin;
    referer = page.finalUrl;
    csrfToken = extractOpenPlatformCsrfToken(page.text);
    identity = extractOpenPlatformSessionIdentity(page.text) ?? void 0;
  } catch (error) {
    return {
      ok: false,
      reason: "network",
      message: `Failed to load the Open Platform page: ${safeErrorMessage(error)}`
    };
  }
  if (!csrfToken) {
    return {
      ok: false,
      reason: "missing_csrf",
      message: "The Open Platform page did not return window.csrfToken; the Web session may be expired or not fully logged in"
    };
  }
  const request = async (path, body, contentType) => {
    const url = `${apiOrigin}${path}`;
    const { response } = await session.fetchRaw(fetcher, url, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        origin: apiOrigin,
        referer,
        "x-csrf-token": csrfToken,
        ...contentType ? { "content-type": contentType } : {}
      },
      ...body !== void 0 ? { body } : {}
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      throw new OpenPlatformApiError(`HTTP ${response.status} ${path}: ${summarizeOpenPlatformPayload(data)}`, data, response.status);
    }
    if (data && typeof data === "object" && typeof data.code === "number" && data.code !== 0) {
      throw new OpenPlatformApiError(`code=${data.code} msg=${data.msg ?? data.message ?? ""}`, data, response.status);
    }
    return data;
  };
  const postJson = async (path, body) => request(path, body === void 0 ? void 0 : JSON.stringify(body), body === void 0 ? void 0 : "application/json");
  const postForm = async (path, body) => request(path, body);
  return {
    ok: true,
    client: { apiOrigin, postJson, postForm },
    ...identity !== void 0 ? { identity } : {}
  };
}
function openPlatformOwnerAccessDenied(error) {
  if (!(error instanceof OpenPlatformApiError))
    return false;
  const payload = error.payload;
  return error.status === 403 && payload?.code === 10003;
}
function safeErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[A-Za-z0-9_=-]{24,}/g, "***");
}

// src/setup/feishu-manifest.json
var feishu_manifest_default = {
  appEvents: ["im.message.receive_v1"],
  cardCallbacks: ["card.action.trigger"],
  longConnectionMode: 4,
  scopes: [
    "im:message",
    "im:message.group_at_msg:readonly",
    "im:message.group_msg",
    "im:message.group_msg.include_bot:read",
    "im:message:send_as_bot",
    "im:chat",
    "im:chat.members:read",
    "im:chat.members:write_only",
    "im:resource"
  ],
  defaultAppName: "DSH Agent (dsh-feishu)"
};

// src/setup/manifest.js
var LONG_CONNECTION_EVENT_MODE = feishu_manifest_default.longConnectionMode;
var APP_EVENTS = feishu_manifest_default.appEvents;
var CARD_CALLBACKS = feishu_manifest_default.cardCallbacks;
var SCOPES = feishu_manifest_default.scopes;
var DEFAULT_APP_NAME = feishu_manifest_default.defaultAppName;

// src/setup/payloads.js
var ONECLICK_APP_MANIFEST_TEMPLATE_ID = "developer_console";
function buildScopeUpdatePayload(appId, mapped) {
  return {
    clientId: appId,
    appScopeIDs: mapped.tenantScopeIds,
    userScopeIDs: mapped.userScopeIds,
    scopeIds: [],
    operation: "add",
    isDeveloperPanel: true
  };
}
function buildSafeSettingPayload(appId) {
  return { clientId: appId, redirectURL: [] };
}
function buildEventSubscriptionPayload(appId, eventMode, appEvents, userEvents = [], events = []) {
  return {
    clientId: appId,
    operation: "add",
    events,
    appEvents,
    userEvents,
    eventMode
  };
}
function buildCallbackSubscriptionPayload(appId, callbackMode, callbacks) {
  return {
    clientId: appId,
    operation: "add",
    callbacks,
    callbackMode
  };
}
function buildManifestTemplateCreatePayload(name3, description, avatar, cid) {
  return {
    appManifestTemplateID: ONECLICK_APP_MANIFEST_TEMPLATE_ID,
    createAppUserCustomField: {
      i18n: { zh_cn: { name: name3, description } },
      avatar,
      primaryLang: "zh_cn"
    },
    cid,
    HTTPHead: {}
  };
}
function buildAppVersionCreatePayload(appVersion, visibleSuggest) {
  return {
    appVersion,
    mobileDefaultAbility: "bot",
    pcDefaultAbility: "bot",
    changeLog: "Initial bot release.",
    visibleSuggest: {
      departments: [...visibleSuggest.departments],
      members: [...visibleSuggest.members],
      groups: [...visibleSuggest.groups],
      isAll: visibleSuggest.isAll
    },
    blackVisibleSuggest: {
      departments: [],
      members: [],
      groups: [],
      isAll: 0
    }
  };
}
function asRecord2(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString3(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value)
      return value;
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
  }
  return void 0;
}
function uniqueStrings(values) {
  return [
    ...new Set(values.filter((value) => typeof value === "string" && value !== ""))
  ];
}
function asVisibilityGroup(value) {
  const record = asRecord2(value);
  const stringArray = (key) => {
    const raw = record[key];
    return Array.isArray(raw) ? raw.filter((item) => typeof item === "string") : [];
  };
  const isAll = typeof record.isAll === "number" ? record.isAll : 0;
  return {
    departments: stringArray("departments"),
    members: stringArray("members"),
    groups: stringArray("groups"),
    isAll
  };
}
function parseOnlineVisibility(payload) {
  const data = asRecord2(asRecord2(payload).data);
  const visible = asVisibilityGroup(data.visibleSuggest ?? data.visible_suggest);
  const black = asVisibilityGroup(data.blackVisibleSuggest ?? data.black_visible_suggest);
  if (visible.departments.length === 0 && visible.members.length === 0 && visible.groups.length === 0 && !Object.hasOwn(data, "visibleSuggest") && !Object.hasOwn(data, "visible_suggest")) {
    throw new Error("visibility payload missing visibleSuggest");
  }
  return {
    visibleSuggest: visible,
    blackVisibleSuggest: black
  };
}
function extractEventIds(value) {
  if (!Array.isArray(value))
    return [];
  return uniqueStrings(value.map((item) => typeof item === "string" ? item : pickString3(asRecord2(item), ["id"])).filter((item) => item !== void 0));
}
function extractEventIdsFromDetails(value) {
  if (!Array.isArray(value))
    return [];
  return uniqueStrings(value.flatMap((group) => extractEventIds(asRecord2(group).items)));
}
function extractOpenPlatformEventState(payload) {
  const root = asRecord2(payload);
  const wrapped = asRecord2(root.data);
  const data = Object.keys(wrapped).length > 0 ? wrapped : root;
  const appEvents = uniqueStrings([
    ...extractEventIds(data.appEvents),
    ...extractEventIdsFromDetails(data.appEventDetails)
  ]);
  const userEvents = uniqueStrings([
    ...extractEventIds(data.userEvents),
    ...extractEventIdsFromDetails(data.userEventDetails)
  ]);
  const genericEvents = uniqueStrings([
    ...extractEventIds(data.events),
    ...extractEventIdsFromDetails(data.eventDetails)
  ]);
  const eventMode = typeof data.eventMode === "number" && Number.isFinite(data.eventMode) ? data.eventMode : void 0;
  return {
    ...eventMode !== void 0 ? { eventMode } : {},
    events: uniqueStrings([...genericEvents, ...appEvents, ...userEvents]),
    appEvents,
    userEvents
  };
}
function extractOpenPlatformCallbackState(payload) {
  const root = asRecord2(payload);
  const wrapped = asRecord2(root.data);
  const data = Object.keys(wrapped).length > 0 ? wrapped : root;
  const callbackMode = typeof data.callbackMode === "number" && Number.isFinite(data.callbackMode) ? data.callbackMode : void 0;
  return {
    ...callbackMode !== void 0 ? { callbackMode } : {},
    callbacks: extractEventIds(data.callbacks)
  };
}
function collectScopeEntries(value, bucket, out) {
  if (Array.isArray(value)) {
    for (const item of value)
      collectScopeEntries(item, bucket, out);
    return;
  }
  if (!value || typeof value !== "object")
    return;
  const record = value;
  const name3 = pickString3(record, ["scope_name", "scopeName", "name", "key", "scopeKey"]);
  const id = pickString3(record, ["id", "scope_id", "scopeId", "scopeID"]);
  if (name3 !== void 0 && id !== void 0)
    out.push({
      id,
      ...name3 !== void 0 ? { name: name3 } : {},
      ...bucket ? { bucket } : {}
    });
  for (const [key, child] of Object.entries(record)) {
    const nextBucket = /user/i.test(key) ? "user" : /app|client|tenant/i.test(key) ? "tenant" : bucket;
    if (child && typeof child === "object")
      collectScopeEntries(child, nextBucket, out);
  }
}
function extractOpenPlatformScopeEntries(payload) {
  const out = [];
  collectScopeEntries(payload, void 0, out);
  const seen = /* @__PURE__ */ new Set();
  return out.filter((entry) => {
    const key = `${entry.bucket ?? "any"}:${entry.id}`;
    if (seen.has(key))
      return false;
    seen.add(key);
    return true;
  });
}
function mapManifestScopesToOpenPlatformIds(scopes, catalog) {
  const tenant = scopes.filter((scope) => scope.startsWith("im:"));
  const user = scopes.filter((scope) => !scope.startsWith("im:"));
  const idsFor = (names, bucket) => names.map((name3) => {
    const entry = catalog.find((e) => e.name === name3 && e.bucket === bucket) ?? catalog.find((e) => e.name === name3 && e.bucket === void 0) ?? catalog.find((e) => e.name === name3);
    return entry?.id;
  }).filter((id) => id !== void 0);
  const tenantIds = idsFor(tenant, "tenant");
  const userIds = idsFor(user, "user");
  const resolved = /* @__PURE__ */ new Set([
    ...tenant.filter((_, i) => tenantIds[i] !== void 0),
    ...user.filter((_, i) => userIds[i] !== void 0)
  ]);
  return {
    tenantScopeIds: tenantIds,
    userScopeIds: userIds,
    missing: scopes.filter((scope) => !resolved.has(scope))
  };
}
function nextAppVersion(payload) {
  const data = asRecord2(asRecord2(payload).data);
  const versions = Array.isArray(data.versions) ? data.versions : [];
  const triples = versions.map((item) => pickString3(asRecord2(item), ["appVersion"])).filter((version) => version !== void 0).map((version) => version.split(".").map((part) => Number.parseInt(part, 10))).filter((parts) => parts.length === 3 && parts.every((part) => Number.isFinite(part)));
  if (triples.length === 0)
    return "0.0.1";
  const max = triples.reduce((a, b) => {
    for (let i = 0; i < 3; i += 1) {
      const aPart = a[i] ?? 0;
      const bPart = b[i] ?? 0;
      if (bPart !== aPart)
        return bPart > aPart ? b : a;
    }
    return a;
  });
  return [max[0] ?? 0, max[1] ?? 0, (max[2] ?? 0) + 1].join(".");
}
function extractVersionId(payload) {
  const direct = pickString3(asRecord2(payload), ["versionId", "version_id", "id"]);
  if (direct)
    return direct;
  const data = asRecord2(asRecord2(payload).data);
  return pickString3(data, ["versionId", "version_id", "id"]) ?? pickString3(asRecord2(data.appVersion), ["versionId", "version_id", "id"]);
}
async function listOpenPlatformApps(client, options = {}) {
  const pageSize = options.pageSize ?? 100;
  const maxApps = options.maxApps ?? 500;
  const out = [];
  for (let cursor = 0; cursor < maxApps; cursor += pageSize) {
    const payload = await client.postJson("/developers/v1/app/list", {
      Count: pageSize,
      Cursor: cursor,
      QueryFilter: {}
    });
    const record = asRecord2(payload);
    const data = asRecord2(record.data);
    const apps = Array.isArray(data.apps) ? data.apps : Array.isArray(record.apps) ? record.apps : [];
    for (const item of apps) {
      const rec = asRecord2(item);
      const clientId = pickString3(rec, ["clientId", "client_id", "appId", "app_id", "appID"]);
      if (!clientId?.startsWith("cli_"))
        continue;
      const name3 = pickString3(rec, ["name", "appName", "app_name"]) ?? clientId;
      const description = pickString3(rec, ["description", "desc", "appDesc", "app_desc"]);
      out.push({ clientId, name: name3, ...description ? { description } : {} });
    }
    const totalCount = typeof data.totalCount === "number" ? data.totalCount : typeof record.totalCount === "number" ? record.totalCount : void 0;
    if (apps.length < pageSize)
      break;
    if (totalCount !== void 0 && cursor + pageSize >= totalCount)
      break;
  }
  return out;
}
async function fetchOpenPlatformAppSecret(client, clientId) {
  const payload = await client.postJson(`/developers/v1/secret/${clientId}`, {});
  const record = asRecord2(payload);
  const secret = pickString3(asRecord2(record.data), ["secret"]) ?? pickString3(record, ["secret"]);
  if (!secret)
    throw new Error("The Open Platform did not return a secret field");
  return secret;
}
var REQUIRED_EVENTS = APP_EVENTS;
var REQUIRED_CALLBACKS = CARD_CALLBACKS;

// src/setup/configure.js
function safeErrorMessage2(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[A-Za-z0-9_=-]{24,}/g, "***");
}
async function configureFeishuApp(client, appId, options = {}) {
  const postJson = client.postJson;
  const warnings = [];
  let scopeCount = 0;
  try {
    const catalogPayload = await postJson(`/developers/v1/scope/all/${appId}`);
    const catalog = extractOpenPlatformScopeEntries(catalogPayload);
    const mapped = mapManifestScopesToOpenPlatformIds(SCOPES, catalog);
    if (mapped.missing.length > 0) {
      warnings.push(`scopes not in the catalog (skipped): ${mapped.missing.join(", ")}`);
      const samples = catalog.slice(0, 8).map((entry) => `${entry.name ?? "(no name)"}->${entry.id}`).join(", ");
      warnings.push(`scope catalog sample: ${samples || "(empty catalog)"}`);
    }
    if (mapped.tenantScopeIds.length + mapped.userScopeIds.length > 0) {
      try {
        await postJson(`/developers/v1/scope/update/${appId}`, buildScopeUpdatePayload(appId, mapped));
        scopeCount = mapped.tenantScopeIds.length + mapped.userScopeIds.length;
      } catch (error) {
        warnings.push(`granting scopes failed: ${safeErrorMessage2(error)}`);
      }
    }
  } catch (error) {
    if (openPlatformOwnerAccessDenied(error)) {
      return {
        ok: false,
        reason: "owner_session_mismatch",
        message: `The session cannot manage app ${appId} (not the owner?)`
      };
    }
    warnings.push(`reading the scope catalog failed: ${safeErrorMessage2(error)}`);
  }
  try {
    await postJson(`/developers/v1/robot/switch/${appId}`, { clientId: appId, enable: true });
    await postJson(`/developers/v1/event/switch/${appId}`, {
      clientId: appId,
      eventMode: LONG_CONNECTION_EVENT_MODE
    });
  } catch (error) {
    return {
      ok: false,
      reason: "api_error",
      message: `Enabling the bot or long-connection events failed: ${safeErrorMessage2(error)}`,
      ...warnings.length > 0 ? { warning: warnings.join("; ") } : {}
    };
  }
  let eventState;
  try {
    eventState = extractOpenPlatformEventState(await postJson(`/developers/v1/event/${appId}`, { needEventDetail: true }));
  } catch (error) {
    warnings.push(`reading event subscriptions failed: ${safeErrorMessage2(error)}`);
  }
  const hasEvent = (name3) => Boolean(eventState?.events.includes(name3));
  const missingAppEvents = REQUIRED_EVENTS.filter((name3) => !hasEvent(name3));
  if (missingAppEvents.length > 0) {
    const eventMode = eventState?.eventMode ?? LONG_CONNECTION_EVENT_MODE;
    try {
      await postJson(`/developers/v1/event/update/${appId}`, buildEventSubscriptionPayload(appId, eventMode, missingAppEvents));
    } catch {
      for (const name3 of missingAppEvents) {
        try {
          await postJson(`/developers/v1/event/update/${appId}`, buildEventSubscriptionPayload(appId, eventMode, [name3]));
        } catch (inner) {
          warnings.push(`subscribing event ${name3} failed: ${safeErrorMessage2(inner)}`);
        }
      }
    }
    try {
      eventState = extractOpenPlatformEventState(await postJson(`/developers/v1/event/${appId}`, { needEventDetail: true }));
    } catch (error) {
      warnings.push(`re-reading event subscriptions failed: ${safeErrorMessage2(error)}`);
    }
  }
  const missingBaselineEvents = REQUIRED_EVENTS.filter((name3) => !hasEvent(name3));
  if (missingBaselineEvents.length > 0) {
    warnings.push(`events not confirmed: ${missingBaselineEvents.join(", ")}`);
  }
  let callbackState;
  try {
    callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
  } catch (error) {
    warnings.push(`reading callback subscriptions failed: ${safeErrorMessage2(error)}`);
  }
  if (callbackState && callbackState.callbackMode !== LONG_CONNECTION_EVENT_MODE) {
    try {
      await postJson(`/developers/v1/callback/switch/${appId}`, {
        clientId: appId,
        callbackMode: LONG_CONNECTION_EVENT_MODE
      });
      callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
    } catch (error) {
      warnings.push(`switching callbacks to long connection failed: ${safeErrorMessage2(error)}`);
    }
  }
  let missingCallbacks = REQUIRED_CALLBACKS.filter((name3) => !callbackState?.callbacks.includes(name3));
  if (missingCallbacks.length > 0) {
    try {
      await postJson(`/developers/v1/callback/update/${appId}`, buildCallbackSubscriptionPayload(appId, callbackState?.callbackMode ?? LONG_CONNECTION_EVENT_MODE, missingCallbacks));
    } catch (error) {
      warnings.push(`subscribing card callbacks failed: ${safeErrorMessage2(error)}`);
    }
    try {
      callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
    } catch (error) {
      warnings.push(`re-reading callback subscriptions failed: ${safeErrorMessage2(error)}`);
    }
    missingCallbacks = REQUIRED_CALLBACKS.filter((name3) => !callbackState?.callbacks.includes(name3));
  }
  const subscribedEventCount = REQUIRED_EVENTS.filter((name3) => hasEvent(name3)).length + REQUIRED_CALLBACKS.filter((name3) => callbackState?.callbacks.includes(name3)).length;
  const warning = warnings.length > 0 ? warnings.join("; ") : void 0;
  const criticalIssues = [...missingBaselineEvents, ...missingCallbacks];
  if (eventState?.eventMode !== LONG_CONNECTION_EVENT_MODE) {
    criticalIssues.push(`event mode=${eventState?.eventMode ?? "unknown"} (need ${LONG_CONNECTION_EVENT_MODE})`);
  }
  if (callbackState?.callbackMode !== LONG_CONNECTION_EVENT_MODE) {
    criticalIssues.push(`callback mode=${callbackState?.callbackMode ?? "unknown"} (need ${LONG_CONNECTION_EVENT_MODE})`);
  }
  if (criticalIssues.length > 0) {
    return {
      ok: false,
      reason: "event_verification_failed",
      message: `Critical subscriptions did not take effect (${criticalIssues.join("; ")}); the bot would receive neither messages nor card clicks. Fix in the Open Platform console (Events & Callbacks \u2192 Long connection) and re-run.`,
      ...warning !== void 0 ? { warning } : {},
      ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
    };
  }
  if (options.publish === false) {
    return {
      ok: true,
      scopeCount,
      ...warning !== void 0 ? { warning } : {},
      ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
    };
  }
  try {
    await postJson(`/developers/v1/safe_setting/update/${appId}`, buildSafeSettingPayload(appId));
    let visibility;
    try {
      visibility = parseOnlineVisibility(await postJson(`/developers/v1/visible/online/${appId}`, {}));
    } catch (error) {
      const publishNotice = `app visibility could not be read (${safeErrorMessage2(error)}); the version was NOT published \u2014 publish it manually in the console for the newly granted scopes to take effect`;
      return {
        ok: true,
        scopeCount,
        ...warning !== void 0 ? { warning: `${warning}; ${publishNotice}` } : { warning: publishNotice },
        ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
      };
    }
    const versionList = await postJson(`/developers/v1/app_version/list/${appId}`, {});
    const appVersion = nextAppVersion(versionList);
    const versionPayload = buildAppVersionCreatePayload(appVersion, visibility.visibleSuggest);
    versionPayload.blackVisibleSuggest = visibility.blackVisibleSuggest;
    const created = await postJson(`/developers/v1/app_version/create/${appId}`, versionPayload);
    const versionId = extractVersionId(created);
    if (!versionId) {
      return {
        ok: false,
        reason: "api_error",
        message: "The Open Platform created a version draft but returned no version id; publish manually.",
        ...warning !== void 0 ? { warning } : {},
        ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
      };
    }
    await postJson(`/developers/v1/publish/commit/${appId}/${versionId}`, { clientId: appId });
    return {
      ok: true,
      scopeCount,
      versionId,
      ...warning !== void 0 ? { warning } : {},
      ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
    };
  } catch (error) {
    return {
      ok: false,
      reason: "api_error",
      message: `Open Platform configuration failed: ${safeErrorMessage2(error)}`,
      ...warning !== void 0 ? { warning } : {},
      ...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
    };
  }
}

// src/setup/create-app.js
import { existsSync as existsSync7, readFileSync as readFileSync7 } from "node:fs";
import { basename as basename7 } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
function safeErrorMessage3(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[A-Za-z0-9_=-]{24,}/g, "***");
}
function crc32(buffer) {
  let crc = 4294967295;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = crc >>> 1 ^ 3988292384 & -(crc & 1);
    }
  }
  return (crc ^ 4294967295) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}
function makePlaceholderIconPng(size = 64, rgb = [22, 119, 255]) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + size * 4);
  for (let x = 0; x < size; x += 1) {
    row[1 + x * 4] = rgb[0];
    row[2 + x * 4] = rgb[1];
    row[3 + x * 4] = rgb[2];
    row[4 + x * 4] = 255;
  }
  const scanlines = Buffer.concat(Array.from({ length: size }, () => row));
  const idat = deflateSync(scanlines, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}
var DEFAULT_AVATAR_PATH = fileURLToPath(new URL("../../docs/assets/default-avatar.png", import.meta.url));
function pngDimensions(buffer) {
  if (buffer.length < 24)
    return null;
  if (buffer.readUInt32BE(12) !== 1229472850)
    return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
function resolveAvatarBuffer(avatarFilePath) {
  let buffer;
  let filename = "dsh-feishu.png";
  if (avatarFilePath !== void 0 && avatarFilePath !== "" && existsSync7(avatarFilePath)) {
    buffer = readFileSync7(avatarFilePath);
    filename = basename7(avatarFilePath);
  } else if (existsSync7(DEFAULT_AVATAR_PATH)) {
    buffer = readFileSync7(DEFAULT_AVATAR_PATH);
  }
  if (buffer === void 0) {
    buffer = makePlaceholderIconPng();
  }
  const dims = pngDimensions(buffer);
  return {
    buffer,
    filename,
    width: dims?.width ?? 64,
    height: dims?.height ?? 64
  };
}
function isDefiniteTemplateRejection(error) {
  if (!(error instanceof OpenPlatformApiError))
    return false;
  const payload = error.payload;
  if (typeof payload?.code === "number" && payload.code !== 0)
    return true;
  return /^HTTP 404\b/.test(error.message);
}
function pickPayloadString(payload, keys) {
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value)
      return value;
  }
  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return pickPayloadString(data, keys);
  }
  return void 0;
}
async function createFeishuOpenPlatformApp(client, options) {
  const name3 = options.name.trim();
  if (!name3) {
    return { ok: false, reason: "api_error", message: "The app name must not be empty" };
  }
  if (!options.creatorUserId) {
    return {
      ok: false,
      reason: "api_error",
      message: "Missing creator user id; cannot enable the app on publish"
    };
  }
  const description = options.description?.trim() || "A dsh agent surface on Feishu.";
  let avatar;
  try {
    const avatarSrc = resolveAvatarBuffer(options.avatarFilePath);
    const form = new FormData();
    form.append("file", new Blob([avatarSrc.buffer], { type: "image/png" }), avatarSrc.filename);
    form.append("uploadType", "4");
    form.append("isIsv", "false");
    form.append("scale", JSON.stringify({ width: avatarSrc.width, height: avatarSrc.height }));
    const uploaded = await client.postForm("/developers/v1/app/upload/image", form);
    avatar = pickPayloadString(uploaded, ["url"]);
  } catch (error) {
    return {
      ok: false,
      reason: "api_error",
      message: `Uploading the app icon failed: ${safeErrorMessage3(error)}`
    };
  }
  if (!avatar) {
    return {
      ok: false,
      reason: "missing_avatar",
      message: "The Open Platform did not return an icon url"
    };
  }
  let appId;
  try {
    const created = await client.postJson("/developers/v1/manifest/upsert_by_template", buildManifestTemplateCreatePayload(name3, description, avatar, crypto.randomUUID()));
    const templateAppId = pickPayloadString(created, ["ClientID", "clientID", "clientId", "appId"]);
    if (!templateAppId?.startsWith("cli_")) {
      throw new Error("template creation returned success without a ClientID (result unknown)");
    }
    appId = templateAppId;
  } catch (error) {
    if (!isDefiniteTemplateRejection(error)) {
      return {
        ok: false,
        reason: "api_error",
        message: `Template app creation failed with an unknown result (${safeErrorMessage3(error)}); check the console for a duplicate app before retrying.`
      };
    }
    try {
      const created = await client.postJson("/developers/v1/app/create", {
        appSceneType: 0,
        name: name3,
        desc: description,
        avatar,
        i18n: { zh_cn: { name: name3, description } },
        primaryLang: "zh_cn"
      });
      appId = pickPayloadString(created, ["ClientID", "clientID", "clientId", "appId"]);
    } catch (fallbackError) {
      return {
        ok: false,
        reason: "api_error",
        message: `Creating the app failed: ${safeErrorMessage3(fallbackError)}`
      };
    }
  }
  if (!appId?.startsWith("cli_")) {
    return {
      ok: false,
      reason: "api_error",
      message: "The Open Platform did not return a ClientID"
    };
  }
  try {
    await client.postJson(`/developers/v1/robot/switch/${appId}`, {
      clientId: appId,
      enable: true
    });
    await client.postJson(`/developers/v1/event/switch/${appId}`, {
      clientId: appId,
      eventMode: LONG_CONNECTION_EVENT_MODE
    });
    const configured = await configureFeishuApp(client, appId, { publish: false });
    if (!configured.ok) {
      const reason = configured.reason === "event_verification_failed" ? "event_verification_failed" : "api_error";
      return { ok: false, reason, message: configured.message ?? "Configuration failed", appId };
    }
    const warning = configured.warning;
    const versionCreated = await client.postJson(`/developers/v1/app_version/create/${appId}`, buildAppVersionCreatePayload("1.0.0", {
      departments: [],
      members: [options.creatorUserId],
      groups: [],
      isAll: 0
    }));
    const versionId = extractVersionId(versionCreated);
    if (!versionId) {
      return {
        ok: false,
        reason: "api_error",
        message: "The enable version was created without a version id (a draft may remain); check the console.",
        appId
      };
    }
    await client.postJson(`/developers/v1/publish/commit/${appId}/${versionId}`, {
      clientId: appId
    });
    const appSecret = await fetchOpenPlatformAppSecret(client, appId);
    return {
      ok: true,
      appId,
      appSecret,
      ...warning !== void 0 ? { warning } : {}
    };
  } catch (error) {
    return {
      ok: false,
      reason: "api_error",
      message: `Configuring the new app failed: ${safeErrorMessage3(error)}`,
      appId
    };
  }
}

// src/setup/profile-writer.js
import { randomUUID as randomUUID3 } from "node:crypto";
import { chmodSync as chmodSync2, existsSync as existsSync8, mkdirSync as mkdirSync5, readFileSync as readFileSync8, renameSync as renameSync3, rmSync as rmSync4, statSync as statSync3, writeFileSync as writeFileSync4 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname4, isAbsolute as isAbsolute2, join as join7, relative as relative2, resolve as resolve4, sep as sep2 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dump, load } from "js-yaml";
var INVALID_PROFILE_PATCH_ERROR = "Invalid profile patch YAML.";
function parsePatchDocument(source) {
  try {
    return load(source);
  } catch {
    throw new Error(INVALID_PROFILE_PATCH_ERROR);
  }
}
function isInlineYamlValue(value) {
  return value === null || typeof value !== "object" || (Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0);
}
function formatInlineYamlValue(value) {
  if (value === null)
    return "null";
  if (Array.isArray(value))
    return "[]";
  if (typeof value === "object")
    return "{}";
  if (typeof value !== "string")
    return String(value);
  if (/^[A-Za-z_][A-Za-z0-9_@./:\\-]*$/.test(value) && !/^(?:true|false|null|~)$/i.test(value))
    return value;
  return JSON.stringify(value);
}
function appendYamlValue(lines, value, indent) {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isInlineYamlValue(item))
        lines.push(`${" ".repeat(indent)}- ${formatInlineYamlValue(item)}`);
      else if (Array.isArray(item)) {
        lines.push(`${" ".repeat(indent)}-`);
        appendYamlValue(lines, item, indent + 2);
      } else {
        appendYamlMapping(lines, item, indent, true);
      }
    }
    return;
  }
  appendYamlMapping(lines, value, indent, false);
}
function appendYamlMapping(lines, value, indent, sequenceItem) {
  const entries = Object.entries(value);
  for (let index = 0; index < entries.length; index += 1) {
    const [key, entryValue] = entries[index];
    const prefix = sequenceItem && index === 0 ? "- " : "";
    const keyIndent = indent + (sequenceItem && index > 0 ? 2 : 0);
    const renderedKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
    if (isInlineYamlValue(entryValue)) {
      lines.push(`${" ".repeat(keyIndent)}${prefix}${renderedKey}: ${formatInlineYamlValue(entryValue)}`);
    } else {
      lines.push(`${" ".repeat(keyIndent)}${prefix}${renderedKey}:`);
      appendYamlValue(lines, entryValue, keyIndent + prefix.length + 2);
    }
  }
}
function dumpPatchDocument(rows) {
  const serialized = dump(rows, { lineWidth: 100 });
  if (!/^\s*\[/.test(serialized))
    return serialized;
  const lines = [];
  appendYamlValue(lines, rows, 0);
  return `${lines.join("\n")}
`;
}
function upsertFeishuConfig(rows, credentials, guided = void 0) {
  const feishu = rows.find((row) => row.id === "feishu");
  if (feishu) {
    const config = feishu.config ?? {};
    const updatedConfig = {
      ...config,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      ...guided
    };
    if (isDeepStrictEqual(config, updatedConfig)) {
      return rows;
    }
    return rows.map((row) => row.id === "feishu" ? {
      ...row,
      config: updatedConfig
    } : row);
  }
  return [
    ...rows,
    {
      id: "feishu",
      name: "@deepseek-ai/dsh-feishu-surface",
      // A sensible default on first write (mirrors the dev profile): /repo
      // scans one level deep under repoRoots. The wizard's prompted options
      // (with their own defaults) win when present.
      config: {
        appId: credentials.appId,
        appSecret: credentials.appSecret,
        ...guided ?? { repoRoots: [homedir3()] }
      }
    }
  ];
}
var PRIVATE_PROFILE_MODE = 384;
var PROFILE_PERMISSION_MASK = 511;
function replacementProfileMode(originalMode) {
  if (originalMode === void 0)
    return PRIVATE_PROFILE_MODE;
  const originalPermissions = originalMode & PROFILE_PERMISSION_MASK;
  return (originalPermissions & ~PRIVATE_PROFILE_MODE) === 0 ? originalPermissions : PRIVATE_PROFILE_MODE;
}
function writeProfileCredentialsAtPath(filePath, credentials, guided = void 0, fs = { chmodSync: chmodSync2, existsSync: existsSync8, mkdirSync: mkdirSync5, readFileSync: readFileSync8, renameSync: renameSync3, rmSync: rmSync4, statSync: statSync3, writeFileSync: writeFileSync4 }) {
  const path = resolve4(filePath);
  const backupPath = `${path}.bak`;
  let temporaryPath;
  let temporaryWriteAttempted = false;
  let backupCreated = false;
  let replacementInstalled = false;
  let originalBytes;
  let originalMode;
  try {
    const existed = fs.existsSync(path);
    let rows = [];
    if (existed) {
      originalBytes = fs.readFileSync(path);
      const parsed = parsePatchDocument(Buffer.isBuffer(originalBytes) ? originalBytes.toString("utf8") : String(originalBytes));
      if (parsed !== void 0 && parsed !== null) {
        if (!Array.isArray(parsed)) {
          throw new Error("profile patch must be a list of rows");
        }
        rows = parsed;
      }
    }
    const updated = upsertFeishuConfig(rows, credentials, guided);
    if (updated === rows) {
      return { changed: false, path };
    }
    if (existed) {
      originalMode = fs.statSync(path).mode & PROFILE_PERMISSION_MASK;
    }
    const targetMode = replacementProfileMode(originalMode);
    const serialized = dumpPatchDocument(updated);
    fs.mkdirSync(dirname4(path), { recursive: true });
    temporaryPath = `${path}.${randomUUID3()}.tmp`;
    temporaryWriteAttempted = true;
    fs.writeFileSync(temporaryPath, serialized, { encoding: "utf8", flag: "wx", mode: PRIVATE_PROFILE_MODE });
    if (existed) {
      fs.renameSync(path, backupPath);
      backupCreated = true;
    }
    fs.renameSync(temporaryPath, path);
    temporaryWriteAttempted = false;
    replacementInstalled = true;
    fs.chmodSync(path, targetMode);
    return existed ? { changed: true, path, backupPath } : { changed: true, path };
  } catch {
    if (backupCreated) {
      if (replacementInstalled) {
        try {
          fs.rmSync(path, { force: true });
          replacementInstalled = false;
        } catch {
        }
      }
      try {
        fs.renameSync(backupPath, path);
        backupCreated = false;
      } catch {
        if (originalBytes !== void 0 && originalMode !== void 0) {
          try {
            fs.writeFileSync(path, originalBytes, { mode: originalMode });
            fs.chmodSync(path, originalMode);
          } catch {
          }
        }
      }
    } else if (replacementInstalled) {
      try {
        fs.rmSync(path, { force: true });
      } catch {
      }
    }
    if (temporaryWriteAttempted && temporaryPath !== void 0) {
      try {
        fs.rmSync(temporaryPath, { force: true });
      } catch {
      }
    }
    throw new Error("Profile update failed.");
  }
}

// src/setup/qr-login.js
import qrcode from "qrcode-terminal";
var FEISHU_ACCOUNTS_ORIGIN = "https://accounts.feishu.cn";
var FEISHU_APP_ID = "12";
var FEISHU_COMMON_HEADERS = {
  "x-api-version": "1.0.28",
  "x-device-info": "device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false",
  "x-locale": "zh-CN",
  "x-terminal-type": "2"
};
function buildFeishuQrPayload(token) {
  return JSON.stringify({ qrlogin: { token } });
}
function mapFeishuQrPollingStatus(status) {
  if (status === 2)
    return "scanned \u2014 confirm on your phone";
  if (status === 5)
    return "QR code expired";
  return "waiting for the Feishu scan";
}
var FeishuWebSessionError = class extends Error {
  reason;
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
};
function abortError() {
  const error = new Error("Feishu QR login was cancelled");
  error.name = "AbortError";
  return error;
}
function throwIfAborted(signal) {
  if (signal?.aborted)
    throw abortError();
}
function sleep2(ms, signal) {
  throwIfAborted(signal);
  return new Promise((resolve5, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve5();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted)
      onAbort();
  });
}
function asRecord3(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString4(record, keys) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value)
      return value;
  }
  return void 0;
}
function assertFeishuApiOk(payload, message) {
  const record = asRecord3(payload);
  if (record.code === 0)
    return;
  const msg = pickString4(record, ["message", "msg"]) ?? "unknown error";
  throw new FeishuWebSessionError(`${message}: ${msg}`, "login_failed");
}
async function initFeishuQrLogin(session, fetcher, authorizeUrl) {
  const endpoint = `${FEISHU_ACCOUNTS_ORIGIN}/accounts/qrlogin/init?_r${1e4 + Math.floor(Math.random() * 8e4)}=${Date.now()}`;
  const { response } = await session.fetchRaw(fetcher, endpoint, {
    method: "POST",
    headers: {
      ...FEISHU_COMMON_HEADERS,
      "x-app-id": FEISHU_APP_ID,
      accept: "application/json",
      "content-type": "application/json"
    },
    body: JSON.stringify({ biz_type: null, redirect_uri: authorizeUrl })
  });
  const data = await response.json();
  assertFeishuApiOk(data, "Feishu QR init failed");
  const stepInfo = asRecord3(asRecord3(asRecord3(data).data).step_info);
  const token = pickString4(stepInfo, ["token"]);
  const flowKey = response.headers.get("x-flow-key") ?? "";
  if (!flowKey || !token) {
    throw new FeishuWebSessionError("Feishu QR init missing flow key or token", "login_failed");
  }
  return { flowKey, token };
}
async function pollFeishuQrLogin(session, fetcher, flowKey) {
  const endpoint = `${FEISHU_ACCOUNTS_ORIGIN}/accounts/qrlogin/polling?_r${1e4 + Math.floor(Math.random() * 8e4)}=${Date.now()}`;
  const { response } = await session.fetchRaw(fetcher, endpoint, {
    method: "POST",
    headers: {
      ...FEISHU_COMMON_HEADERS,
      "x-app-id": FEISHU_APP_ID,
      "x-flow-key": flowKey,
      accept: "application/json",
      "content-type": "application/json"
    },
    body: JSON.stringify({ biz_type: null })
  });
  const data = await response.json();
  assertFeishuApiOk(data, "Feishu QR polling failed");
  const payload = asRecord3(asRecord3(data).data);
  const stepInfo = asRecord3(payload.step_info);
  return {
    nextStep: pickString4(payload, ["next_step"]) ?? null,
    status: typeof stepInfo.status === "number" ? stepInfo.status : null,
    crossLoginUri: pickString4(stepInfo, ["cross_login_uri"]) ?? null
  };
}
function renderTerminalQr(payload) {
  return new Promise((resolve5) => qrcode.generate(payload, { small: true }, (qr) => resolve5(qr)));
}
async function validateFeishuWebSession(cookies, fetcher) {
  if (cookies.length === 0)
    return false;
  const session = new MutableCookieJar(cookies);
  try {
    const { response } = await session.fetchRaw(fetcher, "https://ask.feishu.cn/", {
      method: "GET"
    });
    return response.ok;
  } catch {
    return false;
  }
}
function defaultPrintFeishuQrCode(info) {
  process.stderr.write("\nScan with the Feishu app to log in to the Open Platform:\n\n");
  process.stderr.write(`${info.qrText}
`);
  process.stderr.write("If this environment cannot display a QR code, re-run with --no-open-platform-auto to configure manually.\n\n");
}
async function loginFeishuWebSession(options = {}) {
  throwIfAborted(options.signal);
  const fetcher = options.fetchImpl ?? fetch;
  const session = new MutableCookieJar();
  const redirectUrl = "https://ask.feishu.cn/";
  const qrInit = await initFeishuQrLogin(session, fetcher, redirectUrl);
  const qrPayload = buildFeishuQrPayload(qrInit.token);
  const qrText = await renderTerminalQr(qrPayload);
  const onQrCode = options.onQrCode ?? defaultPrintFeishuQrCode;
  await onQrCode({ qrText, qrPayload });
  const pollIntervalMs = options.pollIntervalMs ?? 1500;
  const maxWaitMs = options.maxWaitMs ?? 18e4;
  const start = Date.now();
  let lastStatusMessage = "";
  for (; ; ) {
    throwIfAborted(options.signal);
    if (Date.now() - start > maxWaitMs) {
      throw new FeishuWebSessionError("Timed out waiting for the Feishu scan", "timeout");
    }
    const poll = await pollFeishuQrLogin(session, fetcher, qrInit.flowKey);
    if (poll.nextStep === "enter_app") {
      if (poll.crossLoginUri) {
        await session.fetchRaw(fetcher, poll.crossLoginUri, { method: "GET" });
      }
      await session.fetchRaw(fetcher, redirectUrl, { method: "GET" });
      const cookies = session.toJSON();
      if (!await validateFeishuWebSession(cookies, fetcher)) {
        throw new FeishuWebSessionError("Scan completed but no reusable Web session was obtained", "invalid_session");
      }
      return cookies;
    }
    const statusMessage = mapFeishuQrPollingStatus(poll.status);
    if (options.onStatus && statusMessage !== lastStatusMessage) {
      lastStatusMessage = statusMessage;
      await options.onStatus(statusMessage);
    }
    if (poll.status === 5) {
      throw new FeishuWebSessionError("QR code expired", "qr_expired");
    }
    await sleep2(pollIntervalMs, options.signal);
  }
}
function classifyFeishuLoginError(err) {
  if (err instanceof FeishuWebSessionError)
    return err.reason;
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof Error && err.name === "AbortError")
    return "cancelled";
  if (/timeout|timed out|超时/i.test(message))
    return "timeout";
  if (/expired|过期/i.test(message))
    return "qr_expired";
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network/i.test(message))
    return "network";
  return "login_failed";
}

// src/setup-admin.ts
var FEISHU_SETUP_API_PREFIX = "/feishu-setup-api";
var DEFAULT_DEPENDENCIES = {
  openNetwork: (proxyUrl) => createDisposableProxyFetch(proxyUrl),
  login: loginFeishuWebSession,
  createClient: createOpenPlatformApiClient,
  createApp: createFeishuOpenPlatformApp,
  configureApp: configureFeishuApp,
  listApps: listOpenPlatformApps,
  readAppSecret: fetchOpenPlatformAppSecret,
  renderQr: async (payload) => await toDataURL(payload, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 320,
    color: { dark: "#171A21", light: "#FFFFFFFF" }
  }),
  readCachedCookies: readStoredCookiesFromSessionFile,
  writeCachedCookies: writeStoredCookiesToSessionFile,
  writeProfile: writeProfileCredentialsAtPath
};
function appView(app) {
  return { appId: app.clientId, name: app.name };
}
function validAppId(value) {
  return /^cli_[A-Za-z0-9_-]{4,}$/.test(value);
}
function normalizeSettings(input) {
  const proxyUrl = resolveFeishuProxyUrl(input.proxyUrl === void 0 ? {} : { proxyUrl: input.proxyUrl });
  const repoRoots = (input.repoRoots ?? []).map((value) => value.trim()).filter((value) => value !== "");
  return {
    proxyUrl,
    locale: input.locale === "en-US" ? "en-US" : "zh-CN",
    groupMentionMode: input.groupMentionMode ?? "always",
    requireWorkingDir: input.requireWorkingDir ?? true,
    sessionVisibility: input.sessionVisibility ?? "all",
    repoRoots
  };
}
function taskView(task) {
  if (task === void 0) return void 0;
  return {
    id: task.id,
    phase: task.phase,
    mode: task.mode,
    ...task.qrDataUrl === void 0 ? {} : { qrDataUrl: task.qrDataUrl },
    ...task.apps === void 0 ? {} : { apps: task.apps.map((app) => ({ ...app })) },
    ...task.appId === void 0 ? {} : { appId: task.appId },
    ...task.failure === void 0 ? {} : { failure: task.failure }
  };
}
function active2(task) {
  return task !== void 0 && !["succeeded", "failed", "cancelled"].includes(task.phase);
}
function loginFailure(error) {
  switch (classifyFeishuLoginError(error)) {
    case "cancelled":
      return "cancelled";
    case "network":
      return "network";
    case "timeout":
      return "login_timeout";
    case "qr_expired":
      return "login_expired";
    default:
      return "login_failed";
  }
}
var FeishuSetupController = class {
  constructor(profile, config, deps = DEFAULT_DEPENDENCIES) {
    this.profile = profile;
    this.config = config;
    this.deps = deps;
  }
  profile;
  config;
  deps;
  task;
  closed = false;
  /** Read non-secret current configuration and the active task. */
  status() {
    const credentials = resolveCredentials(this.config);
    const proxyUrl = resolveFeishuProxyUrl(this.config);
    const currentTask = taskView(this.task);
    return {
      config: {
        configured: credentials !== void 0,
        ...credentials?.appId === void 0 ? {} : { appId: credentials.appId },
        hasSecret: credentials?.appSecret !== void 0,
        proxyUrl,
        locale: this.config.locale === "en-US" ? "en-US" : "zh-CN",
        groupMentionMode: this.config.groupMentionMode ?? "always",
        requireWorkingDir: this.config.requireWorkingDir ?? true,
        sessionVisibility: this.config.sessionVisibility ?? "all",
        repoRoots: [...this.config.repoRoots ?? []]
      },
      ...currentTask === void 0 ? {} : { task: currentTask }
    };
  }
  /** Validate changed credentials and atomically update the active profile. */
  async saveManual(input) {
    if (this.closed || active2(this.task)) throw new FeishuSetupError("busy");
    const appId = input.appId.trim();
    if (!validAppId(appId)) throw new FeishuSetupError("invalid_request");
    const existing = resolveCredentials(this.config);
    const submittedSecret = input.appSecret?.trim() ?? "";
    const appSecret = submittedSecret !== "" ? submittedSecret : existing?.appId === appId ? existing.appSecret : void 0;
    if (appSecret === void 0 || appSecret.length < 8) throw new FeishuSetupError("invalid_request");
    const settings = normalizeSettings(input);
    if (submittedSecret !== "" || existing?.appId !== appId) {
      const network = this.deps.openNetwork(settings.proxyUrl);
      try {
        if (!await this.validateCredentials({ appId, appSecret }, network.fetch)) {
          throw new FeishuSetupError("credentials_rejected");
        }
      } catch (error) {
        if (error instanceof FeishuSetupError) throw error;
        throw new FeishuSetupError("network");
      } finally {
        await network.dispose().catch(() => void 0);
      }
    }
    try {
      this.deps.writeProfile(this.profile.patchPath, { appId, appSecret }, settings);
    } catch {
      throw new FeishuSetupError("profile_write_failed");
    }
    return {
      configured: true,
      appId,
      hasSecret: true,
      proxyUrl: settings.proxyUrl,
      locale: settings.locale ?? "zh-CN",
      groupMentionMode: settings.groupMentionMode ?? "always",
      requireWorkingDir: settings.requireWorkingDir ?? true,
      sessionVisibility: settings.sessionVisibility ?? "all",
      repoRoots: [...settings.repoRoots ?? []]
    };
  }
  /** Start a QR-guided create-or-select flow without holding the HTTP response. */
  startAutomatic(input) {
    if (this.closed || active2(this.task)) throw new FeishuSetupError("busy");
    const settings = normalizeSettings(input);
    const task = {
      id: randomUUID4(),
      mode: input.mode,
      phase: "starting",
      abort: new AbortController(),
      settings
    };
    this.task = task;
    void this.runAutomatic(task, input).catch(() => {
      if (task.phase === "cancelled") return;
      task.phase = "failed";
      task.failure ??= "internal";
      void this.releaseTaskResources(task);
    });
    return taskView(task);
  }
  /** Configure one app chosen from the current account's app list. */
  configureSelected(taskId, appId) {
    const task = this.task;
    if (task === void 0 || task.id !== taskId || task.phase !== "choosing" || task.client === void 0) {
      throw new FeishuSetupError("invalid_request");
    }
    if (!task.apps?.some((app) => app.appId === appId)) throw new FeishuSetupError("invalid_request");
    task.phase = "configuring";
    task.appId = appId;
    if (task.selectionTimer !== void 0) clearTimeout(task.selectionTimer);
    delete task.selectionTimer;
    void this.configureExisting(task, task.client, appId).catch(() => {
      if (task.phase === "cancelled") return;
      task.phase = "failed";
      task.failure ??= "app_configuration_failed";
      void this.releaseTaskResources(task);
    });
    return taskView(task);
  }
  /** Cancel the active task and release its proxy dispatcher. */
  async cancel(taskId) {
    const task = this.task;
    if (task === void 0 || task.id !== taskId) throw new FeishuSetupError("invalid_request");
    if (!active2(task)) return taskView(task);
    task.phase = "cancelled";
    task.failure = "cancelled";
    task.abort.abort();
    await this.releaseTaskResources(task);
    return taskView(task);
  }
  /** Stop background work during plugin reload. */
  async dispose() {
    this.closed = true;
    if (this.task !== void 0 && active2(this.task)) await this.cancel(this.task.id);
  }
  async validateCredentials(credentials, fetchImpl) {
    const response = await fetchImpl("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: credentials.appId, app_secret: credentials.appSecret })
    });
    const value = await response.json();
    return response.ok && typeof value === "object" && value !== null && !Array.isArray(value) && Reflect.get(value, "code") === 0;
  }
  async runAutomatic(task, input) {
    task.network = this.deps.openNetwork(task.settings.proxyUrl);
    const sessionPath = feishuSessionFilePath();
    let cookies = this.deps.readCachedCookies(sessionPath);
    let clientResult = cookies === null ? void 0 : await this.deps.createClient(cookies, { fetchImpl: task.network.fetch });
    if (clientResult !== void 0 && !clientResult.ok && clientResult.reason === "network") {
      task.failure = "network";
      throw new Error("network");
    }
    if (clientResult === void 0 || !clientResult.ok) {
      cookies = await this.deps.login({
        fetchImpl: task.network.fetch,
        signal: task.abort.signal,
        maxWaitMs: 18e4,
        onQrCode: async ({ qrPayload }) => {
          task.qrDataUrl = await this.deps.renderQr(qrPayload);
          task.phase = "awaiting_scan";
        },
        onStatus: (status) => {
          if (status.startsWith("scanned")) task.phase = "scan_confirm";
        }
      }).catch((error) => {
        task.failure = loginFailure(error);
        throw error;
      });
      this.deps.writeCachedCookies(sessionPath, cookies);
      clientResult = await this.deps.createClient(cookies, { fetchImpl: task.network.fetch });
    }
    if (!clientResult.ok) {
      task.failure = clientResult.reason === "network" ? "network" : "login_failed";
      throw new Error("client");
    }
    task.client = clientResult.client;
    if (task.mode === "select") {
      const apps = await this.deps.listApps(clientResult.client);
      task.apps = apps.map(appView);
      task.phase = "choosing";
      task.selectionTimer = setTimeout(() => {
        if (task.phase !== "choosing") return;
        task.phase = "failed";
        task.failure = "login_timeout";
        void this.releaseTaskResources(task);
      }, 10 * 6e4);
      return;
    }
    if (clientResult.identity === void 0) {
      task.failure = "login_failed";
      throw new Error("identity");
    }
    task.phase = "creating";
    const created = await this.deps.createApp(clientResult.client, {
      name: input.appName?.trim() || DEFAULT_APP_NAME,
      description: input.description?.trim() || "A DSH agent on Feishu.",
      creatorUserId: clientResult.identity.userId
    });
    if (!created.ok || created.appId === void 0 || created.appSecret === void 0) {
      task.failure = "app_creation_failed";
      throw new Error("create");
    }
    task.appId = created.appId;
    await this.complete(task, { appId: created.appId, appSecret: created.appSecret });
  }
  async configureExisting(task, client, appId) {
    const configured = await this.deps.configureApp(client, appId, { publish: true });
    if (!configured.ok) {
      task.failure = "app_configuration_failed";
      throw new Error("configure");
    }
    const appSecret = await this.deps.readAppSecret(client, appId);
    await this.complete(task, { appId, appSecret });
  }
  async complete(task, credentials) {
    try {
      this.deps.writeProfile(this.profile.patchPath, credentials, task.settings);
    } catch {
      task.failure = "profile_write_failed";
      throw new Error("profile");
    }
    task.phase = "succeeded";
    await this.releaseTaskResources(task);
  }
  async releaseTaskResources(task) {
    if (task.selectionTimer !== void 0) clearTimeout(task.selectionTimer);
    delete task.selectionTimer;
    const network = task.network;
    delete task.network;
    delete task.client;
    await network?.dispose().catch(() => void 0);
  }
};
var FeishuSetupError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
  code;
};
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function optionalString(value) {
  return typeof value === "string" ? value : void 0;
}
function parseSettings(value) {
  const repoRoots = Array.isArray(value.repoRoots) && value.repoRoots.every((item) => typeof item === "string") ? value.repoRoots : void 0;
  const groupMentionMode = ["always", "never", "ambient", "topic"].includes(String(value.groupMentionMode)) ? value.groupMentionMode : void 0;
  const locale = value.locale === "en-US" || value.locale === "zh-CN" ? value.locale : void 0;
  const sessionVisibility = ["all", "workspace", "chat"].includes(String(value.sessionVisibility)) ? value.sessionVisibility : void 0;
  return {
    ...repoRoots === void 0 ? {} : { repoRoots },
    ...groupMentionMode === void 0 ? {} : { groupMentionMode },
    ...locale === void 0 ? {} : { locale },
    ...sessionVisibility === void 0 ? {} : { sessionVisibility },
    ...typeof value.requireWorkingDir === "boolean" ? { requireWorkingDir: value.requireWorkingDir } : {},
    ...typeof value.proxyUrl === "string" ? { proxyUrl: value.proxyUrl } : {}
  };
}
async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > 64 * 1024) throw new FeishuSetupError("invalid_request");
    chunks.push(Buffer.from(buffer));
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed;
  } catch {
    throw new FeishuSetupError("invalid_request");
  }
}
function send(response, status, body) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(body));
}
function registerFeishuSetupRoutes(webServer, controller) {
  return webServer.register({
    kind: "prefix",
    path: FEISHU_SETUP_API_PREFIX,
    handler: async (request, response) => {
      const method = request.method ?? "GET";
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname.slice(FEISHU_SETUP_API_PREFIX.length) || "/status";
      try {
        if (method === "GET" && (path === "/status" || path === "/task")) {
          send(response, 200, { ok: true, ...controller.status() });
          return;
        }
        if (method !== "POST") {
          send(response, 405, { ok: false, code: "invalid_request" });
          return;
        }
        if ((request.headers["content-type"] ?? "").split(";", 1)[0]?.trim() !== "application/json") {
          send(response, 415, { ok: false, code: "invalid_request" });
          return;
        }
        const body = await readBody(request);
        if (!isRecord(body)) throw new FeishuSetupError("invalid_request");
        if (path === "/manual") {
          const appId = optionalString(body.appId);
          if (appId === void 0) throw new FeishuSetupError("invalid_request");
          const appSecret = optionalString(body.appSecret);
          const config = await controller.saveManual({
            ...parseSettings(body),
            appId,
            ...appSecret === void 0 ? {} : { appSecret }
          });
          send(response, 200, { ok: true, config });
          return;
        }
        if (path === "/automatic/start") {
          const mode = body.mode === "new" || body.mode === "select" ? body.mode : void 0;
          if (mode === void 0) throw new FeishuSetupError("invalid_request");
          const appName = optionalString(body.appName);
          const description = optionalString(body.description);
          const task = controller.startAutomatic({
            ...parseSettings(body),
            mode,
            ...appName === void 0 ? {} : { appName },
            ...description === void 0 ? {} : { description }
          });
          send(response, 202, { ok: true, task });
          return;
        }
        if (path === "/automatic/configure") {
          const taskId = optionalString(body.taskId);
          const appId = optionalString(body.appId);
          if (taskId === void 0 || appId === void 0) throw new FeishuSetupError("invalid_request");
          send(response, 202, { ok: true, task: controller.configureSelected(taskId, appId) });
          return;
        }
        if (path === "/automatic/cancel") {
          const taskId = optionalString(body.taskId);
          if (taskId === void 0) throw new FeishuSetupError("invalid_request");
          send(response, 200, { ok: true, task: await controller.cancel(taskId) });
          return;
        }
        throw new FeishuSetupError("invalid_request");
      } catch (error) {
        const code = error instanceof FeishuSetupError ? error.code : "internal";
        send(response, code === "busy" ? 409 : 400, { ok: false, code });
      }
    }
  });
}

// src/index.ts
var name2 = "feishu";
var inject = [];
var Config2 = runtimeConfigSchema;
async function apply2(ctx, config) {
  await mountRuntimeSurface(ctx, config);
  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), "feishu: custom settings page");
  });
  ctx.inject(["webServer", "profileContext"], (child) => {
    const controller = new FeishuSetupController(child.profileContext, config);
    child.effect(() => {
      const unregister = registerFeishuSetupRoutes(child.webServer, controller);
      return async () => {
        unregister();
        await controller.dispose();
      };
    }, "feishu: setup management routes");
  });
}
export {
  Config2 as Config,
  apply2 as apply,
  inject,
  name2 as name
};
