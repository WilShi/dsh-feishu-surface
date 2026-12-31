import { createRequire } from "node:module";
import { appendFileSync, chmodSync, closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import z from "@deepseek-ai/schemastery";
import { PassThrough, Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import MarkdownIt from "markdown-it";
import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { Client, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import { toDataURL } from "qrcode";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { dump, load } from "js-yaml";
import qrcode from "qrcode-terminal";
// src/attachment-naming.js
/**
* Inbound-attachment file naming: turn a user-supplied file name into a
* safe on-disk name under the attachment bucket, WeChat-style — the first
* `report.pdf` lands as `report.pdf`, the second as `report(1).pdf`, the
* third `report(2).pdf`, and so on, so a repeated file never overwrites an
* earlier one.
*
* Safety is non-negotiable (AGENTS.md): the name becomes a path segment
* under the chat's working directory, so separators, traversal segments,
* control characters, and Windows-reserved characters are stripped or
* replaced. Unicode is preserved (real-world file names are not ASCII).
*
* @module @dsh-feishu/dsh-feishu/attachment-naming
*/
/** Windows-reserved / path-dangerous characters (replaced with `_`). */
const UNSAFE_CHARS = /[/\\<>:"|?*]/g;
/** C0 control characters (replaced with `_`). */
const CONTROL_CHARS = /[\p{Cc}]/gu;
/** Traversal or current-directory segments, checked on the whole name. */
const DANGEROUS_SEGMENTS = /^(\.|\.\.)$/;
/** Maximum on-disk name length (bytes, UTF-8) — keeps paths sane. */
const MAX_NAME_BYTES = 200;
/**
* Sanitize a user-supplied file name into a safe single path segment.
* @param name - the raw file name from the Feishu event (`file_name`).
* @returns the sanitized name, or `undefined` when nothing usable remains
*   (empty, or a bare `.`/`..` segment) — the caller falls back to
*   key-based naming.
*/
function sanitizeFileName(name) {
	const cleaned = name.replace(UNSAFE_CHARS, "_").replace(CONTROL_CHARS, "_").replace(/_+/g, "_").trim();
	if (cleaned === "" || DANGEROUS_SEGMENTS.test(cleaned)) return void 0;
	let result = cleaned;
	while (Buffer.byteLength(result, "utf8") > MAX_NAME_BYTES && result.length > 0) result = result.slice(0, -1);
	return result === "" ? void 0 : result;
}
/**
* Pick the on-disk file name for one attachment, WeChat-style: try the
* sanitized user name first (its own extension is kept — a `report.pdf`
* stays `report.pdf`, the sniffed extension only fills in when the user
* name has none), then `name(1).ext`, `name(2).ext`, … until an unused
* name is found; when no user name survives sanitization, fall back to
* `<safeKey>.<ext>` (with the same deduping).
* @param dir - the bucket directory (must exist).
* @param name - the raw user file name (`file_name`), may be absent.
* @param key - the resource key (fallback stem when the name is unusable).
* @param ext - the sniffed extension, no leading dot.
* @param exists - filesystem probe for a candidate (injectable for tests).
* @returns the chosen file name (no directory component).
*/
function pickAttachmentFileName(dir, name, key, ext, exists) {
	const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "_");
	const raw = sanitizeFileName(name ?? "");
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
	if (!exists(join(dir, base))) return base;
	for (let n = 1;; n++) {
		const candidate = `${stem}(${n}).${useExt}`;
		if (!exists(join(dir, candidate))) return candidate;
	}
}
/** Atomically reserve a unique attachment path so concurrent uploads cannot
*  both select and overwrite the same name. The caller owns the empty file. */
function reserveAttachmentFile(dir, name, key, ext) {
	for (;;) {
		const fileName = pickAttachmentFileName(dir, name, key, ext, existsSync);
		const path = join(dir, fileName);
		try {
			const descriptor = openSync(path, "wx");
			closeSync(descriptor);
			return {
				fileName,
				path
			};
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") continue;
			throw error;
		}
	}
}
// src/agent-preset.js
/**
* RC2 Agent-preset compatibility for Feishu-owned sessions.
*
* Agent presets must be mounted during the registry factory's unpublished
* `setup` window. Mounting later leaves the Agent visible with an empty tool,
* prompt, and Skill layer. Persisted sessions keep the preset recorded by the
* session projection; legacy sessions without that projection fall back to the
* configured/default preset.
*/
/** Resolve a preset and return the fields accepted by Agent create/resume. */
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
/**
* Read the current preset from a persisted RC2 Session observation.
*
* Inspection is best-effort: a missing legacy projection, an older storage
* backend, or a not-found session all return undefined. The caller still lets
* the Agent registry perform the authoritative resume and report its error.
*/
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
		return;
	} finally {
		try {
			observation?.[Symbol.dispose]?.();
		} catch (error) {
			logger?.debug(`[feishu] could not release preset observation for session ${String(sessionId)}: ${String(error)}`);
		}
	}
}
// src/user-message.js
/**
* Create one detached, immutable user message without importing a second
* copy of the Host LLM runtime. The shape follows dsh-llm's public message
* contract; the Session boundary remains the authority that admits it.
*/
function deepFreeze(value) {
	const pending = [value];
	const seen = /* @__PURE__ */ new WeakSet();
	while (pending.length > 0) {
		const node = pending.pop();
		if (node === null || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		Object.freeze(node);
		pending.push(...Object.values(node));
	}
	return value;
}
/**
* @param {{ content: readonly unknown[], source: Readonly<Record<string, unknown>> }} input
* @returns {{ readonly id: string, readonly role: 'user', readonly content: readonly unknown[], readonly source: Readonly<Record<string, unknown>> }}
*/
function createSurfaceUserMessage(input) {
	return deepFreeze(structuredClone({
		...input,
		id: randomUUID(),
		role: "user"
	}));
}
// src/cards/interactions.js
/**
* Unified pending-interaction registry: approval cards and question cards
* share one mechanism — a request posts a card, the surface waits for the
* card callback (or a timeout / abort), and resolves exactly once. Late or
* stale callbacks (after resolution, after timeout, from a superseded card)
* are ignored; every entry is cleaned up on settle.
*
* One authoritative registry, one resolve path — the same rule as the card
* state machine: no per-case reasserts.
*
* @module @dsh-feishu/dsh-feishu/cards/interactions
*/
/** Default time (ms) a pending interaction waits for a card callback. */
const INTERACTION_TIMEOUT_MS = 3e5;
/**
* The pending-interaction registry. `register` returns a `settle` handle;
* `resolveOnce` claims the entry and clears its timer, so a late callback is
* a no-op.
*/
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
		if (previous !== void 0) clearTimeout(previous.timer);
		let settled = false;
		const settle = (outcome) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			this.pending.delete(id);
			onSettle(outcome);
		};
		const timer = setTimeout(() => settle("cancelled"), timeoutMs);
		this.pending.set(id, {
			chatId,
			messageId,
			ownerOpenId,
			resolve: settle,
			timer
		});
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
		if (entry === void 0) return false;
		if (entry.chatId !== chatId || entry.messageId !== messageId || entry.ownerOpenId !== void 0 && entry.ownerOpenId !== operatorOpenId) return false;
		entry.resolve(outcome);
		return true;
	}
	/** Abort a pending interaction (e.g. the agent's request was cancelled). */
	abort(id, outcome = "cancelled") {
		const entry = this.pending.get(id);
		if (entry === void 0) return false;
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
		if (entry === void 0) return false;
		if (entry.chatId !== chatId || entry.ownerOpenId !== void 0 && entry.ownerOpenId !== operatorOpenId) return false;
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
		if (entry === void 0) return false;
		this.pending.set(id, {
			...entry,
			messageId: newMessageId
		});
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
// src/mobile-copy.js
const en = {
	"mobile.error.navigation": "暂时没能完成导航。当前聊天和会话都没有改变，请重试。",
	"mobile.history.partial": "No exact session ID matches “{query}”. Showing possible matches instead.",
	"mobile.history.title": "📖 Session history",
	"mobile.keepInput": "Enter a non-empty search. Your previous view is unchanged.",
	"mobile.loading": "加载中…",
	"mobile.new.needsWorkspace": "Choose a workspace before starting. Your message was not sent.",
	"mobile.new.ready": "Ready. Send a message to start a session.",
	"mobile.new.restoreNote": "Previous conversations stay saved. Choose Sessions or History to find one.",
	"mobile.new.selectWorkspace": "🗂 Choose workspace",
	"mobile.new.title": "🏠 DSH · New chat",
	"mobile.sessionRequired": "会话 ID 缺失，请刷新会话列表后重试。",
	"mobile.sessions.directoryHint": "View opens details without switching. Switch moves this chat to that session; History is read-only.",
	"mobile.sessions.searchHint": "按会话标题、工作区名称、目录或会话 ID 查找，范围受当前聊天的权限限制。",
	"mobile.sessions.switch": "切换到此会话",
	"mobile.home.title": "🏠 DSH",
	"mobile.home.noWorkspace": "No workspace selected",
	"mobile.home.workspaces": "Workspace shortcuts",
	"mobile.home.chooseWorkspace": "Open a workspace",
	"mobile.home.noRegistry": "Use Workspaces to select, search or add a folder.",
	"mobile.action.workspaces": "🗂 Workspaces",
	"mobile.action.sessions": "📚 Sessions",
	"mobile.action.history": "📖 History",
	"mobile.action.manage": "Manage",
	"mobile.action.useWorkspace": "Switch here",
	"mobile.action.sessionHome": "🏠 Home",
	"mobile.action.view": "View",
	"mobile.workspace.title": "📚 {name}",
	"mobile.workspace.sessions": "Sessions in this workspace",
	"mobile.workspace.noSessions": "No saved sessions here yet.",
	"mobile.workspace.openSession": "View details",
	"mobile.workspace.openHistory": "📜 History",
	"mobile.workspace.switchSession": "Switch chat to…",
	"mobile.workspace.viewOnlyNote": "Viewing does not resume a session or change the current chat. Use Continue only when you want to work there.",
	"mobile.sessions.viewNamed": "👁 {title}",
	"mobile.sessions.live": "Running",
	"mobile.sessions.current": "Current chat",
	"mobile.sessions.archived": "Archived",
	"mobile.status.running": "Running",
	"mobile.status.ready": "Current session",
	"mobile.status.fresh": "New session",
	"mobile.status.workspaceSwitched": "Switched to {name}. New session: {session}",
	"mobile.workspaces.title": "🗂 Workspaces",
	"mobile.workspaces.empty": "No matching workspaces. Use Add directory to register one, or Find to search.",
	"mobile.workspaces.registryUnavailable": "The workspace registry is unavailable. Choose a directory from the configured roots.",
	"mobile.workspace.useDirectory": "📁 Choose directory",
	"mobile.error.mutation": "Could not switch workspace. Check availability and whether a turn is running, then retry.",
	"mobile.error.stale": "This button is from an older card. Go back to Home or refresh the list before trying again. Nothing was changed.",
	"mobile.workspace.registeredNote": "Registered workspace · manage to rename or remove its registration.",
	"mobile.home.workspace": "Workspace",
	"mobile.home.sessions": "Recent sessions",
	"mobile.home.freshNote": "Choose a workspace or an existing session. You can browse history without continuing it.",
	"mobile.home.sessionNote": "Switching sessions or workspaces affects this Feishu chat only. Previous conversations remain saved.",
	"mobile.action.useDirectory": "Use this directory",
	"mobile.action.viewSessions": "View sessions",
	"mobile.action.new": "＋ New chat",
	"mobile.action.backWorkspaces": "← Workspaces",
	"mobile.action.backWorkspace": "← Back to workspace",
	"mobile.action.backSessions": "← Sessions",
	"mobile.workspaces.noCurrent": "No workspace selected for this chat. Choosing one is a separate action.",
	"mobile.workspaces.intro": "Chats use {name}. Choose a workspace to see its sessions; managing it does not switch chats.",
	"mobile.workspaces.query": "Search: {query}",
	"mobile.workspace.unregisteredNote": "Discovered directory · use it to pin this directory and start a new session.",
	"mobile.sessions.chatIntro": "This Feishu chat",
	"mobile.sessions.allNote": "Across DSH",
	"mobile.sessions.query": "Search: {query}",
	"mobile.history.unavailable": "The saved log could not be read. This doesn’t mean the session is empty. Nothing was changed; retry or return to the list.",
	"mobile.history.range": "Messages {from}–{to}",
	"mobile.history.note": "Preview only · reading does not change the session or its workspace. Continue explicitly when ready.",
	"mobile.history.continue": "Continue in this chat",
	"mobile.history.backSessions": "📚 Sessions",
	"mobile.history.choose": "📖 Choose a saved session",
	"mobile.history.none": "Choose an existing session to read its history. Send a message first if you have not started one.",
	"mobile.history.noMatch": "No saved session matches this search in the allowed scope.",
	"mobile.history.notFound": "That session is not available in this chat’s allowed scope.",
	"mobile.page": "Page {current}/{total} · {count} items",
	"mobile.workspaces.matching": "Workspace: {name} ({path}). To switch here, send /workspaces followed by the absolute path.",
	"mobile.workspaces.noneMatching": "No exact workspace match. Choose from the workspace list or enter the absolute directory.",
	"mobile.workspaces.directoryHint": "Choose a directory above, then send /workspaces followed by its absolute path.",
	"mobile.workspaces.ask": "Send a workspace name or part of its path in this chat to search. Your current workspace is unchanged until you switch.",
	"mobile.sessions.ask": "Send a session title, workspace or ID fragment in this chat to find a saved session. Viewing it will not change your chat binding.",
	"mobile.action.addPath": "Add directory…",
	"mobile.portal": "Workspace",
	"telemetry.understanding": "Understanding the request",
	"telemetry.tool": "Running tool: {name}",
	"telemetry.responding": "Writing the response",
	"telemetry.kind.tool": "tool",
	"mobile.live.title": "📡 Live progress",
	"mobile.live.waiting": "Your task is still running. Last progress is shown above; no new tool step has been reported yet.",
	"mobile.live.transcript": "Latest reply text",
	"mobile.live.more": "View complete history",
	"mobile.live.stop": "Stop this turn",
	"mobile.live.stopped": "No turn is currently running in this chat.",
	"mobile.live.failed": "Could not cancel: {message}",
	"mobile.live.changed": "This progress view was replaced by another turn. Reopen it from History.",
	"mobile.live.current": "Following the current run.",
	"mobile.live.unfollow": "Viewing history does not take over the task or change the binding.",
	"mobile.live.switchFailed": "Session switch did not complete",
	"mobile.history.quiet": "Reading history never resumes or changes a session.",
	"mobile.live.tool": "Running {name}",
	"mobile.live.draft": "Writing a response",
	"mobile.live.working": "Working",
	"mobile.workspace.open": "打开",
	"mobile.action.renameWorkspace": "重命名工作区",
	"mobile.workspace.nameInvalid": "工作区名称过长，请使用 100 个字符以内的名称。",
	"mobile.action.add": "添加目录",
	"mobile.history.empty": "此会话暂时没有可显示的消息。",
	"mobile.input.invalid": "Enter a non-empty value, or send another slash command to cancel.",
	"mobile.input.cancel": "Cancel input",
	"mobile.input.workspacePath": "Send an absolute directory path on the DSH host in this chat, for example /Users/you/project or ~/project. Adding it switches this chat and preserves history.",
	"mobile.input.workspaceName": "Send a new workspace name in this chat (at most 100 characters). Renaming does not move your directory or sessions.",
	"mobile.action.enterText": "Reply in this chat with a value. Other settings have not changed.",
	"card.workspace.remove": "Remove registration",
	"card.workspace.rename": "Rename",
	"mobile.command.history": "Open saved session history without changing the current conversation",
	"mobile.command.sessions": "View and switch saved sessions",
	"mobile.command.workspaces": "Browse workspaces and their sessions",
	"mobile.live.refresh": "Refresh status",
	"mobile.live.completed": "{count} completed steps",
	"mobile.live.finished": "✅ Turn finished",
	"mobile.live.noText": "Turn finished. No final text is available in this preview. Use History to review the transcript.",
	"card.button.panel": "🧭 Navigation",
	"mobile.guide.intro": "Choose a workspace, switch sessions or read saved history with the buttons below. You can also start a new conversation.",
	"mobile.guide.note": "Navigation opens here without changing the current session. You can also send /workspaces, /sessions or /history.",
	"mobile.workspace.favorite": "☆ Favorite workspace",
	"mobile.workspace.unfavorite": "★ Unfavorite"
};
const zh = {
	"mobile.home.title": "🏠 DSH",
	"mobile.home.workspace": "当前工作区",
	"mobile.home.sessions": "最近会话",
	"mobile.home.workspaces": "工作区快捷入口",
	"mobile.home.freshNote": "选择工作区或已有会话。可先读历史，不必接管会话。",
	"mobile.home.sessionNote": "切换会话或工作区只影响当前飞书聊天，原会话仍会保存。",
	"mobile.status.running": "正在执行",
	"mobile.status.ready": "当前会话",
	"mobile.status.fresh": "新会话",
	"mobile.status.workspaceSwitched": "已切换到工作区 {name}。新会话：{session}",
	"mobile.action.workspaces": "🗂 工作区",
	"mobile.action.sessions": "📚 会话",
	"mobile.action.history": "📖 历史",
	"mobile.action.manage": "管理",
	"mobile.action.useWorkspace": "切换到此工作区",
	"mobile.action.useDirectory": "使用此目录",
	"mobile.action.viewSessions": "查看会话",
	"mobile.action.sessionHome": "🏠 首页",
	"mobile.action.new": "＋ 新对话",
	"mobile.action.view": "查看",
	"mobile.action.backWorkspaces": "← 工作区列表",
	"mobile.action.backWorkspace": "← 返回工作区",
	"mobile.action.backSessions": "← 会话列表",
	"mobile.workspaces.title": "🗂 工作区",
	"mobile.workspaces.noCurrent": "当前聊天尚未选择工作区。选择工作区会单独执行，不影响其他聊天。",
	"mobile.workspaces.intro": "当前聊天使用 {name}。点击工作区查看其中会话；管理工作区不会切换聊天。",
	"mobile.workspaces.query": "搜索：{query}",
	"mobile.workspace.title": "📚 {name}",
	"mobile.workspace.sessions": "此工作区的会话",
	"mobile.workspace.noSessions": "这里还没有保存的会话。",
	"mobile.workspace.openSession": "查看历史",
	"mobile.workspace.switchSession": "切换至已选会话",
	"mobile.workspace.viewOnlyNote": "查看不会恢复或改变当前会话。准备在这里继续时再点「继续」。",
	"mobile.workspace.registeredNote": "已登记工作区 · 进入管理可重命名或移除登记。",
	"mobile.workspace.unregisteredNote": "在此目录扫码发现的文件夹 · 使用它并把目录设为当前工作区可创建新会话。",
	"mobile.sessions.chatIntro": "当前飞书聊天用过的会话",
	"mobile.sessions.allNote": "整个 DSH",
	"mobile.sessions.query": "搜索：{query}",
	"mobile.history.unavailable": "读取暂时失败，不代表这个会话没有消息。没有改变任何会话，可重试或返回列表。",
	"mobile.history.range": "第 {from}–{to} 条消息",
	"mobile.history.note": "仅预览 · 读历史不改变当前会话或工作区。准备好后再继续。",
	"mobile.history.continue": "在当前聊天继续",
	"mobile.history.backSessions": "📚 会话",
	"mobile.history.choose": "选择历史会话",
	"mobile.history.none": "请选择已有会话查看历史。还没有会话？先发一条消息开始对话。",
	"mobile.history.noMatch": "允许的范围内没有匹配的已保存会话。",
	"mobile.history.notFound": "当前聊天允许的范围内找不到这个会话。",
	"mobile.page": "第 {current}/{total} 页 · {count} 个",
	"mobile.home.noWorkspace": "未选择工作区",
	"mobile.home.chooseWorkspace": "打开工作区",
	"mobile.home.noRegistry": "请用「工作区」选择、查找或添加目录。",
	"mobile.workspace.openHistory": "📜 历史",
	"mobile.sessions.viewNamed": "👁 {title}",
	"mobile.sessions.live": "运行中",
	"mobile.sessions.current": "当前会话",
	"mobile.sessions.archived": "已归档",
	"mobile.workspaces.empty": "没有匹配的工作区。可以添加目录登记，或用查找搜索。",
	"mobile.workspaces.registryUnavailable": "工作区列表服务不可用，无需等待：可直接选择已配置的目录。",
	"mobile.workspace.useDirectory": "📁 选择目录",
	"mobile.error.mutation": "未能切换工作区。请检查工作区是否可用、会话是否仍在运行后重试。",
	"mobile.error.stale": "这张卡片的按钮已经过期。请回首页或刷新列表再试。当前会话和绑定没有改变。",
	"mobile.error.navigation": "导航失败。当前聊天和会话没有改变，请重试。",
	"mobile.new.needsWorkspace": "开始前请先选择工作区，你的消息没有被发送。",
	"mobile.new.ready": "已就绪，发送消息即可开始会话。",
	"mobile.new.restoreNote": "之前的对话都还在。可从「会话」或「历史」找到它们。",
	"mobile.new.selectWorkspace": "🗂 选择工作区",
	"mobile.new.title": "🏠 DSH · 新对话",
	"mobile.sessionRequired": "缺少会话 ID。请刷新会话列表后重试。",
	"mobile.sessions.directoryHint": "「查看」只打开详情，不接管会话。「切换到此会话」改变当前绑定，「历史」只读。",
	"mobile.sessions.searchHint": "按标题、工作区或目录查找当前聊天可用的会话。",
	"mobile.sessions.switch": "切换到此会话",
	"mobile.history.partial": "没有 ID 与“{query}”完全匹配的会话。请从列表选择一个已保存的会话。",
	"mobile.keepInput": "请输入非空搜索词，原有结果保持不变。",
	"mobile.loading": "加载中…",
	"mobile.history.title": "📖 会话历史",
	"mobile.workspaces.matching": "工作区：{name}（{path}）。如要切换，请发送 /workspaces 加绝对路径。",
	"mobile.workspaces.noneMatching": "没有完全匹配的工作区。请从工作区列表选择，或输入绝对目录路径。",
	"mobile.workspaces.directoryHint": "先在上方选择目录，再发送 /workspaces 和绝对路径，即可把此聊天切换过去。",
	"mobile.workspaces.ask": "📖 选择历史会话",
	"mobile.sessions.ask": "查找已保存的会话",
	"mobile.action.addPath": "添加目录…",
	"mobile.portal": "工作区",
	"telemetry.understanding": "正在理解任务",
	"telemetry.tool": "正在运行工具：{name}",
	"telemetry.responding": "正在生成回答",
	"telemetry.kind.tool": "工具",
	"mobile.live.title": "📡 实时进度",
	"mobile.live.waiting": "任务仍在运行。上方显示最近进展；还没有新的工具步骤上报。",
	"mobile.live.transcript": "最近回答文本",
	"mobile.live.more": "查看完整历史",
	"mobile.live.stop": "停止当前任务",
	"mobile.live.stopped": "当前聊天没有正在运行的任务。",
	"mobile.live.failed": "停止失败：{message}",
	"mobile.live.changed": "这张进度卡已被另一轮任务替换，请从历史中重新打开。",
	"mobile.live.current": "正在跟随当前运行。",
	"mobile.live.unfollow": "查看历史不会接管这个任务，也不会改变当前会话绑定。",
	"mobile.history.quiet": "读取历史不会恢复或改变这个会话。",
	"mobile.live.tool": "正在运行 {name}",
	"mobile.live.draft": "正在生成回答",
	"mobile.live.working": "正在执行",
	"mobile.workspace.open": "打开",
	"mobile.action.renameWorkspace": "重命名工作区",
	"mobile.workspace.nameInvalid": "工作区名称过长，请使用 100 个字符以内的名称。",
	"mobile.action.add": "添加目录",
	"mobile.history.empty": "此会话暂时没有可显示的消息。",
	"mobile.input.invalid": "请输入非空内容，或先发送其他斜杠命令取消填写。",
	"mobile.input.cancel": "取消输入",
	"mobile.input.workspacePath": "在聊天中发送 DSH 主机上的目录路径，例如 /Users/you/project 或 ~/project。添加后将切换当前会话并保留历史。",
	"mobile.input.workspaceName": "在当前聊天发送新的工作区名称（最多 100 个字符）。只改名字，不改目录或会话。",
	"mobile.action.enterText": "直接在聊天里发文字即可。其他参数没有改变。",
	"card.workspace.remove": "移除登记",
	"card.workspace.rename": "重命名",
	"mobile.command.history": "只读查看保存的历史，不改变当前会话",
	"mobile.command.sessions": "查看会话并选择是否切换",
	"mobile.command.workspaces": "查看工作区及其会话",
	"mobile.live.refresh": "刷新进度",
	"mobile.live.completed": "已完成 {count} 步",
	"mobile.live.finished": "✅ 本轮已结束",
	"mobile.live.noText": "本轮已结束，但当前预览没有可显示的最终文本。可以查看历史记录。",
	"card.button.panel": "🧭 导航",
	"mobile.guide.intro": "点下方按钮选择工作区、切换会话或阅读历史；也可以直接开始新对话。",
	"mobile.guide.note": "点卡片即可操作，无需输入命令。斜杠命令仍然可作快捷方式。",
	"mobile.live.switchFailed": "会话切换未完成",
	"mobile.workspace.favorite": "☆ 收藏此工作区",
	"mobile.workspace.unfavorite": "★ 取消收藏"
};
// src/i18n/index.js
/**
* The i18n engine: locale-aware message lookup with `{param}`
* interpolation — a dependency-free, typed subset of the i18next
* conventions (flat keys, interpolation tokens) sized to this plugin's
* needs.
*
* Design:
* - `en-US` is the BASE catalog and the type source of `MessageKey`; every
*   other catalog is `Record<MessageKey, string>`, so key parity is checked
*   at COMPILE time (a missing or extra translation fails `pnpm run
*   typecheck`), not just by tests.
* - Unknown keys FAIL LOUD (throw listing key + locale) — mirroring the
*   misconfiguration rule; a silent key echo would ship broken UI quietly.
* - Placeholder names must match across locales (enforced by test): a
*   translation that renames `{count}` to `{n}` breaks the call site.
* - Plurals are deliberately NOT implemented (no ICU dependency); the
*   documented extension path is `Intl.PluralRules` suffixes (`key.one` /
*   `key.other`) when a real plural need lands.
*
* @module @dsh-feishu/dsh-feishu/i18n
*/
/** Every catalog's locale → its messages. */
const CATALOGS = {
	"en-US": {
		...en,
		"common.untitled": "(untitled)",
		"card.button.stopTurn": "⏹ Stop turn",
		"card.button.copy": "📋 Copy",
		"card.button.retry": "🔁 Retry",
		"card.button.expand": "▸ Expand",
		"card.button.collapse": "▾ Collapse",
		"card.button.exportLog": "📄 Export log",
		"card.page.prev": "‹ Prev",
		"card.page.next": "Next ›",
		"card.page.prevFull": "◀️ Prev",
		"card.page.nextFull": "Next ▶️",
		"card.row.thinking": "☁️ Think · Thinking",
		"card.row.steerLine": "💬 Steer · {preview}",
		"card.sequence.think": "think",
		"card.sequence.steer": "steer",
		"card.stats.turns": "{count} turns",
		"card.stats.steps": "{count} steps",
		"card.stats.tools": "{count} tools",
		"card.stats.tokens": "input {input} · output {output}",
		"card.stats.cache": "cache {percent}% · {tokens}",
		"card.stats.context": "context {percent}%",
		"card.repo.title": "📚 Pick a project",
		"card.repo.pickedTitle": "📚 Project picked",
		"card.repo.note": "Run /repo again to change it.",
		"card.repo.placeholder": "Choose a project…",
		"card.repo.pickerIntro": "**Pick a project directory** — choose one from the dropdown, or use `/cd <path>` for a custom directory.",
		"card.repo.pickedBody": "✅ Working directory set to\n\n`{path}`",
		"card.workspace.title": "🗂️ Workspaces",
		"card.workspace.registryIntro": "**Choose a DSH workspace** — names and order match the desktop client.",
		"card.workspace.pickerIntro": "**Pick a workspace directory** — the workspace registry is unavailable, so this view has fallen back to directory discovery.",
		"card.workspace.placeholder": "Choose a workspace…",
		"card.workspace.none": "DSH has no workspaces yet. Add one to continue.",
		"card.workspace.current": "Current workspace: {path}",
		"card.workspace.favorites": "**Favorites**",
		"card.workspace.recent": "**Recently used**",
		"card.workspace.find": "🔎 Find workspace",
		"card.workspace.add": "➕ Add workspace",
		"card.workspace.managePlaceholder": "Choose a workspace to manage…",
		"card.workspace.otherPath": "📁 Enter another path",
		"card.workspace.favoriteCurrent": "☆ Favorite current",
		"card.workspace.unfavoriteCurrent": "★ Unfavorite current",
		"card.workspace.noMatch": "No workspace matches `{query}` — try part of its name or path.",
		"card.workspace.detailTitle": "🗂️ Workspace details",
		"card.workspace.unknown": "This workspace no longer exists. Return to the list and refresh it.",
		"card.workspace.statusOk": "status: ✅ directory available",
		"card.workspace.statusMissing": "status: ⚠️ directory missing or temporarily unavailable",
		"card.workspace.switch": "▶️ Switch here",
		"card.workspace.rename": "✏️ Rename",
		"card.workspace.remove": "🗑️ Remove workspace",
		"card.workspace.currentMark": "current",
		"card.workspace.sessionCount": "sessions: {count}",
		"card.status.line.working": "**… working**",
		"card.status.line.stopping": "**⏹ Stopping…**",
		"card.status.note.done": "✅ Done",
		"card.status.note.error": "⚠️ Turn failed",
		"card.status.note.stopped": "⏹ Stopped",
		"card.panel.stopTurn": "⏹ Stop current turn",
		"card.panel.retryLast": "🔁 Retry last",
		"card.panel.copyLast": "📋 Copy last",
		"card.panel.refresh": "🔄 Refresh",
		"card.details.produced": "**📎 Produced**",
		"card.details.empty": "_(no recorded args or result)_",
		"card.details.title.steer": "💬 Steer",
		"card.details.title.think": "☁️ Think",
		"card.details.title.tool": "🔧 {name}",
		"card.details.emptySteered": "_(empty steered message)_",
		"card.details.noReasoning": "_(no reasoning text)_",
		"card.details.input": "IN",
		"card.details.output": "OUT",
		"card.currentNote": "★ current: {label}",
		"card.question.selectedOption": "✅ {label}",
		"card.question.answeredNote": "Answer: {answer}",
		"card.file.receivedTitle": "📎 File received",
		"card.file.tellUnsaved": "**{name}**\n\nTell me what to do with it.",
		"card.file.tellSaved": "**{name}**\n\nSaved to `{path}` — tell me what to do with it.",
		"card.file.pending": "**{count} files awaiting your instruction.**",
		"card.status.title": "📊 dsh-feishu status",
		"card.status.app": "**app:** `{appId}`",
		"card.status.connection": "**connection:** {state}",
		"card.status.sessions": "**sessions:** {count}",
		"card.status.lastInbound": "**last inbound:** {time}",
		"card.status.never": "never",
		"card.status.conn.ready": "✅ ready",
		"card.status.conn.reconnecting": "⚠️ reconnecting",
		"card.status.conn.error": "❌ error",
		"card.status.conn.memory": "🧪 memory (test transport)",
		"card.status.conn.unknown": "❓ unknown",
		"card.approval.neededTitle": "🔐 Approval needed",
		"card.approval.allowOnce": "✅ Allow once",
		"card.approval.reject": "❌ Reject",
		"card.approval.doneTitle": "🔐 Approval",
		"card.approval.wantRunPlain": "**{tool}** wants to run.",
		"card.approval.wantRunReason": "**{tool}** wants to run:\n\n{reason}",
		"card.approval.outcome.allowedOnce": "✅ Allowed once",
		"card.approval.outcome.rejected": "❌ Rejected",
		"card.approval.outcome.unavailable": "⚠️ Unavailable",
		"card.approval.outcome.cancelled": "⏹ Cancelled",
		"card.question.title": "❓ Question",
		"card.question.planReviewTitle": "📋 Plan review",
		"card.question.freeTextHint": "Reply with your answer as a message — no options to pick from.",
		"card.question.cancel": "✖ Cancel",
		"card.question.submit": "✅ Submit",
		"card.queue.remove": "🗑️ Remove",
		"card.queue.edit": "✏️ Edit",
		"card.queue.editPlaceholder": "Edit queued text",
		"card.queue.submit": "✏️ Submit",
		"card.queue.cancel": "↩️ Cancel",
		"card.queue.steerButton": "➡️ Steer",
		"card.queue.steerUnavailable": "➡️ Steer unavailable — no turn is running.",
		"card.queue.title.editing": "Editing",
		"card.queue.title.steering": "Steering…",
		"card.queue.title.steered": "Steered",
		"card.queue.title.sent": "Sent",
		"card.queue.title.removed": "Removed",
		"card.queue.marker.steering": "💬 Steering…",
		"card.queue.marker.steered": "✅ Steered",
		"card.queue.marker.sent": "📤 Sent",
		"card.queue.marker.removed": "🗑️ Removed",
		"sessions.list.intro": "**Saved sessions** — pick one to view details and act on it.",
		"sessions.list.archivedIntro": "**Archived sessions** — RC2 preserves their history, but does not currently support unarchiving.",
		"sessions.list.toggleArchived": "🗄️ Archived",
		"sessions.list.toggleActive": "◀️ Active sessions",
		"sessions.list.find": "🔎 Find session",
		"sessions.list.title": "🗂️ Sessions",
		"sessions.list.placeholder": "Choose a session…",
		"sessions.list.switchPlaceholder": "⚡ Switch session directly",
		"sessions.list.page": "page {current}/{total} · {count} sessions",
		"sessions.list.empty": "No sessions yet — send a message to start the first one.",
		"sessions.list.emptyArchived": "No archived sessions.",
		"sessions.list.moreFiltered": "{count} more — use 🔎 Find session to reach any of them.",
		"sessions.list.noMatch": "No session matches `{query}` — try the id or part of the title.",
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
		"sessions.badge.current": "★ current",
		"sessions.badge.currentMark": "★",
		"sessions.badge.liveMark": "●",
		"sessions.badge.live": "● live",
		"sessions.badge.saved": "💾 saved",
		"sessions.detail.title": "🗂️ Session",
		"sessions.detail.cwd": "cwd: `{cwd}`",
		"sessions.detail.cwdNone": "cwd: —",
		"sessions.detail.created": "created: {age}",
		"sessions.detail.createdNone": "created: —",
		"sessions.detail.lastActivity": "last activity: {age}",
		"sessions.detail.lastActivityNone": "last activity: —",
		"sessions.detail.messages": "messages: {count}",
		"sessions.detail.lastAnswer": "**Last answer**",
		"sessions.action.resume": "▶️ Resume",
		"sessions.action.rename": "✏️ Rename",
		"sessions.action.archive": "🗄️ Archive",
		"sessions.action.fork": "⑂ Fork",
		"sessions.action.export": "📤 Export",
		"sessions.action.history": "📜 View history",
		"sessions.history.title": "📜 Session history",
		"sessions.history.page": "Page {current}/{total} · {count} messages",
		"sessions.history.empty": "This session has no messages to show yet.",
		"sessions.history.user": "🧑 You",
		"sessions.history.assistant": "🤖 Assistant",
		"sessions.history.truncated": "\n\n… message truncated.",
		"sessions.history.newer": "⬅️ Newer",
		"sessions.history.older": "Older ➡️",
		"sessions.detail.archived": "This session is archived. Its history is preserved, but RC2 cannot unarchive it yet.",
		"panel.title": "⚙️ dsh-feishu panel",
		"panel.back": "⬅ Back",
		"panel.loading": "⏳ Loading…",
		"panel.operating": "⏳ Operating…",
		"panel.cardMenu.idle": "**Idle** — send a message to start a turn.",
		"panel.cardMenu.ready": "**Ready** — the last answer is in the card above; copy or retry it.",
		"panel.cardMenu.running": "**Running** — a turn is in progress.",
		"panel.cardMenu.stopped": "**Stopped** — the last turn was interrupted.",
		"panel.dashboard.current": "Current session",
		"panel.dashboard.recent": "Recent sessions",
		"panel.context.noCwd": "No working directory — pick one with /repo or /cd first",
		"panel.context.noSession": "No session yet · `{cwd}`",
		"panel.context.session": "session `{session}` · `{cwd}`",
		"panel.context.model": "model `{model}`",
		"panel.context.permission": "permission `{permission}`",
		"panel.context.agentPreset": "mode `{preset}`",
		"panel.context.planOn": "plan mode on",
		"panel.context.contextUsage": "context {percent}%",
		"panel.context.queue": "queued {count}",
		"panel.context.pendingAttachments": "pending attachments {count}",
		"panel.planMode.plan": "🗺️ Plan mode",
		"panel.planMode.leave": "🗺️ Leave plan mode",
		"panel.renderFailedView": "⚠️ The panel view could not be rendered — see the bot log.",
		"panel.renderFailedCard": "⚠️ The panel card could not be displayed — see the bot log.",
		"panel.permission.title": "🔐 Permission presets",
		"panel.permission.placeholder": "Choose a preset…",
		"panel.permission.noneConfigured": "No presets configured on this deployment.",
		"panel.permission.noneSelected": "No preset selected yet.",
		"panel.permission.serviceUnavailable": "Permission presets are unavailable on this deployment.",
		"panel.permission.intro": "**Choose a permission preset** — sandbox mode + approval policy for this chat’s session.",
		"panel.model.title": "🤖 Model",
		"panel.model.placeholder": "Choose a model…",
		"panel.model.noneConfigured": "No models available on this deployment — use /model <provider>/<model> to set one.",
		"panel.model.noneSelected": "No model selected yet.",
		"panel.model.intro": "**Choose a model** — the pick switches THIS session’s model immediately and saves the default for new sessions.",
		"panel.agentPreset.title": "🧠 Agent mode",
		"panel.agentPreset.intro": "**Choose an Agent mode** — standard, Codex, Claude Code, and custom presets appear here. Switching starts a new conversation and keeps the current one.",
		"panel.agentPreset.noneConfigured": "No Agent modes are available on this deployment. Check the Agent preset configuration.",
		"panel.agentPreset.current": "Current mode",
		"panel.agentPreset.broken": "Unavailable",
		"panel.agentPreset.noDescription": "No description is available for this mode.",
		"panel.agentPreset.select": "Switch to this mode",
		"panel.category.session": "🧩 Session",
		"panel.category.chat": "💬 Chat",
		"panel.category.config": "🎛️ Config",
		"panel.category.diagnostics": "🩺 Diagnostics",
		"panel.category.system": "⚙️ System",
		"panel.menu.page": "Commands · page {current}/{total}",
		"panel.view.unknownSession": "(unknown)",
		"panel.input.fallback.title": "✏️ Input",
		"panel.input.fallback.hint": "Enter a value.",
		"panel.input.fallback.placeholder": "Value",
		"panel.input.fallback.submit": "Submit",
		"panel.confirm.fallback.title": "⚠️ Confirm",
		"panel.confirm.fallback.message": "Continue?",
		"panel.confirm.fallback.submit": "Confirm",
		"command.input.cd.title": "📁 Change working directory",
		"command.input.cd.hint": "Send the absolute (or `~`) path to the project directory.",
		"command.input.cd.placeholder": "e.g. /home/user/projects/demo",
		"command.input.cd.submit": "Set directory",
		"command.input.group.title": "👥 New group",
		"command.input.group.hint": "Send the group name to create and join.",
		"command.input.group.placeholder": "e.g. my team",
		"command.input.group.submit": "Create group",
		"command.input.goal.title": "🎯 Goal",
		"command.input.goal.hint": "Send the goal text for the ongoing task.",
		"command.input.goal.placeholder": "e.g. fix the build",
		"command.input.goal.submit": "Set goal",
		"command.input.feedback.title": "💬 Feedback",
		"command.input.feedback.hint": "Send your feedback text.",
		"command.input.feedback.placeholder": "Type feedback…",
		"command.input.feedback.submit": "Send feedback",
		"command.input.rename-session.title": "✏️ Rename session",
		"command.input.rename-session.hint": "Send the new title for this session.",
		"command.input.rename-session.placeholder": "New title",
		"command.input.rename-session.submit": "Rename",
		"command.input.add-workspace.title": "➕ Add workspace",
		"command.input.add-workspace.hint": "Enter an existing absolute directory path on the computer running DSH. The chat switches to it after registration.",
		"command.input.add-workspace.placeholder": "For example D:\\Projects\\my-app",
		"command.input.add-workspace.submit": "Add and switch",
		"command.input.rename-workspace.title": "✏️ Rename workspace",
		"command.input.rename-workspace.hint": "Enter a new display name. The directory path will not change.",
		"command.input.rename-workspace.placeholder": "New workspace name",
		"command.input.rename-workspace.submit": "Save name",
		"command.input.find-session.title": "🔎 Find session",
		"command.input.find-session.hint": "Send a session id or part of its title to filter the list.",
		"command.input.find-session.placeholder": "e.g. feishu-session-1 or \"old project\"",
		"command.input.find-session.submit": "Find",
		"command.input.find-workspace.title": "🔎 Find workspace",
		"command.input.find-workspace.hint": "Enter part of a workspace name or path to filter the list.",
		"command.input.find-workspace.placeholder": "e.g. project name or D:\\workspace",
		"command.input.find-workspace.submit": "Find",
		"command.confirm.clear.title": "✨ New chat",
		"command.confirm.clear.message": "Start a NEW conversation? The previous session stays saved (resumable via /sessions).",
		"command.confirm.clear.submit": "Start new chat",
		"command.confirm.compact.title": "🧹 Compact",
		"command.confirm.compact.message": "Compact older conversation history into a summary? The chat is unavailable while it runs.",
		"command.confirm.compact.submit": "Compact now",
		"command.confirm.remove-workspace.title": "🗑️ Remove workspace",
		"command.confirm.remove-workspace.message": "Remove workspace “{name}” from DSH?\n\n`{path}`\n\nIts directory and session history will not be deleted.",
		"command.confirm.remove-workspace.submit": "Remove workspace",
		"command.cmd.panel.label": "⚙️ Panel",
		"command.cmd.help.label": "❓ Help",
		"command.cmd.log.label": "📄 Export log",
		"command.cmd.group.label": "👥 New group",
		"command.cmd.cancel.label": "⏹ Stop turn",
		"command.cmd.cd.label": "📁 Change dir",
		"command.cmd.repo.label": "📚 Pick project",
		"command.cmd.workspaces.label": "🗂️ Workspaces",
		"command.cmd.status.label": "📊 Status",
		"command.cmd.feishuStatus.label": "📡 Surface status",
		"command.cmd.schedule.label": "⏰ Reminders",
		"command.cmd.model.label": "🤖 Model",
		"command.cmd.mode.label": "🧠 Agent mode",
		"command.cmd.export.label": "📤 Export",
		"command.cmd.sessions.label": "🗂️ Sessions",
		"command.cmd.resume.label": "↩️ Resume session",
		"command.cmd.clear.label": "✨ Fresh start",
		"command.cmd.new.label": "➕ New chat",
		"command.cmd.permission.label": "🔐 Permission",
		"command.cmd.compact.label": "🧹 Compact",
		"command.cmd.plan.label": "🗺️ Plan mode",
		"command.cmd.goal.label": "🎯 Goal",
		"command.cmd.feedback.label": "💬 Feedback",
		"command.help.title": "dsh-feishu commands:",
		"command.help.hint": "A bare command with optional args opens a picker/input card (same as its panel button); other slash lines are forwarded to dsh when they exist in its registry.",
		"command.help.help": "List all surface commands",
		"command.help.panel": "Open the control panel card (all commands as buttons)",
		"command.help.log": "Send the dsh-feishu log file to this chat",
		"command.help.group": "Create a group chat with you and the bot",
		"command.help.cancel": "Stop the current turn",
		"command.help.cd": "Set this chat’s working directory (session restarts in it)",
		"command.help.repo": "Pick a project directory (bare scans the default roots; /repo <path> scans that path)",
		"command.help.workspaces": "List and manage DSH workspaces; /workspaces <path> adds and switches directly",
		"command.help.status": "Show this chat’s session status",
		"command.help.feishuStatus": "Show the surface diagnostic card (connection, sessions, activity)",
		"command.help.schedule": "List active reminders for this chat",
		"command.help.model": "Switch this session’s model (bare opens the picker); /model <provider>/<model> switches directly",
		"command.help.mode": "Choose an Agent mode (standard, Codex, Claude Code, or a custom preset); switching keeps the old session and starts a new one",
		"command.help.export": "Export this chat’s session log as a file",
		"command.help.sessions": "List saved sessions and act on one in this chat",
		"command.help.resume": "Resume a saved session (bare opens the session list to pick one)",
		"command.help.clear": "Start a fresh conversation (previous session stays saved)",
		"command.help.new": "Start a new conversation (alias of /clear)",
		"command.help.goal": "Set or view the goal for a long-running task",
		"command.help.compact": "Compact older conversation history",
		"command.help.feedback": "Send feedback",
		"command.help.permission": "Switch the permission preset — sandbox mode + approval policy",
		"command.help.plan": "Enter or leave plan mode (bare toggles; /plan on|off sets it)",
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
		"command.result.stopped": "Stopped.",
		"command.info.newConversation": "New conversation started — the previous session stays saved; /sessions can resume it.",
		"command.info.noReminders": "No active reminders — ask the agent to create one (e.g. “remind me in 5 minutes”).",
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
		"outbound.producedSendFailed": "⚠️ Could not send the produced file `{path}` ({message}).",
		"config.credentialsMissing": "dsh-feishu is not configured: set FEISHU_APP_ID and FEISHU_APP_SECRET.",
		"command.error.noSessionStop": "no active session to stop.",
		"command.error.noSession": "no session yet — send a message first.",
		"command.error.turnRunning": "a turn is running — stop it first.",
		"command.error.turnRunningShort": "⚠️ a turn is running — stop it first.",
		"command.error.nothingToClear": "nothing to clear — this chat has no session yet.",
		"command.error.cmdUnavailableDeployment": "/{name} is unavailable on this deployment.",
		"command.error.cmdUnavailableRegistry": "/{name} is unavailable — the dsh command registry is not mounted.",
		"command.error.scheduleUnavailable": "schedule listing unavailable — the session query service is not mounted.",
		"command.error.scheduleFallback": "schedule listing unavailable — ask the agent to list reminders instead.",
		"command.error.modelSelectionUnavailable": "no model selection available — the agentDefaultModel service is not mounted.",
		"command.error.modelSwitchUnavailable": "model switching unavailable — the agentDefaultModel service is not mounted.",
		"command.error.exportNoSession": "no session to export yet — send a message first.",
		"command.error.exportUnavailable": "session export unavailable — the session query service is not mounted.",
		"command.error.exportFailed": "session export failed: {detail}",
		"command.error.groupCreateFailed": "group creation failed: {detail}",
		"command.error.logSendFailedDetail": "could not send the dsh-feishu log: {detail}",
		"command.error.logExportDisabled": "log export is disabled until an allowed chat/user is configured (or allowLogExport is explicitly enabled).",
		"resume.error.sessionBusy": "Session {sessionId} is already active in this chat.",
		"resume.error.sessionTurnRunning": "Session {sessionId} has an active turn — stop it in its chat first.",
		"resume.error.sessionUnavailable": "This session is not available from the current Feishu chat.",
		"resume.error.sessionInAnotherChat": "This session is already connected to another Feishu chat.",
		"panel.action.renameUnavailable": "Renaming sessions is unavailable on this deployment.",
		"panel.action.sessionNotLoaded": "This session could not be loaded — resume it before renaming.",
		"panel.action.invalidProjectPick": "Invalid project selection.",
		"panel.action.permissionPickUnavailable": "Permission pick unavailable — the bot may have restarted. Send /permission again.",
		"panel.action.modelPickUnavailable": "Model pick unavailable — the agentDefaultModel service is not mounted.",
		"panel.action.archiveUnavailable": "Archiving sessions is unavailable on this deployment.",
		"panel.action.sessionRenamed": "Renamed session {sessionId}.",
		"panel.action.sessionArchived": "Archived session {sessionId}.",
		"panel.action.renameFailed": "Rename failed: {message}",
		"panel.action.archiveFailed": "Archiving failed: {message}",
		"panel.action.workspaceRegistryUnavailable": "The DSH workspace service is unavailable on this deployment.",
		"panel.action.workspaceUnknown": "This workspace no longer exists. Refresh the list.",
		"panel.action.workspaceNameRequired": "Workspace name cannot be blank.",
		"panel.action.workspaceNameConflict": "A workspace named “{name}” already exists.",
		"panel.action.workspaceAdded": "Added and switched to workspace “{name}”: {path}",
		"panel.action.workspaceSelected": "That directory is already a DSH workspace. Switched to “{name}”: {path}",
		"panel.action.workspaceRenamed": "Renamed workspace to “{name}”.",
		"panel.action.workspaceRemoved": "Removed workspace “{name}” from DSH. Its directory and sessions were not deleted.",
		"panel.action.workspaceAddFailed": "Could not add workspace: {message}",
		"panel.action.workspaceRenameFailed": "Could not rename workspace: {message}",
		"panel.action.workspaceRemoveFailed": "Could not remove workspace: {message}",
		"panel.action.sessionForked": "Forked and switched to new session {sessionId}.",
		"panel.action.sessionForkUnavailable": "Session forking is unavailable on this deployment.",
		"panel.action.sessionForkFailed": "Could not fork session: {message}",
		"panel.action.permissionSwitchFailed": "could not switch to preset {preset}: {detail}",
		"panel.action.agentPresetUnavailable": "Agent modes are unavailable on this deployment.",
		"panel.action.agentPresetUnknown": "Agent mode “{preset}” was not found. Refresh the list and try again.",
		"panel.action.agentPresetBroken": "Agent mode “{preset}” is unavailable: {detail}",
		"panel.action.agentPresetAlreadySelected": "“{preset}” is already the current Agent mode.",
		"panel.action.agentPresetSwitched": "Switched to “{preset}” and started a new conversation. The previous session remains in the session list.",
		"preset.readOnly": "read-only",
		"preset.workspaceWrite": "workspace-write",
		"preset.dangerFullAccess": "danger-full-access",
		"preset.custom": "Custom",
		"controller.info.nothingToRetry": "Nothing to retry",
		"controller.info.nothingToRetryHint": "Nothing to retry — send a message first.",
		"controller.info.nothingToCopy": "Nothing to copy — no completed answer yet.",
		"controller.error.noTurnToStop": "No active turn to stop — the last turn already finished.",
		"controller.error.noSessionToStop": "No active session to stop — the bot may have restarted. Send a message to start fresh.",
		"controller.error.turnRunning": "a turn is running — stop it first.",
		"controller.info.compacting": "🧹 Compacting…",
		"controller.error.compactionFailed": "⚠️ Compaction failed.",
		"controller.error.compactionFailedDetails": "⚠️ Compaction failed — see the card for details",
		"controller.reminder.title": "⏰ Reminder",
		"controller.reminder.pluginNotification": "⏰ {plugin} notification",
		"controller.error.logSendFailed": "⚠️ Could not send the dsh-feishu log ({message}).",
		"result.doneTitle": "✅ Done",
		"result.failedTitle": "⚠️ Action failed",
		"gate.workingDirRequired": "⚠️ No working directory chosen yet — DSH won’t start work here until you pick one. Send /repo to choose a project, or /cd <path> to set a directory.",
		"resume.success": "Resumed session {sessionId} — send a message to continue it.",
		"resume.noCwdHint": " This chat has no working directory — pick one with /repo or /cd before sending a message.",
		"inbound.unsupportedType": "⚠️ I can’t process messages of type `{type}` yet.",
		"inbound.unavailableUploadScope": " — the Feishu app needs the im:resource:upload permission scope (developer console → Permissions).",
		"inbound.folderNote": " Folder contents cannot be downloaded via the API — please send the files individually or as a zip archive instead.",
		"inbound.pendingLimit": "At most {limit} files can wait for an instruction. {dropped} new file(s) were not downloaded; send an instruction, then resend them.",
		"command.unknown": "Unknown command {line} — send /help to list commands.",
		"queue.alreadyConsumed": "⚠️ That queued message was already consumed.",
		"queue.full": "⚠️ This chat already has {limit} messages waiting. Let one finish or remove a queued message, then try again.",
		"status.none": "(none)",
		"status.notConfigured": "(not configured)",
		"status.noPrompt": "(no prompt)",
		"status.effortSuffix": " · effort {effort}",
		"error.turnFailed": "⚠️ Turn failed: {error}",
		"error.unknown": "unknown error",
		"error.unspecified": "The turn failed with an unspecified error."
	},
	"zh-CN": {
		...zh,
		"common.untitled": "（未命名）",
		"card.button.stopTurn": "⏹ 停止回复",
		"card.button.copy": "📋 复制",
		"card.button.retry": "🔁 重试",
		"card.button.expand": "▸ 展开",
		"card.button.collapse": "▾ 收起",
		"card.button.exportLog": "📄 导出日志",
		"card.page.prev": "‹ 上一页",
		"card.page.next": "下一页 ›",
		"card.page.prevFull": "◀️ 上一页",
		"card.page.nextFull": "下一页 ▶️",
		"card.row.thinking": "☁️ 思考 · 思考中",
		"card.row.steerLine": "💬 插话 · {preview}",
		"card.sequence.think": "思考",
		"card.sequence.steer": "插话",
		"card.stats.turns": "{count} 轮",
		"card.stats.steps": "{count} 步",
		"card.stats.tools": "{count} 次工具",
		"card.stats.tokens": "输入 {input} · 输出 {output}",
		"card.stats.cache": "缓存 {percent}% · {tokens}",
		"card.stats.context": "上下文 {percent}%",
		"card.repo.title": "📚 选择项目",
		"card.repo.pickedTitle": "📚 已选定项目",
		"card.repo.note": "再次运行 /repo 可更换项目。",
		"card.repo.placeholder": "请选择项目…",
		"card.repo.pickerIntro": "**选择项目目录** —— 从下拉列表中选择，或使用 `/cd <路径>` 指定自定义目录。",
		"card.repo.pickedBody": "✅ 工作目录已设置为\n\n`{path}`",
		"card.workspace.title": "🗂️ 工作区管理",
		"card.workspace.registryIntro": "**选择 DSH 工作区** —— 名称和顺序与桌面端保持一致。",
		"card.workspace.pickerIntro": "**选择工作区目录** —— 当前部署没有工作区注册表，已降级为目录选择。",
		"card.workspace.placeholder": "请选择工作区…",
		"card.workspace.none": "DSH 中还没有工作区，请先添加一个。",
		"card.workspace.current": "当前工作区：{path}",
		"card.workspace.favorites": "**收藏的工作区**",
		"card.workspace.recent": "**最近使用**",
		"card.workspace.find": "🔎 查找工作区",
		"card.workspace.add": "➕ 添加工作区",
		"card.workspace.managePlaceholder": "选择要管理的工作区…",
		"card.workspace.otherPath": "📁 输入其他路径",
		"card.workspace.favoriteCurrent": "☆ 收藏当前工作区",
		"card.workspace.unfavoriteCurrent": "★ 取消收藏当前工作区",
		"card.workspace.noMatch": "没有匹配 `{query}` 的工作区，请尝试输入名称或路径的一部分。",
		"card.workspace.detailTitle": "🗂️ 工作区详情",
		"card.workspace.unknown": "该工作区已不存在，请返回列表刷新。",
		"card.workspace.statusOk": "状态：✅ 目录正常",
		"card.workspace.statusMissing": "状态：⚠️ 目录不存在或暂时不可访问",
		"card.workspace.switch": "▶️ 切换到这里",
		"card.workspace.rename": "✏️ 重命名",
		"card.workspace.remove": "🗑️ 移除工作区",
		"card.workspace.currentMark": "当前",
		"card.workspace.sessionCount": "会话数：{count}",
		"card.status.line.working": "**… 处理中**",
		"card.status.line.stopping": "**⏹ 正在停止…**",
		"card.status.note.done": "✅ 完成",
		"card.status.note.error": "⚠️ 回复失败",
		"card.status.note.stopped": "⏹ 已停止",
		"card.panel.stopTurn": "⏹ 停止当前回复",
		"card.panel.retryLast": "🔁 重试上次",
		"card.panel.copyLast": "📋 复制上次",
		"card.panel.refresh": "🔄 刷新",
		"card.details.produced": "**📎 产出**",
		"card.details.empty": "_（无已记录的参数或结果）_",
		"card.details.title.steer": "💬 插话",
		"card.details.title.think": "☁️ 思考",
		"card.details.title.tool": "🔧 {name}",
		"card.details.emptySteered": "_（空的插话内容）_",
		"card.details.noReasoning": "_（无思考文本）_",
		"card.details.input": "输入",
		"card.details.output": "输出",
		"card.currentNote": "★ 当前：{label}",
		"card.question.selectedOption": "✅ {label}",
		"card.question.answeredNote": "回答：{answer}",
		"card.file.receivedTitle": "📎 收到文件",
		"card.file.tellUnsaved": "**{name}**\n\n告诉我如何处理它。",
		"card.file.tellSaved": "**{name}**\n\n已保存到 `{path}` —— 告诉我如何处理它。",
		"card.file.pending": "**{count} 个文件等待你的指示。**",
		"card.status.title": "📊 dsh-feishu 状态",
		"card.status.app": "**应用:** `{appId}`",
		"card.status.connection": "**连接:** {state}",
		"card.status.sessions": "**会话数:** {count}",
		"card.status.lastInbound": "**最近消息:** {time}",
		"card.status.never": "从未",
		"card.status.conn.ready": "✅ 正常",
		"card.status.conn.reconnecting": "⚠️ 重连中",
		"card.status.conn.error": "❌ 错误",
		"card.status.conn.memory": "🧪 内存（测试传输）",
		"card.status.conn.unknown": "❓ 未知",
		"card.approval.neededTitle": "🔐 需要批准",
		"card.approval.allowOnce": "✅ 允许一次",
		"card.approval.reject": "❌ 拒绝",
		"card.approval.doneTitle": "🔐 批准",
		"card.question.title": "❓ 提问",
		"card.question.planReviewTitle": "📋 计划待审",
		"card.question.freeTextHint": "没有可选项 —— 请直接以消息形式回复你的答案。",
		"card.question.cancel": "✖ 取消",
		"card.question.submit": "✅ 提交",
		"card.queue.remove": "🗑️ 移除",
		"card.queue.edit": "✏️ 编辑",
		"card.queue.editPlaceholder": "编辑排队文本",
		"card.queue.submit": "✏️ 提交",
		"card.queue.cancel": "↩️ 取消",
		"card.queue.steerButton": "➡️ 插话",
		"card.queue.steerUnavailable": "➡️ 无法插话 —— 当前没有正在运行的回复。",
		"card.queue.title.editing": "编辑中",
		"card.queue.title.steering": "插话中…",
		"card.queue.title.steered": "已插话",
		"card.queue.title.sent": "已发送",
		"card.queue.title.removed": "已移除",
		"card.queue.marker.steering": "💬 插话中…",
		"card.queue.marker.steered": "✅ 已插话",
		"card.queue.marker.sent": "📤 已发送",
		"card.queue.marker.removed": "🗑️ 已移除",
		"sessions.list.intro": "**已保存的会话** —— 选择一个查看详情并操作。",
		"sessions.list.archivedIntro": "**已归档的会话** —— 归档由 RC2 原生存储永久保留，但当前版本不支持取消归档。",
		"sessions.list.toggleArchived": "🗄️ 归档列表",
		"sessions.list.toggleActive": "◀️ 进行中的会话",
		"sessions.list.find": "🔎 查找会话",
		"sessions.list.title": "🗂️ 会话管理",
		"sessions.list.placeholder": "请选择会话…",
		"sessions.list.switchPlaceholder": "⚡ 选择会话直接切换",
		"sessions.list.page": "第 {current}/{total} 页 · 共 {count} 个会话",
		"sessions.list.empty": "还没有会话 —— 发送一条消息开始第一个会话。",
		"sessions.list.emptyArchived": "没有已归档的会话。",
		"sessions.list.moreFiltered": "还有 {count} 个 —— 使用 🔎 查找会话 定位它们。",
		"sessions.list.noMatch": "没有匹配 `{query}` 的会话 —— 请尝试会话 id 或标题的一部分。",
		"sessions.scope.title": "**显示范围**",
		"sessions.scope.all": "全部会话",
		"sessions.scope.workspace": "当前工作区",
		"sessions.scope.chat": "当前飞书聊天",
		"sessions.scope.activeAll": "正在显示 DSH 中的全部会话。",
		"sessions.scope.activeWorkspace": "正在显示工作区 `{path}` 中的会话。",
		"sessions.scope.workspaceFallback": "尚未选择工作区，已改为显示当前飞书聊天使用过的会话。",
		"sessions.scope.activeChat": "正在显示当前飞书聊天使用过的会话。",
		"sessions.degraded.thisChat": "当前聊天",
		"sessions.degraded.chat": "聊天 {chat}",
		"sessions.age.justNow": "刚刚",
		"sessions.age.minutes": "{count} 分钟前",
		"sessions.age.hours": "{count} 小时前",
		"sessions.age.days": "{count} 天前",
		"sessions.badge.current": "★ 当前",
		"sessions.badge.currentMark": "★",
		"sessions.badge.liveMark": "●",
		"sessions.badge.live": "● 存活",
		"sessions.badge.saved": "💾 已保存",
		"sessions.detail.title": "🗂️ 会话管理",
		"sessions.detail.cwd": "工作目录：`{cwd}`",
		"sessions.detail.cwdNone": "工作目录：—",
		"sessions.detail.created": "创建于：{age}",
		"sessions.detail.createdNone": "创建于：—",
		"sessions.detail.lastActivity": "最近活动：{age}",
		"sessions.detail.lastActivityNone": "最近活动：—",
		"sessions.detail.messages": "消息数：{count}",
		"sessions.detail.lastAnswer": "**上一个回答**",
		"sessions.action.resume": "▶️ 继续会话",
		"sessions.action.rename": "✏️ 重命名",
		"sessions.action.archive": "🗄️ 归档",
		"sessions.action.fork": "⑂ 分叉会话",
		"sessions.action.export": "📤 导出会话",
		"sessions.action.history": "📜 查看历史",
		"sessions.history.title": "📜 会话历史",
		"sessions.history.page": "第 {current}/{total} 页 · 共 {count} 条消息",
		"sessions.history.empty": "这个会话还没有可显示的消息。",
		"sessions.history.user": "🧑 你",
		"sessions.history.assistant": "🤖 助手",
		"sessions.history.truncated": "\n\n… 消息过长，后面已截断。",
		"sessions.history.newer": "⬅️ 较新",
		"sessions.history.older": "更早 ➡️",
		"sessions.detail.archived": "该会话已归档；历史仍保留，但 RC2 暂不支持取消归档。",
		"panel.title": "⚙️ dsh-feishu 面板",
		"panel.back": "⬅ 返回",
		"panel.loading": "⏳ 加载中…",
		"panel.operating": "⏳ 处理中…",
		"panel.cardMenu.idle": "**空闲** —— 发送一条消息开始对话。",
		"panel.cardMenu.ready": "**就绪** —— 最新回答在上方卡片中，可复制或重试。",
		"panel.cardMenu.running": "**运行中** —— 有回复正在进行。",
		"panel.cardMenu.stopped": "**已停止** —— 上一次回复被中断。",
		"panel.dashboard.current": "当前会话",
		"panel.dashboard.recent": "最近会话",
		"panel.context.noCwd": "尚未选择工作目录 —— 请先通过 /repo 或 /cd 选择",
		"panel.context.noSession": "还没有会话 · `{cwd}`",
		"panel.context.session": "会话 `{session}` · `{cwd}`",
		"panel.context.model": "模型 `{model}`",
		"panel.context.permission": "权限 `{permission}`",
		"panel.context.agentPreset": "模式 `{preset}`",
		"panel.context.planOn": "计划模式开启",
		"panel.context.contextUsage": "上下文 {percent}%",
		"panel.context.queue": "排队 {count}",
		"panel.context.pendingAttachments": "待发送附件 {count}",
		"panel.planMode.plan": "🗺️ 计划模式",
		"panel.planMode.leave": "🗺️ 退出计划模式",
		"panel.renderFailedView": "⚠️ 面板视图渲染失败 —— 请查看机器人日志。",
		"panel.renderFailedCard": "⚠️ 面板卡片无法显示 —— 请查看机器人日志。",
		"panel.permission.title": "🔐 权限预设",
		"panel.permission.placeholder": "请选择预设…",
		"panel.permission.noneConfigured": "当前部署未配置权限预设。",
		"panel.permission.noneSelected": "尚未选择预设。",
		"panel.permission.serviceUnavailable": "权限预设在此部署上不可用。",
		"panel.permission.intro": "**选择权限预设** —— 决定该聊天会话的沙箱模式与审批策略。",
		"panel.model.title": "🤖 模型",
		"panel.model.placeholder": "请选择模型…",
		"panel.model.noneConfigured": "当前部署没有可用模型 —— 使用 /model <provider>/<model> 设置一个。",
		"panel.model.noneSelected": "尚未选择模型。",
		"panel.model.intro": "**选择模型** —— 选择会立即切换当前会话的模型，并保存为新会话的默认值。",
		"panel.agentPreset.title": "🧠 Agent 模式",
		"panel.agentPreset.intro": "**选择 Agent 模式** —— 标准、Codex、Claude Code 和自定义预设都会显示在这里。切换后会开启新会话，当前会话仍会保留。",
		"panel.agentPreset.noneConfigured": "当前部署没有可用的 Agent 模式，请检查 Agent preset 配置。",
		"panel.agentPreset.current": "当前模式",
		"panel.agentPreset.broken": "不可用",
		"panel.agentPreset.noDescription": "此模式没有附加说明。",
		"panel.agentPreset.select": "切换到此模式",
		"panel.category.session": "🧩 会话",
		"panel.category.chat": "💬 聊天",
		"panel.category.config": "🎛️ 配置",
		"panel.category.diagnostics": "🩺 诊断",
		"panel.category.system": "⚙️ 系统",
		"panel.menu.page": "功能 · 第 {current}/{total} 页",
		"panel.view.unknownSession": "（未知）",
		"panel.input.fallback.title": "✏️ 输入",
		"panel.input.fallback.hint": "请输入内容。",
		"panel.input.fallback.placeholder": "值",
		"panel.input.fallback.submit": "提交",
		"panel.confirm.fallback.title": "⚠️ 确认",
		"panel.confirm.fallback.message": "继续吗？",
		"panel.confirm.fallback.submit": "确认",
		"command.input.cd.title": "📁 更改工作目录",
		"command.input.cd.hint": "发送项目的绝对路径（或以 `~` 开头）。",
		"command.input.cd.placeholder": "例如 /home/user/projects/demo",
		"command.input.cd.submit": "设置目录",
		"command.input.group.title": "👥 新建群组",
		"command.input.group.hint": "发送要创建并加入的群组名称。",
		"command.input.group.placeholder": "例如 我的团队",
		"command.input.group.submit": "创建群组",
		"command.input.goal.title": "🎯 目标",
		"command.input.goal.hint": "发送当前任务的目标描述。",
		"command.input.goal.placeholder": "例如 修复构建",
		"command.input.goal.submit": "设置目标",
		"command.input.feedback.title": "💬 反馈",
		"command.input.feedback.hint": "发送你的反馈内容。",
		"command.input.feedback.placeholder": "输入反馈…",
		"command.input.feedback.submit": "发送反馈",
		"command.input.rename-session.title": "✏️ 重命名会话",
		"command.input.rename-session.hint": "发送该会话的新标题。",
		"command.input.rename-session.placeholder": "新标题",
		"command.input.rename-session.submit": "重命名",
		"command.input.add-workspace.title": "➕ 添加工作区",
		"command.input.add-workspace.hint": "输入 DSH 所在电脑上已经存在的绝对目录路径。添加后会自动切换到该工作区。",
		"command.input.add-workspace.placeholder": "例如 D:\\Projects\\my-app",
		"command.input.add-workspace.submit": "添加并切换",
		"command.input.rename-workspace.title": "✏️ 重命名工作区",
		"command.input.rename-workspace.hint": "输入新的工作区显示名称；目录路径不会改变。",
		"command.input.rename-workspace.placeholder": "新的工作区名称",
		"command.input.rename-workspace.submit": "保存名称",
		"command.input.find-session.title": "🔎 查找会话",
		"command.input.find-session.hint": "发送会话 id 或标题的一部分来过滤列表。",
		"command.input.find-session.placeholder": "例如 feishu-session-1 或 \"旧项目\"",
		"command.input.find-session.submit": "查找",
		"command.input.find-workspace.title": "🔎 查找工作区",
		"command.input.find-workspace.hint": "输入工作区名称或路径的一部分来过滤列表。",
		"command.input.find-workspace.placeholder": "例如 项目名称 或 D:\\workspace",
		"command.input.find-workspace.submit": "查找",
		"command.confirm.clear.title": "✨ 新对话",
		"command.confirm.clear.message": "开始一个新的对话？之前的会话仍会保留（可通过 /sessions 继续）。",
		"command.confirm.clear.submit": "开始新对话",
		"command.confirm.compact.title": "🧹 压缩",
		"command.confirm.compact.message": "将较早的对话历史压缩成摘要？压缩期间该聊天不可用。",
		"command.confirm.compact.submit": "立即压缩",
		"command.confirm.remove-workspace.title": "🗑️ 移除工作区",
		"command.confirm.remove-workspace.message": "确定从 DSH 移除工作区“{name}”吗？\n\n`{path}`\n\n目录文件和会话历史不会被删除。",
		"command.confirm.remove-workspace.submit": "确认移除",
		"command.cmd.panel.label": "⚙️ 面板",
		"command.cmd.help.label": "❓ 帮助",
		"command.cmd.log.label": "📄 导出日志",
		"command.cmd.group.label": "👥 新建群组",
		"command.cmd.cancel.label": "⏹ 停止回复",
		"command.cmd.cd.label": "📁 更改目录",
		"command.cmd.repo.label": "📚 选择项目",
		"command.cmd.workspaces.label": "🗂️ 选择工作区",
		"command.cmd.status.label": "📊 会话状态",
		"command.cmd.feishuStatus.label": "📡 插件状态",
		"command.cmd.schedule.label": "⏰ 提醒",
		"command.cmd.model.label": "🤖 模型",
		"command.cmd.mode.label": "🧠 Agent 模式",
		"command.cmd.export.label": "📤 导出会话",
		"command.cmd.sessions.label": "🗂️ 会话管理",
		"command.cmd.resume.label": "↩️ 继续会话",
		"command.cmd.clear.label": "✨ 新对话",
		"command.cmd.new.label": "➕ 新聊天",
		"command.cmd.permission.label": "🔐 权限",
		"command.cmd.compact.label": "🧹 压缩",
		"command.cmd.plan.label": "🗺️ 计划模式",
		"command.cmd.goal.label": "🎯 目标",
		"command.cmd.feedback.label": "💬 反馈",
		"command.help.title": "dsh-feishu 命令：",
		"command.help.hint": "不带参数的命令会打开选择/输入卡片（与面板按钮一致）；其余斜杠命令若存在于 dsh 注册表中则透传。",
		"command.help.help": "列出所有界面命令",
		"command.help.panel": "打开控制面板卡片（所有命令以按钮形式展示）",
		"command.help.log": "将 dsh-feishu 日志文件发送到此聊天",
		"command.help.group": "创建包含你和机器人的群聊",
		"command.help.cancel": "停止当前回复",
		"command.help.cd": "设置本聊天的工作目录（会话将在此重启）",
		"command.help.repo": "选择项目目录（不带参数扫描默认根；/repo <路径> 扫描该路径）",
		"command.help.workspaces": "列出并管理 DSH 工作区；/workspaces <路径> 可直接添加并切换",
		"command.help.status": "显示本聊天的会话状态",
		"command.help.feishuStatus": "显示界面诊断卡片（连接、会话、活动）",
		"command.help.schedule": "列出本聊天的活跃提醒",
		"command.help.model": "切换本会话的模型（不带参数打开选择器）；/model <provider>/<model> 直接切换",
		"command.help.mode": "选择 Agent 模式（标准、Codex、Claude Code 或自定义预设）；切换时保留旧会话并开启新会话",
		"command.help.export": "将本聊天的会话日志导出为文件",
		"command.help.sessions": "列出已保存的会话并在此聊天中操作",
		"command.help.resume": "继续一个已保存的会话（不带参数打开会话列表选择）",
		"command.help.clear": "开始全新的对话（之前的会话保持已保存）",
		"command.help.new": "开始新对话（/clear 的别名）",
		"command.help.goal": "设置或查看长期任务的目标",
		"command.help.compact": "压缩较早的对话历史",
		"command.help.feedback": "发送反馈",
		"command.help.permission": "切换权限预设 —— 沙箱模式 + 审批策略",
		"command.help.plan": "进入或退出计划模式（不带参数切换；/plan on|off 显式设置）",
		"command.status.chat": "聊天：{id}",
		"command.status.session": "会话：{id}",
		"command.status.sessionNone": "（还没有）",
		"command.status.workspace": "工作区：{workspace}",
		"command.status.model": "模型：{model}",
		"command.status.mode": "Agent 模式：{mode}",
		"command.status.unknown": "（未选择）",
		"command.status.agent": "代理：{state}",
		"command.status.agentLive": "运行中",
		"command.status.agentIdle": "空闲",
		"command.status.lastOutput": "最后输出：{summary}",
		"command.status.lastOutputNone": "（无）",
		"command.status.lastOutputChars": "{count} 字符",
		"command.status.mentionMode": "提及模式：{mode}",
		"command.status.mention.always": "总是",
		"command.status.mention.never": "从不",
		"command.status.mention.ambient": "环境",
		"command.status.mention.topic": "话题",
		"command.schedule.title": "活跃提醒：",
		"command.schedule.rule.after": "{seconds} 秒后",
		"command.schedule.rule.at": "于 {at}",
		"command.schedule.rule.every": "每 {seconds} 秒",
		"command.schedule.rule.daily": "每天 {time}（{timeZone}）",
		"command.schedule.rule.weekly": "每周 {weekdays} {time}（{timeZone}）",
		"command.schedule.rule.cron": "Cron {expression}（{timeZone}）",
		"command.schedule.weekday.1": "周一",
		"command.schedule.weekday.2": "周二",
		"command.schedule.weekday.3": "周三",
		"command.schedule.weekday.4": "周四",
		"command.schedule.weekday.5": "周五",
		"command.schedule.weekday.6": "周六",
		"command.schedule.weekday.7": "周日",
		"command.schedule.state.scheduled": "待执行",
		"command.schedule.state.overdue": "已到期",
		"command.result.stopped": "已停止。",
		"command.info.newConversation": "已开始新对话 —— 之前的会话仍保留；可用 /sessions 继续它。",
		"command.info.noReminders": "暂无提醒 —— 让代理创建一个（如“5 分钟后提醒我”）。",
		"command.error.noSessionStop": "没有活跃会话可停止。",
		"command.error.noSession": "还没有会话 —— 请先发送一条消息。",
		"command.error.turnRunning": "有回复正在运行 —— 请先停止它。",
		"command.error.turnRunningShort": "⚠️ 有回复正在运行 —— 请先停止它。",
		"command.error.nothingToClear": "无可清除内容 —— 该聊天还没有会话。",
		"command.error.scheduleUnavailable": "无法列出提醒 —— 未挂载会话查询服务。",
		"command.error.scheduleFallback": "无法列出提醒 —— 请让代理代为查询提醒。",
		"command.error.modelSelectionUnavailable": "无模型选择信息 —— 未挂载 agentDefaultModel 服务。",
		"command.error.modelSwitchUnavailable": "无法切换模型 —— 未挂载 agentDefaultModel 服务。",
		"command.error.exportNoSession": "尚无可导出的会话 —— 请先发送一条消息。",
		"command.error.exportUnavailable": "无法导出会话 —— 未挂载会话查询服务。",
		"panel.action.renameUnavailable": "当前部署不支持重命名会话。",
		"panel.action.sessionNotLoaded": "该会话无法加载 —— 请先继续它再重命名。",
		"panel.action.invalidProjectPick": "无效的项目选择。",
		"panel.action.permissionPickUnavailable": "无法选择权限预设 —— 机器人可能已重启。请重新发送 /permission。",
		"panel.action.modelPickUnavailable": "无法选择模型 —— 未挂载 agentDefaultModel 服务。",
		"panel.action.archiveUnavailable": "当前部署不支持归档会话。",
		"panel.action.sessionRenamed": "会话 {sessionId} 已重命名。",
		"panel.action.sessionArchived": "会话 {sessionId} 已归档。",
		"panel.action.renameFailed": "重命名失败：{message}",
		"panel.action.archiveFailed": "归档失败：{message}",
		"panel.action.workspaceRegistryUnavailable": "当前部署没有可用的 DSH 工作区服务。",
		"panel.action.workspaceUnknown": "该工作区已不存在，请刷新列表。",
		"panel.action.workspaceNameRequired": "工作区名称不能为空。",
		"panel.action.workspaceNameConflict": "已经存在名为“{name}”的工作区。",
		"panel.action.workspaceAdded": "已添加并切换到工作区“{name}”：{path}",
		"panel.action.workspaceSelected": "该目录已经是 DSH 工作区，现已切换到“{name}”：{path}",
		"panel.action.workspaceRenamed": "工作区已重命名为“{name}”。",
		"panel.action.workspaceRemoved": "已从 DSH 移除工作区“{name}”；目录和会话数据均未删除。",
		"panel.action.workspaceAddFailed": "添加工作区失败：{message}",
		"panel.action.workspaceRenameFailed": "重命名工作区失败：{message}",
		"panel.action.workspaceRemoveFailed": "移除工作区失败：{message}",
		"panel.action.sessionForked": "已分叉并切换到新会话 {sessionId}。",
		"panel.action.sessionForkUnavailable": "当前部署不支持分叉会话。",
		"panel.action.sessionForkFailed": "分叉会话失败：{message}",
		"panel.action.permissionSwitchFailed": "无法切换到预设 {preset}：{detail}",
		"panel.action.agentPresetUnavailable": "当前部署没有可用的 Agent 模式服务。",
		"panel.action.agentPresetUnknown": "找不到 Agent 模式“{preset}”，请刷新列表后重试。",
		"panel.action.agentPresetBroken": "Agent 模式“{preset}”当前不可用：{detail}",
		"panel.action.agentPresetAlreadySelected": "当前已经是“{preset}”模式。",
		"panel.action.agentPresetSwitched": "已切换到“{preset}”模式并开启新会话；原会话仍保留在会话列表中。",
		"preset.readOnly": "只读",
		"preset.workspaceWrite": "工作区可写",
		"preset.dangerFullAccess": "完全访问",
		"preset.custom": "自定义",
		"controller.info.nothingToRetry": "没有可重试的内容",
		"controller.info.nothingToRetryHint": "没有可重试的回复 —— 请先发送一条消息。",
		"controller.info.nothingToCopy": "没有可复制的回答 —— 回答尚未生成。",
		"controller.error.noTurnToStop": "没有可停止的回复 —— 上一次回复已经结束。",
		"controller.error.noSessionToStop": "没有可停止的会话 —— 机器人可能已重启。请发送一条消息重新开始。",
		"controller.error.turnRunning": "有回复正在运行 —— 请先停止它。",
		"controller.info.compacting": "🧹 压缩中…",
		"controller.error.compactionFailed": "⚠️ 压缩失败。",
		"controller.error.compactionFailedDetails": "⚠️ 压缩失败 —— 详情见卡片",
		"controller.reminder.title": "⏰ 提醒",
		"controller.reminder.pluginNotification": "⏰ {plugin} 通知",
		"controller.error.logSendFailed": "⚠️ 无法发送 dsh-feishu 日志（{message}）。",
		"card.approval.wantRunPlain": "**{tool}** 想要执行。",
		"card.approval.wantRunReason": "**{tool}** 想要执行：\n\n{reason}",
		"card.approval.outcome.allowedOnce": "✅ 已允许一次",
		"card.approval.outcome.rejected": "❌ 已拒绝",
		"card.approval.outcome.unavailable": "⚠️ 不可用",
		"card.approval.outcome.cancelled": "⏹ 已取消",
		"command.info.exportedEvents": "已导出 {count} 条事件到 {file}。",
		"command.info.logSent": "已发送 dsh-feishu 日志（{count} 字节）。",
		"command.info.groupCreated": "群组已创建：{name}（{chatId}）",
		"command.info.modelSet": "模型已设为 {selection}（当前会话 + 默认值）。",
		"command.info.permissionSwitched": "权限预设已切换为 {preset}。",
		"command.info.cwdSetRestart": "工作目录已设为 {path}（下一条消息将重启会话）。",
		"command.info.workspaceFavorited": "已收藏工作区：{path}",
		"command.info.workspaceUnfavorited": "已取消收藏工作区：{path}",
		"command.info.planOn": "计划模式已开启。使用 /plan off 关闭。",
		"command.info.planOff": "计划模式已关闭。",
		"command.info.planEnterNextStep": "正在进入计划模式（下一步生效）。使用 /plan off 关闭。",
		"command.info.planLeaveNextStep": "正在退出计划模式（下一步生效）。",
		"command.info.planAlreadyActive": "计划模式已经开启。",
		"command.info.planAlreadyInactive": "计划模式已经关闭。",
		"command.info.planEntryCancelled": "已取消进入计划模式。",
		"command.info.modelLine": "模型：{selection}{effort}",
		"resume.error.failed": "无法恢复会话 {sessionId}：{detail}",
		"panel.operation.failed": "操作失败：{detail}",
		"tool.title.search": "搜索",
		"tool.title.read": "读取",
		"tool.title.bash": "命令行",
		"tool.title.write": "写入",
		"tool.title.edit": "编辑",
		"tool.title.code": "运行代码",
		"tool.title.other": "工具调用",
		"tool.title.inspect": "检查",
		"tool.title.runCordis": "运行 Cordis 插件",
		"tool.title.stopCordis": "停止 Cordis 插件",
		"tool.title.removeCordis": "移除 Cordis 插件",
		"tool.title.pwsh": "PowerShell",
		"tool.title.readJob": "读取后台任务",
		"tool.title.listJobs": "列出后台任务",
		"tool.title.killJob": "终止后台任务",
		"outbound.sendingFile": "正在发送 {name}：",
		"outbound.sent": "已将文件发送到飞书聊天。",
		"outbound.sentNamed": "已将 {name} 发送到飞书聊天。",
		"outbound.producedSendFailed": "⚠️ 无法发送产出文件 `{path}`（{message}）。",
		"config.credentialsMissing": "dsh-feishu 尚未配置，请设置 FEISHU_APP_ID 和 FEISHU_APP_SECRET。",
		"command.error.cmdUnavailableDeployment": "/{name} 在当前部署上不可用。",
		"command.error.cmdUnavailableRegistry": "/{name} 不可用 —— 未挂载 dsh 命令注册表。",
		"command.error.exportFailed": "会话导出失败：{detail}",
		"command.error.groupCreateFailed": "群组创建失败：{detail}",
		"command.error.logSendFailedDetail": "无法发送 dsh-feishu 日志：{detail}",
		"command.error.logExportDisabled": "日志导出已禁用；请先配置允许的会话/用户，或显式启用 allowLogExport。",
		"resume.error.sessionBusy": "会话 {sessionId} 已在该聊天中激活。",
		"resume.error.sessionTurnRunning": "会话 {sessionId} 有回复正在运行 —— 请先在其聊天中停止。",
		"resume.error.sessionUnavailable": "当前飞书聊天无权访问这个会话。",
		"resume.error.sessionInAnotherChat": "这个会话已经连接到另一个飞书聊天。",
		"status.none": "（无）",
		"status.notConfigured": "（未配置）",
		"status.noPrompt": "（无目标）",
		"status.effortSuffix": " · 推理力度 {effort}",
		"result.doneTitle": "✅ 完成",
		"result.failedTitle": "⚠️ 操作失败",
		"gate.workingDirRequired": "⚠️ 尚未选择工作目录 —— 在选择之前 DSH 不会在这里开工。发送 /repo 选择项目，或发送 /cd <路径> 设置目录。",
		"resume.success": "已继续会话 {sessionId} —— 发送一条消息即可继续。",
		"resume.noCwdHint": " 该聊天还没有工作目录 —— 请在发送消息前用 /repo 或 /cd 选择。",
		"inbound.unsupportedType": "⚠️ 我还不能处理 `{type}` 类型的消息。",
		"inbound.unavailableUploadScope": " —— 飞书应用需要 im:resource:upload 权限范围（开发者控制台 → 权限）。",
		"inbound.folderNote": " API 无法下载文件夹内容 —— 请改为逐个发送文件或打包成 zip 归档。",
		"inbound.pendingLimit": "最多可有 {limit} 个文件等待指示。本次有 {dropped} 个文件未下载；请先发送处理指示，再重新发送这些文件。",
		"command.unknown": "未知命令 {line} —— 发送 /help 查看命令列表。",
		"queue.alreadyConsumed": "⚠️ 那条排队的消息已被处理。",
		"queue.full": "⚠️ 当前聊天已有 {limit} 条消息等待处理。请等待一条完成或移除排队消息后再试。",
		"error.turnFailed": "⚠️ 回复失败：{error}",
		"error.unknown": "未知错误",
		"error.unspecified": "该次回复因未指明的错误而失败。"
	}
};
/**
* Substitute `{name}` tokens with the given params. A token without a
* param is left verbatim so the breakage is visible in the UI instead of
* silently vanishing.
* @param value - the template with `{name}` tokens.
* @param params - values to substitute (stringified as-is).
* @returns the substituted string.
*/
function interpolate(value, params) {
	return value.replace(/\{(\w+)\}/g, (token, name) => name in params ? String(params[name]) : token);
}
/**
* Build a translator bound to one locale. The returned function is the only
* seam UI code needs; construction validates the locale against the shipped
* catalogs so a typo fails at boot, not mid-render.
* @param locale - the locale to translate into.
* @returns the translator for that locale.
* @throws when no catalog exists for the locale.
*/
function createTranslator(locale) {
	const catalog = CATALOGS[locale];
	if (catalog === void 0) throw new Error(`i18n: no message catalog for locale "${locale}"`);
	return (key, params) => {
		const value = catalog[key];
		if (value === void 0) throw new Error(`i18n: unknown message key "${key}" (locale ${locale})`);
		return params === void 0 ? value : interpolate(value, params);
	};
}
/** Is the value one of the shipped locales (config validation helper)? */
function isLocale(value) {
	return typeof value === "string" && value in CATALOGS;
}
/**
* The ACTIVE translator, defaulted to `en-US` so the bare import never
* throws. One dsh process hosts ONE feishu surface, so the module-level
* default set once at boot (`apply`) is the whole lifecycle — there is no
* per-request locale and no re-entry after boot.
*/
let active$1 = createTranslator("en-US");
/**
* Set the process-wide locale. Called ONCE from `apply()` after the config
* resolves; later calls replace the translator wholesale (tests may also use
* this to render a specific locale).
* @param locale - the locale all subsequent `t()` calls translate into.
*/
function setActiveLocale(locale) {
	active$1 = createTranslator(locale);
}
/**
* Translate through the ACTIVE translator (see {@link setActiveLocale}).
* UI modules import this `t` — no parameter threading through builder
* signatures; production always sets the locale explicitly at boot, and the
* `en-US` default keeps every existing literal assertion valid.
*/
function t(key, params) {
	return active$1(key, params);
}
/**
* The permission-preset ids the dsh service advertises → their catalog keys.
* Deployment-custom preset ids (not in this table) fall back to the raw id.
*/
const PERMISSION_PRESET_KEYS = {
	"read-only": "preset.readOnly",
	"workspace-write": "preset.workspaceWrite",
	"danger-full-access": "preset.dangerFullAccess",
	custom: "preset.custom"
};
/**
* Localize a permission-preset id for display. The dsh service exposes raw
* ids (`workspace-write`, `danger-full-access`, …); the surface translates
* the known ones and passes unknown ids through unchanged.
* @param name - the raw preset id (or `custom`).
* @returns the localized preset label.
*/
function permissionPresetLabel(name) {
	const key = PERMISSION_PRESET_KEYS[name];
	return key === void 0 ? name : t(key);
}
// src/cards/markdown.js
/**
* Markdown → Feishu card element conversion.
*
* Feishu's lark_md renders only a subset of CommonMark: bold/italic/inline
* code/fenced code blocks/links/lists work, but `#` headings and tables are
* NOT supported — they leak through as literal raw text (the exact bug
* reported on the streaming card's final output). This module parses with
* markdown-it and re-emits the content as card elements: headings become
* bold lines, fences stay fenced, `hr` becomes an `hr` element, and GFM
* tables become native Feishu `table` elements (v1 layout supports them —
* root-level only, matching our card shape). Feishu caps native tables at
* five per card (ErrCode 11310); any table beyond that renders as a fenced
* code block so content is never dropped. Semantics mirror botmux's
* `buildMarkdownElements` (markdown-it based, blank-line-normalized so
* fences adjacent to prose still render).
*
* @module @dsh-feishu/dsh-feishu/cards/markdown
*/
const md = new MarkdownIt({
	html: false,
	linkify: false,
	breaks: false
});
/** Bounded LRU for identical card bodies (streaming snapshots often repeat). */
const markdownCache = /* @__PURE__ */ new Map();
const MARKDOWN_CACHE_LIMIT = 32;
/**
* Cached markdown → Feishu element conversion.
* @param input - markdown source.
* @returns cached element arrays (copy; callers must not mutate the originals).
*/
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
		if (oldest === void 0) break;
		markdownCache.delete(oldest);
	}
	return result.slice();
}
/** Build a Feishu native `table` element from a GFM table token slice
*  (botmux `buildTableFromTokens`): the header row defines columns, body
*  rows map column names to cell text (lark_md cells so inline code/bold
*  render). Returns `undefined` when the table has no header.
*/
function buildTableFromTokens(tokens) {
	const headerCells = [];
	const bodyRows = [];
	let inHead = false;
	let inBody = false;
	let currentRow = null;
	let inCell = false;
	for (const token of tokens) switch (token.type) {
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
			if (inBody && currentRow !== null) bodyRows.push(currentRow);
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
		case "inline": if (inCell && currentRow !== null) {
			if (inHead) headerCells.push(token.content);
			else currentRow.push(token.content);
		}
	}
	if (headerCells.length === 0) return void 0;
	const columns = headerCells.map((header, index) => ({
		name: `c${index}`,
		display_name: header || " ",
		data_type: "lark_md",
		width: "auto"
	}));
	const rows = bodyRows.map((row) => {
		const record = {};
		for (let i = 0; i < headerCells.length; i += 1) record[`c${i}`] = row[i] ?? "";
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
/** Render a table's source lines as a fenced code block (the over-cap
*  fallback — keeps the content, in a monospace block). */
function fencedTableSource(lines, map) {
	return `\`\`\`\n${sliceLines(lines, map).trim()}\n\`\`\``;
}
/** Index of the token that closes the block opened at `openIndex`. */
function findMatchingClose(tokens, openIndex) {
	let depth = 0;
	for (let i = openIndex; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === void 0) break;
		if (token.type.endsWith("_open")) depth += 1;
		else if (token.type.endsWith("_close")) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return openIndex;
}
/** Slice the source lines covered by a token's line map. */
function sliceLines(lines, map) {
	return lines.slice(map[0], map[1]).join("\n");
}
function markdownToElementsUncached(input) {
	if (input === "") return [];
	const tokens = md.parse(input, {});
	const lines = input.split("\n");
	const elements = [];
	const buf = [];
	let tableCount = 0;
	const flushBuf = () => {
		const text = buf.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
		if (text !== "") elements.push({
			tag: "markdown",
			content: text
		});
		buf.length = 0;
	};
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		if (token === void 0) break;
		if (token.level !== 0) {
			i += 1;
			continue;
		}
		if (token.type === "heading_open") {
			const text = (tokens[i + 1]?.content ?? "").replace(/^#{1,6}\s+/, "").trim();
			if (text !== "") buf.push(`**${text}**`);
			i += 3;
			continue;
		}
		if (token.type === "fence" || token.type === "code_block") {
			const fence = token.markup || "```";
			const info = (token.info ?? "").trim();
			const content = token.content.replace(/\n+$/, "");
			buf.push(`${fence}${info}\n${content}\n${fence}`);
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
				if (tableCount < 5) {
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
			if (token.map !== null) buf.push(sliceLines(lines, token.map));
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
/**
* DSH web tool-row summary derivation (port of the harness's
* `tool-call-model.ts`): classify a tool call by name into a display
* variant, pick a one-line summary from its arguments, and label it with
* the DSH web row title. The card renders one line per tool call —
* `Title · summary` — exactly like the web's ToolRow collapsed chrome.
*
* @module @dsh-feishu/dsh-feishu/cards/tool-summary
*/
/** DSH web figma row titles per variant. */
const VARIANT_TITLES = {
	search: "tool.title.search",
	read: "tool.title.read",
	bash: "tool.title.bash",
	write: "tool.title.write",
	edit: "tool.title.edit",
	code: "tool.title.code",
	others: "tool.title.other"
};
/** Known tool name → variant (DSH web `TOOL_VARIANTS`). */
const TOOL_VARIANTS = {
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
	job_output: "read",
	job_list: "read",
	job_kill: "read"
};
/** Tool-owned titles that refine a variant without replacing it (DSH web). */
const TOOL_TITLES = {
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
/** Summary key preference per variant, from the call's args (DSH web). */
const SUMMARY_KEYS = {
	bash: ["description", "command"],
	read: [
		"path",
		"file_path",
		"url",
		"job_id"
	],
	search: [
		"query",
		"pattern",
		"url"
	],
	write: ["path", "file_path"],
	edit: ["path", "file_path"],
	code: ["description"],
	others: []
};
/**
* Classify a tool name into its row variant.
* @param toolName - wire tool name.
* @returns matching variant, `others` when unknown.
*/
function classifyTool(toolName) {
	return TOOL_VARIANTS[toolName] ?? "others";
}
/** The DSH web row title for a tool call (`Tool call` for unclassified). */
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
		if (typeof parsed === "object" && parsed !== null) return parsed;
	} catch {}
}
function pickString$3(args, keys) {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value !== "") return value;
	}
}
/** Strip a workspace-root prefix for display (paths shown relative to cwd). */
function relativizeToCwd(text, cwd) {
	if (cwd === void 0 || cwd === "") return text;
	const root = cwd.replace(/[/\\]+$/, "");
	if (text.startsWith(`${root}/`) || text.startsWith(`${root}\\`)) return text.slice(root.length + 1);
	return text;
}
/**
* Derive the one-line collapsed summary for a tool call, DSH web style:
* the variant's preferred arg (bash → description/command, read → path/url,
* search → query/pattern, write/edit → path, code → description), first
* string arg otherwise, or the raw args as a last resort. Classified
* `others` calls show `name · <base>` (the tool name rides the summary
* slot, matching the web's generic row).
* @param toolName - wire tool name.
* @param argsRaw - raw JSON arguments string (may be truncated).
* @param cwd - workspace root; workspace-rooted paths display relative to it.
* @returns the one-line summary.
*/
function toolRowSummary(toolName, argsRaw, cwd) {
	const variant = classifyTool(toolName);
	const parsed = parseArgs(argsRaw);
	let base;
	if (parsed === void 0) base = firstLine(argsRaw);
	else {
		const picked = pickString$3(parsed, SUMMARY_KEYS[variant]);
		if (picked !== void 0) base = firstLine(picked);
		else {
			const firstString = Object.values(parsed).find((value) => typeof value === "string" && value !== "");
			base = typeof firstString === "string" ? firstLine(firstString) : firstLine(argsRaw);
		}
	}
	const rel = relativizeToCwd(base, cwd);
	if (variant === "others" && toolName !== "") return TOOL_TITLES[toolName] === void 0 ? `${toolName} · ${rel}` : rel;
	return rel;
}
// src/cards/render.js
/**
* Card rendering: pure functions that turn session events into Feishu card
* JSON. No I/O here — the streaming manager owns the card pipeline and the
* transport owns the wire.
*
* Layout mirrors DSH web (feedback-driven): a chronological sequence of
* one-line rows — think rows and tool rows — each with an expand button,
* then the complete output at the bottom, then the execution status and the
* button area. Every row carries a stable id so a button tap can open that
* exact row's details card.
*
* @module @dsh-feishu/dsh-feishu/cards/render
*/
/** Header template color per status. `stopped` uses amber — the DSH web
*  warning semantic for interrupted work (StateDot warning). */
const STATUS_TEMPLATE = {
	working: "wathet",
	done: "green",
	error: "red",
	stopped: "orange"
};
/** Longest card body we ever send; the Feishu card cap is ~109KB. */
const MAX_CARD_CHARS = 6e4;
/**
* The path of a project relative to the repoRoot it lives under, or the
* full path when no root contains it. Repos named generically (`source`,
* `backend`) are only meaningful through their parent path — the picker
* shows relative paths always (feedback).
*/
function repoRelativePath(project, roots) {
	let best;
	for (const root of roots) {
		const normalized = root.replace(/[/\\]+$/, "");
		if (project.path === normalized || project.path.startsWith(`${normalized}/`)) {
			if (best === void 0 || normalized.length > best.length) best = normalized;
		}
	}
	if (best === void 0) return project.path;
	const rel = project.path.slice(best.length).replace(/^[/\\]+/, "");
	return rel === "" ? project.path : rel;
}
/**
* Dropdown label for one project: `<relative path> (branch)` — always the
* repoRoot-relative path, not the bare basename (feedback).
*/
function repoOptionLabel(project, roots) {
	return `${repoRelativePath(project, roots)} (${project.branch})${project.type === "worktree" ? " [worktree]" : ""}`;
}
/**
* Build the interactive repo-picker card. With up to
* {@link REPO_SELECT_MAX_OPTIONS} projects, selection is a `select_static`
* dropdown placed DIRECTLY inside an `action` container (botmux pattern:
* Feishu silently drops form/select/input controls inside a `form` in this
* card layout, but a select inside an `action` renders and fires a card
* callback whose `option` field carries the chosen value; the select's own
* `value` carries the `{kind:'repo-pick'}` marker). Beyond the cap, the card
* falls back to numbered project buttons with pagination.
* @param projects - candidate projects (recursively scanned).
* @param roots - repoRoots, used to show relative paths in labels.
* @param page - zero-based page index (button fallback only).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildRepoPickerCard(projects, roots, page = 0) {
	const elements = [{
		tag: "markdown",
		content: t("card.repo.pickerIntro")
	}, { tag: "hr" }];
	if (projects.length > 0 && projects.length <= 50) elements.push({
		tag: "action",
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("card.repo.placeholder")
			},
			options: projects.map((project, index) => ({
				text: {
					tag: "plain_text",
					content: `${index + 1}. ${repoOptionLabel(project, roots)}`
				},
				value: project.path
			})),
			value: { kind: "repo-pick" }
		}]
	});
	else if (projects.length > 50) {
		const start = page * 8;
		const pageProjects = projects.slice(start, start + 8);
		const buttons = pageProjects.map((project, index) => ({
			tag: "button",
			text: {
				tag: "plain_text",
				content: `${start + index + 1}. ${repoOptionLabel(project, roots)}`
			},
			value: {
				kind: "repo-pick",
				path: project.path
			}
		}));
		if (buttons.length > 0) elements.push({
			tag: "action",
			actions: buttons
		});
		const hasPrev = page > 0;
		const hasNext = start + pageProjects.length < projects.length;
		if (hasPrev || hasNext) {
			const nav = [];
			if (hasPrev) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.prev")
				},
				value: {
					kind: "repo-page",
					page: String(page - 1)
				}
			});
			if (hasNext) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.next")
				},
				value: {
					kind: "repo-page",
					page: String(page + 1)
				}
			});
			elements.push({
				tag: "action",
				actions: nav
			});
		}
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.repo.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* The path of a workspace relative to the root it lives under, or the full
* path when no root contains it. Mirrors {@link repoRelativePath} but for
* ordinary workspace directories (non-Git folders included): a workspace is
* only meaningful through its parent path, so the picker shows the
* root-relative path whenever one root contains it.
* @param workspace - one workspace entry ({name, path, root}).
* @param roots - candidate roots used to relativize the label.
* @returns the root-relative path, or the full path as a fallback.
*/
function workspaceRelativePath(workspace, roots = [workspace.root]) {
	let best;
	for (const root of roots) {
		const normalized = root.replace(/[/\\]+$/, "");
		const pathKey = workspace.path.replaceAll("\\", "/");
		const rootKey = normalized.replaceAll("\\", "/");
		if (pathKey === rootKey || pathKey.startsWith(`${rootKey}/`)) {
			if (best === void 0 || normalized.length > best.length) best = normalized;
		}
	}
	if (best === void 0) return workspace.path;
	const rel = workspace.path.slice(best.length).replace(/^[/\\]+/, "");
	return rel === "" ? workspace.path : rel;
}
/**
* Dropdown/button label for one workspace: the root-relative path (or the
* full path when outside every root), always ending with the workspace name
* so generically-named parents still read clearly. The current working
* directory is marked with a trailing ✓ (Windows path-case tolerant).
* @param workspace - one workspace entry ({name, path, root}).
* @param roots - candidate roots used to relativize the label.
* @param currentCwd - the chat's current working directory, if any.
* @returns the display label for one option/button.
*/
function workspaceOptionLabel(workspace, roots, currentCwd) {
	if (workspace.registered) {
		const state = workspace.status === "missing-dir" ? " ⚠" : "";
		const current = currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase() ? " ✓" : "";
		return `${workspace.name} · ${workspace.path}${state}${current}`;
	}
	const rel = workspaceRelativePath(workspace, roots);
	const label = rel !== workspace.name && rel !== workspace.path ? `${workspace.name} (${rel})` : rel;
	return currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase() ? `${label} ✓` : label;
}
/**
* Build the interactive workspace-picker card: ordinary workspace directories
* (non-Git folders included). With up to {@link REPO_SELECT_MAX_OPTIONS}
* entries, selection is a `select_static` dropdown placed DIRECTLY inside an
* `action` container (the repo-picker/botmux pattern — a select inside a
* `form` is silently dropped in this v1 layout); the select's own `value`
* carries the `{kind:'workspace-pick'}` marker and the chosen workspace path
* arrives in the callback's `option` field. Beyond the cap the card falls
* back to 8 numbered workspace buttons per page with prev/next navigation
* carrying `{kind:'workspace-page', page}` payloads. Distinct from the repo
* picker: action kinds are `workspace-pick`/`workspace-page`, never the
* repo kinds.
* @param workspaces - candidate workspace entries ({name, path, root}).
* @param currentCwd - the chat's current working directory, if any (marked ✓).
* @param roots - candidate roots used to show relative paths in labels.
* @param page - zero-based page index (button fallback only).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildWorkspacePickerCard(workspaces, currentCwd, roots, page = 0, options = {}) {
	const query = options.query?.trim() ?? "";
	const normalizedQuery = query.toLocaleLowerCase();
	const visibleWorkspaces = normalizedQuery === "" ? workspaces : workspaces.filter((workspace) => workspace.name.toLocaleLowerCase().includes(normalizedQuery) || workspace.path.toLocaleLowerCase().includes(normalizedQuery));
	const pathKey = (path) => process.platform === "win32" ? path.toLowerCase() : path;
	const byPath = new Map(workspaces.map((workspace) => [pathKey(workspace.path), workspace]));
	const favoritePaths = options.favoritePaths ?? [];
	const recentPaths = options.recentPaths ?? [];
	const quickButtons = (paths, kind) => paths.map((path) => byPath.get(pathKey(path))).filter((workspace) => workspace !== void 0).slice(0, 5).map((workspace) => ({
		tag: "button",
		text: {
			tag: "plain_text",
			content: `${kind === "favorite" ? "★ " : ""}${workspace.name || basename(workspace.path)}`
		},
		value: {
			kind: "workspace-pick",
			path: workspace.path
		}
	}));
	const elements = [{
		tag: "markdown",
		content: workspaces.some((workspace) => workspace.registered) ? t("card.workspace.registryIntro") : t("card.workspace.pickerIntro")
	}];
	if (currentCwd !== void 0) elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: t("card.workspace.current", { path: currentCwd })
		}]
	});
	const favoriteButtons = query === "" ? quickButtons(favoritePaths, "favorite") : [];
	if (favoriteButtons.length > 0) {
		elements.push({
			tag: "markdown",
			content: t("card.workspace.favorites")
		});
		elements.push({
			tag: "action",
			actions: favoriteButtons
		});
	}
	const favoriteKeys = new Set(favoritePaths.map(pathKey));
	const recentButtons = query === "" ? quickButtons(recentPaths.filter((path) => !favoriteKeys.has(pathKey(path))), "recent") : [];
	if (recentButtons.length > 0) {
		elements.push({
			tag: "markdown",
			content: t("card.workspace.recent")
		});
		elements.push({
			tag: "action",
			actions: recentButtons
		});
	}
	const utilityActions = [
		{
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.workspace.add")
			},
			type: "primary",
			value: actionValue({ kind: "workspace-add" })
		},
		{
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.workspace.find")
			},
			value: actionValue({ kind: "workspace-find" })
		},
		{
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.workspace.otherPath")
			},
			value: actionValue({
				kind: "command",
				name: "cd"
			})
		}
	];
	if (currentCwd !== void 0) utilityActions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: favoritePaths.some((path) => pathKey(path) === pathKey(currentCwd)) ? t("card.workspace.unfavoriteCurrent") : t("card.workspace.favoriteCurrent")
		},
		value: actionValue({
			kind: "workspace-favorite-toggle",
			path: currentCwd
		})
	});
	elements.push({
		tag: "action",
		actions: utilityActions
	}, { tag: "hr" });
	if (visibleWorkspaces.length === 0) elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: query === "" ? t("card.workspace.none") : t("card.workspace.noMatch", { query })
		}]
	});
	else if (visibleWorkspaces.length <= 50) elements.push({
		tag: "action",
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("card.workspace.placeholder")
			},
			options: visibleWorkspaces.map((workspace, index) => ({
				text: {
					tag: "plain_text",
					content: `${index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`
				},
				value: workspace.path
			})),
			value: { kind: "workspace-pick" }
		}]
	});
	else {
		const start = page * 8;
		const pageWorkspaces = visibleWorkspaces.slice(start, start + 8);
		const buttons = pageWorkspaces.map((workspace, index) => ({
			tag: "button",
			text: {
				tag: "plain_text",
				content: `${start + index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`
			},
			value: {
				kind: "workspace-pick",
				path: workspace.path
			}
		}));
		if (buttons.length > 0) elements.push({
			tag: "action",
			actions: buttons
		});
		const hasPrev = page > 0;
		const hasNext = start + pageWorkspaces.length < visibleWorkspaces.length;
		if (hasPrev || hasNext) {
			const nav = [];
			if (hasPrev) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.prev")
				},
				value: {
					kind: "workspace-page",
					page: String(page - 1)
				}
			});
			if (hasNext) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.next")
				},
				value: {
					kind: "workspace-page",
					page: String(page + 1)
				}
			});
			elements.push({
				tag: "action",
				actions: nav
			});
		}
	}
	const registered = visibleWorkspaces.filter((workspace) => workspace.registered && workspace.workspaceId !== void 0);
	if (registered.length > 0) elements.push({ tag: "hr" }, {
		tag: "action",
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("card.workspace.managePlaceholder")
			},
			options: registered.slice(0, 50).map((workspace) => ({
				text: {
					tag: "plain_text",
					content: workspace.name
				},
				value: workspace.workspaceId
			})),
			value: { kind: "workspace-inspect" }
		}]
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.workspace.title")
			},
			template: "wathet"
		},
		elements
	};
}
/** Build one authoritative DSH workspace's management detail card. */
function buildWorkspaceDetailCard(workspace, currentCwd) {
	if (workspace === void 0) return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.workspace.detailTitle")
			},
			template: "wathet"
		},
		elements: [{
			tag: "markdown",
			content: t("card.workspace.unknown")
		}]
	};
	const isCurrent = currentCwd !== void 0 && workspace.path.toLowerCase() === currentCwd.toLowerCase();
	const status = workspace.status === "missing-dir" ? t("card.workspace.statusMissing") : t("card.workspace.statusOk");
	const actions = [];
	if (!isCurrent && workspace.status !== "missing-dir") actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.workspace.switch")
		},
		type: "primary",
		value: actionValue({
			kind: "workspace-pick",
			path: workspace.path
		})
	});
	actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.workspace.rename")
		},
		value: actionValue({
			kind: "workspace-rename",
			workspaceId: workspace.workspaceId
		})
	}, {
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.workspace.remove")
		},
		value: actionValue({
			kind: "workspace-remove",
			workspaceId: workspace.workspaceId
		})
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.workspace.detailTitle")
			},
			template: "wathet"
		},
		elements: [
			{
				tag: "markdown",
				content: [
					`**${stripAngleBrackets(workspace.name)}**${isCurrent ? ` · ${t("card.workspace.currentMark")}` : ""}`,
					`\`${workspace.path}\``,
					t("card.workspace.sessionCount", { count: workspace.sessionCount ?? 0 }),
					status
				].join("\n")
			},
			{ tag: "hr" },
			{
				tag: "action",
				actions
			}
		]
	};
}
/** Encode a surface action as a button value payload (kind + extra fields). */
function actionValue(action) {
	const value = {};
	for (const [key, entry] of Object.entries(action)) if (entry !== void 0) value[key] = String(entry);
	return value;
}
/** The button rows appended by status: row 1 = state actions (working →
*  stop; done → copy/retry/panel; error → retry/panel), row 2 = the row
*  view toggle when the turn has rows. Two rows keep each action row short
*  on mobile. */
function statusButtonRows(status, hasRows, collapsed) {
	const actions = [];
	if (status === "working") {
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.button.stopTurn")
			},
			type: "danger",
			value: actionValue({ kind: "stop" })
		});
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.button.panel")
			},
			value: { kind: "mobile-open" }
		});
	} else {
		if (status === "done") actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.button.copy")
			},
			value: actionValue({ kind: "copy" })
		});
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.button.retry")
			},
			value: actionValue({ kind: "retry" })
		});
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.button.panel")
			},
			value: {
				...actionValue({ kind: "panel" }),
				mobileOrigin: "reply"
			}
		});
	}
	const rows = [{
		tag: "action",
		actions
	}];
	if (hasRows) rows.push({
		tag: "action",
		actions: [{
			tag: "button",
			text: {
				tag: "plain_text",
				content: collapsed ? t("card.button.expand") : t("card.button.collapse")
			},
			type: "default",
			value: actionValue({ kind: "toggle-rows" })
		}]
	});
	return rows;
}
/**
* Truncate text to `maxChars`, keeping the newest tail (botmux behavior:
* long output should preserve the latest lines, which is what the user is
* waiting on). The marker is prepended so the newest content stays at the
* end of the rendered card.
* @param text - full text.
* @param maxChars - maximum returned length.
* @returns the tail of `text`, or the full text when short enough.
*/
function truncateTail(text, maxChars = MAX_CARD_CHARS) {
	if (text.length <= maxChars) return text;
	const marker = `… (truncated ${text.length - maxChars} chars)\n`;
	const keep = maxChars - marker.length;
	if (keep < 1) return `…${text.slice(0, Math.max(1, maxChars - 1))}`;
	return `${marker}${text.slice(-keep)}`;
}
/** Truncate text to `maxChars`, keeping the head (for thinking/args). */
function truncateHead(text, maxChars) {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}…`;
}
/** Strip angle brackets from text interpolated into inline `<font>` spans so
*  untrusted model output cannot inject card markup. */
function stripAngleBrackets(text) {
	return text.replaceAll("<", "").replaceAll(">", "");
}
/** Extract the plain text of an assembled assistant message. */
function assistantText(blocks) {
	return blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
}
/** The one-line display text of a row, DSH web style. */
function rowLine(row) {
	if (row.kind === "think") return t("card.row.thinking");
	if (row.kind === "steering") return t("card.row.steerLine", { preview: truncateTail(row.text, 200).replace(/\n+/g, " ") });
	return truncateHead(`${row.status === "running" ? "🔧" : row.status === "done" ? "✅" : "❌"} ${toolRowTitle(row.name)} · ${row.summary}`, 500);
}
/**
* The minimal collapsed sequence for a turn: row names joined with
* ` → ` (`think → bash → read`). Think rows read "think", tool rows read
* their tool name. The full sequence is shown — no truncation.
*/
function collapseSequence(rows) {
	const visible = rows.slice(-40);
	const names = visible.map((row) => {
		if (row.kind === "think") return t("card.sequence.think");
		if (row.kind === "steering") return t("card.sequence.steer");
		return truncateHead(row.name, 80);
	});
	return truncateHead((rows.length > visible.length ? `… ${rows.length - visible.length} · ` : "") + names.map(stripAngleBrackets).join(" → "), 4e3);
}
/** One card row: the line text plus its expand button (opens row details). */
function rowElement(row) {
	return {
		tag: "column_set",
		flex_mode: "flow",
		horizontal_spacing: "default",
		columns: [{
			tag: "column",
			width: "weighted",
			weight: 1,
			vertical_align: "center",
			elements: [{
				tag: "div",
				text: {
					tag: "lark_md",
					content: stripAngleBrackets(rowLine(row))
				}
			}]
		}, {
			tag: "column",
			width: "auto",
			vertical_align: "center",
			elements: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: "⋯"
				},
				type: "default",
				value: actionValue({
					kind: "row-details",
					id: row.id
				})
			}]
		}]
	};
}
/** Compact token count: 517 / 12.2K / 517K / 1.2M (one decimal under three
*  digits), mirroring the web `StatsLine.formatTokens`. */
function formatTokenCount(n) {
	const scaled = (v) => v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
	if (n < 1e3) return String(n);
	if (n < 1e6) return `${scaled(n / 1e3)}K`;
	return `${scaled(n / 1e6)}M`;
}
/**
* Build the terminal stats line for a session-scoped stats snapshot. Returns
* `|`-separated groups of exact counted fields only (no timing): counts,
* tokens + cache, and context occupancy. Empty string when there is no
* activity or no stats provided.
*
* Gated on actual token activity for the token group (a session whose steps
* all settled without billing shows its counts without a zero-token group),
* and omits the context group when either value is unknown. Counts render
* only when the session has recorded turns/steps.
*/
function statsGrouperText(stats) {
	if (stats === void 0) return "";
	const groups = [];
	if (stats.stepCount > 0) {
		const counts = [t("card.stats.turns", { count: stats.turnCount }), t("card.stats.steps", { count: stats.stepCount })];
		if (stats.toolCount > 0) counts.push(t("card.stats.tools", { count: stats.toolCount }));
		groups.push(counts.join(" · "));
	}
	const usage = stats.tokenUsage;
	const billedInput = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
	if (billedInput > 0 || usage.outputTokens > 0) {
		const cacheHit = billedInput > 0 ? Math.round(usage.cacheReadTokens / billedInput * 100) : 0;
		const tokenGroup = t("card.stats.tokens", {
			input: formatTokenCount(billedInput),
			output: formatTokenCount(usage.outputTokens)
		});
		groups.push(cacheHit > 0 ? t("card.stats.cache", {
			percent: cacheHit,
			tokens: tokenGroup
		}) : tokenGroup);
	}
	if (stats.contextWindow !== void 0 && stats.currentContextTokens !== void 0 && stats.currentContextTokens > 0) {
		const percent = Math.min(100, Math.round(stats.currentContextTokens / stats.contextWindow * 100));
		groups.push(t("card.stats.context", { percent }));
	}
	return groups.join(" | ");
}
/**
* Build the card JSON for one snapshot. Element order: think/tool rows
* (chronological, all of them) → complete output at the bottom (markdown
* rendered) → status → buttons. Mirrors DSH web's message flow.
* @param snapshot - title, content, rows, and status.
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildCard(snapshot) {
	const elements = [];
	const collapsed = snapshot.collapsed ?? false;
	const visibleRows = snapshot.rows.slice(-40);
	if (collapsed && visibleRows.length > 0) elements.push({
		tag: "markdown",
		content: collapseSequence(snapshot.rows)
	});
	else for (const row of visibleRows) elements.push(rowElement(row));
	if (elements.length > 0 && snapshot.content.trim() !== "") elements.push({ tag: "hr" });
	const body = truncateTail(snapshot.content, 45e3).trim();
	if (body !== "") elements.push(...markdownToElements(body));
	const stopping = snapshot.stopRequested === true && snapshot.status === "working";
	if (snapshot.status !== "working" || stopping || elements.length === 0) {
		elements.push({ tag: "hr" });
		if (snapshot.status === "working") elements.push({
			tag: "markdown",
			content: stopping ? t("card.status.line.stopping") : t("card.status.line.working")
		});
		else {
			const terminalNote = snapshot.status === "error" ? t("card.status.note.error") : snapshot.status === "stopped" ? t("card.status.note.stopped") : t("card.status.note.done");
			elements.push({
				tag: "note",
				elements: [{
					tag: "plain_text",
					content: terminalNote
				}]
			});
			if (snapshot.status === "error" && snapshot.errorText !== void 0) elements.push({
				tag: "markdown",
				content: snapshot.errorText
			});
			if (snapshot.status === "error") elements.push({
				tag: "action",
				actions: [{
					tag: "button",
					text: {
						tag: "plain_text",
						content: t("card.button.exportLog")
					},
					type: "default",
					value: { kind: "send-log" }
				}]
			});
		}
	}
	const produced = (snapshot.producedPaths ?? []).filter((path) => typeof path === "string" && path.length > 0 && path.length <= 2048).slice(0, 20);
	if (snapshot.status !== "working" && produced.length > 0) {
		elements.push({ tag: "hr" });
		elements.push({
			tag: "markdown",
			content: t("card.details.produced")
		});
		const producedButtons = produced.map((path) => ({
			tag: "button",
			text: {
				tag: "plain_text",
				content: truncateHead(basename(path), 80)
			},
			type: "primary",
			value: {
				kind: "send-produced",
				path
			}
		}));
		for (let index = 0; index < producedButtons.length; index += 5) elements.push({
			tag: "action",
			actions: producedButtons.slice(index, index + 5)
		});
	}
	const statsText = statsGrouperText(snapshot.sessionStats);
	if (snapshot.status !== "working" && statsText !== "") {
		elements.push({ tag: "hr" });
		elements.push({
			tag: "markdown",
			content: statsText
		});
	}
	elements.push(...statusButtonRows(snapshot.status, visibleRows.length > 0, collapsed));
	const card = {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: truncateHead(snapshot.title, 80)
			},
			template: STATUS_TEMPLATE[snapshot.status]
		},
		elements
	};
	if (new TextEncoder().encode(JSON.stringify(card)).byteLength <= 9e4) return card;
	const compactBody = truncateTail(snapshot.content, 3e4).trim();
	return {
		...card,
		elements: [
			...compactBody === "" ? [] : [{
				tag: "markdown",
				content: compactBody
			}],
			{
				tag: "note",
				elements: [{
					tag: "plain_text",
					content: t("card.status.note.done")
				}]
			},
			...statusButtonRows(snapshot.status, false, true)
		]
	};
}
/**
* Wrap text in a fenced code block for a Feishu markdown element. If the
* content itself contains a longer backtick run, the fence lengthens so the
* block cannot close early.
* @param text - code text.
* @param lang - fence language tag (e.g. `json`), or empty for none.
* @returns fenced markdown.
*/
function fencedCode(text, lang = "") {
	let fence = "```";
	while (text.includes(fence)) fence += "`";
	return `${fence}${lang}\n${text.replace(/\n+$/, "")}\n${fence}`;
}
/** Pretty-print JSON args for the IN block; raw text when unparseable. */
function formatArgs(args) {
	try {
		const parsed = JSON.parse(args);
		return JSON.stringify(parsed, null, 2);
	} catch {
		return args;
	}
}
/**
* Build the details card for one row, opened by its ⋯ button: a think row
* shows the full reasoning in a code block; a tool row shows the formatted
* JSON input in a `json` code block and the result in a code block.
* @param row - the row to expand.
* @returns Feishu interactive card JSON (v1 layout).
*/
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
			content: `${row.status === "error" ? "❌" : "✅"} **${toolRowTitle(row.name)}** — ${row.name}`
		});
		if (row.args !== "") elements.push({
			tag: "markdown",
			content: `${t("card.details.input")}\n${fencedCode(truncateHead(formatArgs(row.args), 25e3), "json")}`
		});
		if (row.result !== "") elements.push({
			tag: "markdown",
			content: `${t("card.details.output")}\n${fencedCode(truncateHead(row.result, 25e3))}`
		});
		if (row.args === "" && row.result === "") elements.push({
			tag: "markdown",
			content: t("card.details.empty")
		});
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
/**
* Paginate the panel command palette. Commands are grouped by category in
* input order; a category header precedes its first button (and rides to the
* next page when the break lands between the header and that button, so a
* page never shows an unlabeled command group).
* @param commands - panel commands (already grouped by category).
* @param pageSize - buttons per page.
* @returns pages of entries (headers + buttons).
*/
function panelPages(commands, pageSize = 8) {
	const blocks = [];
	let block = [];
	let lastCategory;
	for (const command of commands) {
		if (command.category !== lastCategory) {
			if (block.length > 0) blocks.push(block);
			block = [{
				type: "header",
				label: command.category
			}];
			lastCategory = command.category;
		}
		block.push({
			type: "button",
			name: command.name,
			label: command.buttonLabel
		});
	}
	if (block.length > 0) blocks.push(block);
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
	if (page.length > 0) pages.push(page);
	return pages;
}
/** Category icon per panel group, making sections scannable. */
/** Capitalize a category id for display ('session' → '🧩 Session'). */
function categoryLabel(category) {
	if (category === "session") return t("panel.category.session");
	if (category === "chat") return t("panel.category.chat");
	if (category === "config") return t("panel.category.config");
	if (category === "diagnostics") return t("panel.category.diagnostics");
	if (category === "system") return t("panel.category.system");
	return category === "" ? category : `${category.charAt(0).toUpperCase()}${category.slice(1)}`;
}
/**
* Build the control-panel card: a standing operation surface the user can
* click without typing a slash command. The first action row carries the
* core buttons (Stop while running / Retry / Copy); below it the full
* command palette — every registered surface command as a button, grouped by
* category and paginated (everything-is-a-card: the button executes the same
* handler as the slash line).
* @param statusLine - a short current-state line for the panel body.
* @param running - whether a turn is actively running (show Stop).
* @param commands - the full command palette (registration order).
* @param page - zero-based palette page.
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildPanelCard(statusLine, running, commands = [], page = 0, dashboard) {
	const core = [];
	if (running) core.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.panel.stopTurn")
		},
		type: "danger",
		value: actionValue({ kind: "stop" })
	});
	core.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.panel.retryLast")
		},
		value: actionValue({ kind: "retry" })
	}, {
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.panel.copyLast")
		},
		value: actionValue({ kind: "copy" })
	}, {
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("card.panel.refresh")
		},
		value: actionValue({ kind: "panel-refresh" })
	});
	const elements = [{
		tag: "markdown",
		content: statusLine
	}];
	if (dashboard?.current !== void 0) {
		const title = truncateHead((dashboard.current.title ?? "").trim() || t("common.untitled"), 80);
		elements.push({
			tag: "markdown",
			content: "**" + t("panel.dashboard.current") + "**\n**" + stripAngleBrackets(title) + "** · `" + dashboard.current.sessionId + "`"
		});
	}
	if (Array.isArray(dashboard?.recent) && dashboard.recent.length > 0) {
		elements.push({
			tag: "markdown",
			content: "**" + t("panel.dashboard.recent") + "**"
		});
		elements.push({
			tag: "action",
			actions: dashboard.recent.slice(0, 3).map((row) => ({
				tag: "button",
				text: {
					tag: "plain_text",
					content: truncateHead((row.title ?? "").trim() || t("common.untitled"), 40)
				},
				value: actionValue({
					kind: "session-switch",
					sessionId: row.sessionId,
					...row.cwd !== void 0 ? { cwd: row.cwd } : {}
				})
			}))
		});
	}
	elements.push({ tag: "hr" }, {
		tag: "action",
		actions: core
	});
	if (commands.length > 0) {
		const pages = panelPages(commands);
		const total = pages.length;
		const index = Math.min(Math.max(page, 0), total - 1);
		const entries = pages[index] ?? [];
		elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("panel.menu.page", {
					current: index + 1,
					total
				})
			}]
		});
		const pageButtons = [];
		const flushButtons = () => {
			if (pageButtons.length > 0) {
				elements.push({
					tag: "action",
					actions: [...pageButtons]
				});
				pageButtons.length = 0;
			}
		};
		for (const entry of entries) if (entry.type === "header") {
			flushButtons();
			elements.push({
				tag: "markdown",
				content: `**${categoryLabel(entry.label)}**`
			});
		} else pageButtons.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: entry.label
			},
			value: actionValue({
				kind: "command",
				name: entry.name
			})
		});
		flushButtons();
		if (total > 1) {
			const nav = [];
			if (index > 0) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.prevFull")
				},
				value: actionValue({
					kind: "panel-page",
					page: String(index - 1)
				})
			});
			if (index < total - 1) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.nextFull")
				},
				value: actionValue({
					kind: "panel-page",
					page: String(index + 1)
				})
			});
			elements.push({
				tag: "action",
				actions: nav
			});
		}
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("panel.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* A panel text-input card: a root-level v1 `form` with ONE `input` plus a
* `form_submit` button (botmux v1 schema, verified on device — the form
* holds ONLY input+button; labels stay outside, or the whole card renders
* empty), followed by a Back action row. The submit callback carries
* `formValue[fieldName]` and the command marker in `value`.
*/
function buildInputCard(options) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: options.title
			},
			template: "wathet"
		},
		elements: [
			{
				tag: "markdown",
				content: options.hint
			},
			{ tag: "hr" },
			{
				tag: "form",
				name: "panel-input",
				elements: [{
					tag: "input",
					name: options.fieldName,
					placeholder: {
						tag: "plain_text",
						content: options.placeholder
					}
				}, {
					tag: "button",
					text: {
						tag: "plain_text",
						content: options.submitLabel
					},
					type: "primary",
					name: "panel-input-submit",
					action_type: "form_submit",
					value: actionValue({
						kind: "panel-input-submit",
						command: options.command,
						...options.sessionId !== void 0 ? { sessionId: options.sessionId } : {},
						...options.workspaceId !== void 0 ? { workspaceId: options.workspaceId } : {}
					})
				}]
			}
		]
	};
}
/** One destructive-action confirmation card (panel confirm sub-view). */
function buildConfirmCard(options) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: options.title
			},
			template: "wathet"
		},
		elements: [
			{
				tag: "markdown",
				content: options.message
			},
			{ tag: "hr" },
			{
				tag: "action",
				actions: [{
					tag: "button",
					text: {
						tag: "plain_text",
						content: options.confirmLabel
					},
					type: "primary",
					value: actionValue({
						kind: options.kind ?? "panel-confirm",
						command: options.command,
						...options.workspaceId !== void 0 ? { workspaceId: options.workspaceId } : {}
					})
				}]
			}
		]
	};
}
/**
* A pure-information panel sub-view card (no interactive controls — e.g. a
* text-input step that awaits the next chat message, or a notice). Feishu's
* v1 layout rejects `form`/`input` (HTTP 400 on send — user-tested), so
* text entry goes through the chat message instead.
*/
function buildPanelNoticeCard(options) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: options.title
			},
			template: "wathet"
		},
		elements: [{
			tag: "markdown",
			content: options.hint
		}, { tag: "hr" }]
	};
}
/**
* The inbound-file receipt card: posted when a user sends a file message
* (or a bare attachment message registered as pending — inbound-wait-
* instruction). The file bytes are saved under the chat's working directory
* (`<cwd>/.dsh_feishu/attachments/…`) and the card shows the path so the
* user knows where it landed; the agent receives the path too and reads the
* file with its workspace tools. Each file posts its OWN card — the running
* `count` (1, 2, …) tells the user how many files are awaiting an
* instruction; the previous cards stay in chat history. NO action buttons:
* the single interaction model is "send an instruction".
* @param name - the file display name.
* @param savedPath - the real on-disk path, when the save succeeded.
* @param count - the number of files pending an instruction (1 for a single
*   file message; N for the N-th bare attachment awaiting follow-up).
*/
function buildInboundFileCard(name, savedPath, count = 1) {
	const pendingLine = count > 1 ? `\n\n${t("card.file.pending", { count })}` : "";
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.file.receivedTitle")
			},
			template: "blue"
		},
		elements: [{
			tag: "markdown",
			content: savedPath === void 0 ? `${t("card.file.tellUnsaved", { name })}${pendingLine}` : `${t("card.file.tellSaved", {
				name,
				path: savedPath
			})}${pendingLine}`
		}]
	};
}
/**
* A busy/operating placeholder card (NO buttons — blocks mis-taps while an
* async panel operation runs). Posted FIRST in the callback so the panel
* always carries an immediate patch (Lark otherwise restores the pre-click
* card while the work awaits — the root of the "panel reverts mid-action"
* bugs).
*/
function buildPanelBusyCard(title) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: title
			},
			template: "wathet"
		},
		elements: [{
			tag: "markdown",
			content: t("panel.operating")
		}]
	};
}
/**
* A pure-information RESULT card (no buttons/inputs — the final outcome of a
* panel action posts as a NEW card, per the panel principle: intermediate
* steps live in the panel card, results leave it as an inert card).
*/
function buildResultCard(title, text, error = false) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: title
			},
			template: error ? "red" : "green"
		},
		elements: [{
			tag: "markdown",
			content: text
		}]
	};
}
/**
* Build the `/permission` preset picker card: one row per switchable preset
* (label + description) with a Select button; the current preset is marked
* ★ and offers no button. Mirrors the sessions picker's proven v1
* `column_set` row layout.
* @param presets - the switchable presets, declaration order.
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildPermissionPickerCard(presets) {
	const elements = [{
		tag: "markdown",
		content: t("panel.permission.intro")
	}, { tag: "hr" }];
	const current = presets.find((preset) => preset.current);
	if (presets.length === 0) {
		elements.push({
			tag: "markdown",
			content: t("panel.permission.noneConfigured")
		});
		return {
			config: { wide_screen_mode: true },
			header: {
				title: {
					tag: "plain_text",
					content: t("panel.permission.title")
				},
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
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("panel.permission.placeholder")
			},
			...canPreselect ? { initial_option: currentName } : {},
			options: presets.map((preset) => ({
				text: {
					tag: "plain_text",
					content: preset.label
				},
				value: preset.name
			})),
			value: actionValue({ kind: "permission-pick" })
		}]
	});
	elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: current === void 0 ? t("panel.permission.noneSelected") : t("card.currentNote", { label: current.label })
		}]
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("panel.permission.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* Build the Agent mode picker. Every healthy preset can be selected; broken
* presets stay visible with their diagnostic so configuration problems never
* disappear silently. Switching modes starts a new conversation and retains
* the previous session.
*/
function buildAgentPresetPickerCard(presets, page = 0) {
	const elements = [{
		tag: "markdown",
		content: t("panel.agentPreset.intro")
	}, { tag: "hr" }];
	if (presets.length === 0) elements.push({
		tag: "markdown",
		content: t("panel.agentPreset.noneConfigured")
	});
	else {
		const total = Math.max(1, Math.ceil(presets.length / 8));
		const index = Math.min(Math.max(page, 0), total - 1);
		const start = index * 8;
		for (const preset of presets.slice(start, start + 8)) {
			const state = preset.current ? t("panel.agentPreset.current") : preset.broken !== void 0 ? t("panel.agentPreset.broken") : "";
			const detail = preset.broken ?? preset.description ?? t("panel.agentPreset.noDescription");
			elements.push({
				tag: "markdown",
				content: `**${stripAngleBrackets(preset.label)}**${state === "" ? "" : ` · ${state}`}\n${stripAngleBrackets(detail)}`
			});
			if (!preset.current && preset.broken === void 0) elements.push({
				tag: "action",
				actions: [{
					tag: "button",
					text: {
						tag: "plain_text",
						content: t("panel.agentPreset.select")
					},
					type: "primary",
					value: actionValue({
						kind: "agent-preset-pick",
						preset: preset.id
					})
				}]
			});
		}
		if (total > 1) {
			const nav = [];
			if (index > 0) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.prevFull")
				},
				value: actionValue({
					kind: "agent-preset-page",
					page: String(index - 1)
				})
			});
			if (index < total - 1) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.nextFull")
				},
				value: actionValue({
					kind: "agent-preset-page",
					page: String(index + 1)
				})
			});
			elements.push({
				tag: "action",
				actions: nav
			});
		}
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("panel.agentPreset.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* Build the /model picker card: a dropdown of the available models
* (selection = `provider/model`), preselecting the current one, with a
* quiet note spelling out the current model. Beyond the select option cap
* it falls back to paginated Select buttons (repo-picker pattern).
* @param options - the model catalog (provider/model entries).
* @param currentSelection - the current `provider/model`, or `undefined`.
* @param page - zero-based page index (button fallback only).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildModelPickerCard(options, currentSelection, page = 0) {
	const elements = [{
		tag: "markdown",
		content: t("panel.model.intro")
	}, { tag: "hr" }];
	const current = options.find((option) => option.current);
	if (options.length === 0) elements.push({
		tag: "markdown",
		content: t("panel.model.noneConfigured")
	});
	else if (options.length <= 50) {
		const canPreselect = currentSelection !== void 0 && options.some((option) => option.value === currentSelection);
		elements.push({
			tag: "action",
			actions: [{
				tag: "select_static",
				placeholder: {
					tag: "plain_text",
					content: t("panel.model.placeholder")
				},
				...canPreselect ? { initial_option: currentSelection } : {},
				options: options.map((option) => ({
					text: {
						tag: "plain_text",
						content: option.label
					},
					value: option.value
				})),
				value: actionValue({ kind: "model-pick" })
			}]
		});
	} else {
		const total = Math.ceil(options.length / 8);
		const index = Math.min(Math.max(page, 0), total - 1);
		const start = index * 8;
		const buttons = options.slice(start, start + 8).map((option) => ({
			tag: "button",
			text: {
				tag: "plain_text",
				content: option.label
			},
			value: actionValue({
				kind: "model-pick",
				selection: option.value
			})
		}));
		if (buttons.length > 0) elements.push({
			tag: "action",
			actions: buttons
		});
		if (total > 1) {
			const nav = [];
			if (index > 0) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.prev")
				},
				value: actionValue({
					kind: "model-page",
					page: String(index - 1)
				})
			});
			if (index < total - 1) nav.push({
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.page.next")
				},
				value: actionValue({
					kind: "model-page",
					page: String(index + 1)
				})
			});
			elements.push({
				tag: "action",
				actions: nav
			});
		}
	}
	elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: current === void 0 ? currentSelection === void 0 ? t("panel.model.noneSelected") : t("card.currentNote", { label: currentSelection }) : t("card.currentNote", { label: current.label })
		}]
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("panel.model.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* Build the approval card for one `approval/request`: the tool and the
* asker's reason, with Allow-once / Reject buttons. The card is a standalone
* interaction (not part of the streaming-card state machine).
* @param toolName - the tool the approval is about.
* @param reason - the asker's human-readable explanation, or undefined.
* @param requestId - the approval request id echoed in the button values.
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildApprovalCard(toolName, reason, requestId, mention = "") {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.approval.neededTitle")
			},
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
				actions: [{
					tag: "button",
					text: {
						tag: "plain_text",
						content: t("card.approval.allowOnce")
					},
					type: "primary",
					value: actionValue({
						kind: "approval",
						decision: "allow",
						id: requestId
					})
				}, {
					tag: "button",
					text: {
						tag: "plain_text",
						content: t("card.approval.reject")
					},
					type: "danger",
					value: actionValue({
						kind: "approval",
						decision: "reject",
						id: requestId
					})
				}]
			}
		]
	};
}
/** The static card an approval card becomes once a decision is made (no
*  buttons — further taps do nothing). */
function buildApprovalDecidedCard(outcome) {
	const label = outcome === "allowed-once" ? t("card.approval.outcome.allowedOnce") : outcome === "rejected" ? t("card.approval.outcome.rejected") : outcome === "unavailable" ? t("card.approval.outcome.unavailable") : t("card.approval.outcome.cancelled");
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.approval.doneTitle")
			},
			template: "wathet"
		},
		elements: [{
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: label
			}]
		}]
	};
}
/**
* Build the question card for one `AskUserQuestionItem`. Single-select
* questions answer on the first option tap; multi-select questions toggle
* options (re-posted with checkmarks) and confirm via a Submit button;
* free-text questions (no options) ask the user to reply with a message.
* @param question - the question to display (its id is echoed in the button
*   values — the bridge prefixes it into the registry key).
* @param selected - currently selected option labels (multi-select re-post).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildQuestionCard(question, selected = [], mention = "") {
	const planReview = question.intent?.kind === "plan-review" && question.detail !== void 0 && question.multiSelect === false && question.options.length <= 2 && question.options.some((option) => option.label === question.intent.approve);
	const title = question.header === void 0 || question.header.trim() === "" ? planReview ? t("card.question.planReviewTitle") : t("card.question.title") : truncateHead(stripAngleBrackets(question.header.trim()), 80);
	const detail = question.detail === void 0 || question.detail === "" ? "" : `\n\n${truncateHead(stripAngleBrackets(question.detail), 2e4)}`;
	const elements = [{
		tag: "markdown",
		content: `${mention}**${truncateHead(stripAngleBrackets(question.question), 2e3)}**${detail}`
	}, { tag: "hr" }];
	if (question.options.length === 0) {
		elements.push({
			tag: "markdown",
			content: t("card.question.freeTextHint")
		});
		elements.push({
			tag: "action",
			actions: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.question.cancel")
				},
				type: "default",
				value: actionValue({
					kind: "question-cancel",
					id: question.id
				})
			}]
		});
		return {
			config: { wide_screen_mode: true },
			header: {
				title: {
					tag: "plain_text",
					content: title
				},
				template: planReview ? "orange" : "wathet"
			},
			elements
		};
	}
	const described = question.options.filter((option) => option.description !== void 0 && option.description !== "");
	if (described.length > 0) elements.push({
		tag: "markdown",
		content: described.map((option) => `**${stripAngleBrackets(option.label)}** — ${truncateHead(stripAngleBrackets(option.description ?? ""), 1e3)}`).join("\n\n")
	});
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
			value: question.multiSelect ? actionValue({
				kind: "question-toggle",
				id: question.id,
				option: option.label
			}) : actionValue({
				kind: "question",
				id: question.id,
				answer: option.label
			})
		};
	});
	for (let index = 0; index < buttons.length; index += 5) elements.push({
		tag: "action",
		actions: buttons.slice(index, index + 5)
	});
	if (question.multiSelect) elements.push({
		tag: "action",
		actions: [{
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.question.submit")
			},
			type: "primary",
			value: actionValue({
				kind: "question-submit",
				id: question.id
			})
		}, {
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.question.cancel")
			},
			type: "default",
			value: actionValue({
				kind: "question-cancel",
				id: question.id
			})
		}]
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: title
			},
			template: planReview ? "orange" : "wathet"
		},
		elements
	};
}
/** The static card a question card becomes once answered (no buttons). */
function buildQuestionAnsweredCard(question, answer) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.question.title")
			},
			template: "wathet"
		},
		elements: [{
			tag: "markdown",
			content: `**${stripAngleBrackets(question)}**`
		}, {
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("card.question.answeredNote", { answer })
			}]
		}]
	};
}
/** The connection line label per state — resolved at CALL time so the
*  active locale's wording is used (a module-load lookup would freeze the
*  default locale before `apply()` configures it). */
function connectionLabel(connection) {
	return t(`card.status.conn.${connection}`);
}
/**
* Build the `/feishu-status` diagnostic card: app id, live connection
* state, session count, and last inbound activity — the health of the
* surface at a glance.
* @param view - the current status snapshot.
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildStatusCard(view) {
	const last = view.lastInboundAt === void 0 ? t("card.status.never") : new Date(view.lastInboundAt).toISOString();
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("card.status.title")
			},
			template: "wathet"
		},
		elements: [{
			tag: "markdown",
			content: [
				t("card.status.app", { appId: view.appId }),
				t("card.status.connection", { state: connectionLabel(view.connection) }),
				t("card.status.sessions", { count: view.sessionCount }),
				t("card.status.lastInbound", { time: last })
			].join("\n")
		}]
	};
}
/** Longest preview folded into a queue-card header. */
const QUEUE_HEADER_CHARS = 40;
/** Catalog key per non-queued lifecycle state (message-queue). */
const QUEUE_STATUS_TITLE = {
	editing: "card.queue.title.editing",
	steering: "card.queue.title.steering",
	steered: "card.queue.title.steered",
	sent: "card.queue.title.sent",
	removed: "card.queue.title.removed"
};
/** The catalog key of the status marker shown on a terminal/in-progress
*  queue card. */
const QUEUE_STATUS_MARKER = {
	steering: "card.queue.marker.steering",
	steered: "card.queue.marker.steered",
	sent: "card.queue.marker.sent",
	removed: "card.queue.marker.removed"
};
/**
* Build ONE queue item's dedicated card (message-queue): a card per queued
* message, a state machine per card — no shared "N queued" card and no
* recall/re-post single-card invariant. The card renders the item's preview
* plus the actions (only while `queued`) or the lifecycle marker (steering /
* steered / sent / removed). The inline edit form is shown only in the
* `editing` state: a single `input` + a `form_submit` Submit + a Cancel
* button, with NO `default_value` (the verified `buildInputCard` shape — a
* `default_value` on the input is what produced the Feishu 400).
* @param item - the queue item to render.
* @param running - whether a turn is currently running (Steer availability).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildQueueItemCard(item, running) {
	const title = item.status === "queued" ? `⏳ ${truncateTail(item.text, QUEUE_HEADER_CHARS)}` : `⏳ ${t(QUEUE_STATUS_TITLE[item.status])}`;
	const elements = [];
	const marker = QUEUE_STATUS_MARKER[item.status];
	if (marker !== void 0) elements.push({
		tag: "markdown",
		content: t(marker)
	});
	if (!running && item.status === "queued") elements.push({
		tag: "markdown",
		content: t("card.queue.steerUnavailable")
	});
	elements.push({
		tag: "markdown",
		content: truncateTail(item.text, 200)
	});
	elements.push({ tag: "hr" });
	if (item.status === "queued") {
		const buttons = [];
		if (running) buttons.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.queue.steerButton")
			},
			value: actionValue({
				kind: "queue-steer",
				id: item.id
			})
		});
		buttons.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.queue.edit")
			},
			value: actionValue({
				kind: "queue-edit",
				id: item.id
			})
		});
		buttons.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.queue.remove")
			},
			type: "default",
			value: actionValue({
				kind: "queue-remove",
				id: item.id
			})
		});
		elements.push({
			tag: "action",
			actions: buttons
		});
	} else if (item.status === "editing") {
		elements.push({
			tag: "form",
			name: "queue-edit",
			elements: [{
				tag: "input",
				name: "text",
				placeholder: {
					tag: "plain_text",
					content: t("card.queue.editPlaceholder")
				}
			}, {
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.queue.submit")
				},
				type: "primary",
				name: "queue-edit-submit",
				action_type: "form_submit",
				value: actionValue({
					kind: "queue-edit-submit",
					id: item.id
				})
			}]
		});
		elements.push({
			tag: "action",
			actions: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("card.queue.cancel")
				},
				type: "default",
				value: actionValue({
					kind: "queue-edit-cancel",
					id: item.id
				})
			}]
		});
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: title
			},
			template: "wathet"
		},
		elements
	};
}
// src/cards/InteractionCardController.js
/**
* InteractionCardController: the approval/question card flows.
*
* The surface's answerers (`handleApprovalRequest`, `askQuestions`) post a
* card, wait for the card callback (or timeout / abort), and settle exactly
* once — through the {@link InteractionRegistry}. This controller owns those
* flows plus the multi-select / free-text question state and the
* approval/question card actions, behind the {@link InteractionCardHost}
* seam. The Bridge keeps only the message routing that feeds it (a free-text
* answer arrives as the next chat message).
*
* @module @dsh-feishu/dsh-feishu/cards/InteractionCardController
*/
/** The interaction card controller. One instance per bridge. */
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
			messageId = (await this.host.transport.sendCard(chatId, buildApprovalCard(request.toolName, request.reason, requestId, this.host.cardMentionFor(chatId)))).messageId;
		} catch (error) {
			this.host.logger.warn(`approval card send failed: ${String(error)}`);
			return "unavailable";
		}
		return new Promise((resolve) => {
			this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
				this.host.logger.debug(`approval ${requestId} settled: ${String(outcome)}`);
				const settled = outcome;
				setTimeout(() => {
					this.host.transport.updateCard(messageId, buildApprovalDecidedCard(settled)).catch((error) => {
						this.host.logger.warn(`approval card settle update failed: ${String(error)}`);
					});
				}, 0);
				this.host.syncCard(chatId);
				resolve(settled);
			}, this.host.interactionTimeoutMs);
			if (request.signal !== void 0) request.signal.addEventListener("abort", () => {
				this.interactions.abort(requestId, "cancelled");
			});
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
			return { answers: request.questions.map((question) => ({
				id: question.id,
				selected: []
			})) };
		}
		if (request.questions.length === 0) return { answers: [] };
		const ownerOpenId = this.host.requesterOpenIdFor?.(chatId);
		this.host.logger.debug(`question request: ${request.questions.length} item(s) -> chat ${chatId}`);
		const answers = /* @__PURE__ */ new Map();
		let resolveAllPromise;
		const allDone = new Promise((resolve) => {
			resolveAllPromise = resolve;
		});
		let pendingCount = request.questions.length;
		let settled = false;
		const resolveAll = () => {
			if (settled) return;
			settled = true;
			resolveAllPromise();
		};
		const settleOne = (answer) => {
			if (answers.has(answer.id)) return;
			this.host.logger.debug(`question ${answer.id} settled: ${answer.selected.join(", ") || answer.custom || "(empty)"}`);
			answers.set(answer.id, answer);
			pendingCount -= 1;
			if (pendingCount <= 0) resolveAll();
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
				settleOne({
					id: question.id,
					selected: []
				});
				continue;
			}
			const messageId = sent.messageId;
			const finalizeCard = (targetMessageId, answerText) => {
				setTimeout(() => {
					this.host.transport.updateCard(targetMessageId, buildQuestionAnsweredCard(question.question, answerText)).catch((error) => {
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
					settleOne({
						id: question.id,
						selected: [],
						...text === "" ? {} : { custom: text }
					});
				}, this.host.interactionTimeoutMs);
				continue;
			}
			if (view.multiSelect) {
				this.questionState.set(requestId, {
					chatId,
					view,
					selection: [],
					messageId
				});
				this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
					const state = this.questionState.get(requestId);
					this.questionState.delete(requestId);
					const selected = outcome === "cancelled" ? [] : state?.selection ?? [];
					finalizeCard(state?.messageId ?? messageId, selected.length === 0 ? "cancelled" : selected.join(", "));
					settleOne({
						id: question.id,
						selected
					});
				}, this.host.interactionTimeoutMs);
				continue;
			}
			this.interactions.register(requestId, chatId, messageId, ownerOpenId, (outcome) => {
				const cancelled = outcome === "cancelled";
				finalizeCard(messageId, cancelled ? "cancelled" : outcome);
				settleOne({
					id: question.id,
					selected: cancelled ? [] : [outcome]
				});
			}, this.host.interactionTimeoutMs);
		}
		let abortRequest;
		if (request.signal !== void 0) {
			abortRequest = () => {
				for (const [index, question] of request.questions.entries()) {
					const requestId = requestIds[index];
					if (requestId === void 0) continue;
					this.removeFreeTextRequest(chatId, requestId);
					if (!answers.has(question.id)) settleOne({
						id: question.id,
						selected: []
					});
					this.interactions.abort(requestId, "cancelled");
				}
				resolveAll();
			};
			request.signal.addEventListener("abort", abortRequest, { once: true });
			if (request.signal.aborted) abortRequest();
		}
		await allDone;
		if (request.signal !== void 0 && abortRequest !== void 0) request.signal.removeEventListener("abort", abortRequest);
		return { answers: request.questions.map((question) => answers.get(question.id) ?? {
			id: question.id,
			selected: []
		}) };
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
		if (queue === void 0) return false;
		while (queue.length > 0) {
			const awaiting = queue.shift();
			if (queue.length === 0) this.awaitingQuestionAnswers.delete(chatId);
			if (awaiting !== void 0 && this.interactions.resolveDirect(awaiting.requestId, chatId, senderOpenId, text)) return true;
		}
		this.awaitingQuestionAnswers.delete(chatId);
		return false;
	}
	/** Remove one free-text request without disturbing the rest of the queue. */
	removeFreeTextRequest(chatId, requestId) {
		const queue = this.awaitingQuestionAnswers.get(chatId);
		if (queue === void 0) return;
		const remaining = queue.filter((entry) => entry.requestId !== requestId);
		if (remaining.length === 0) this.awaitingQuestionAnswers.delete(chatId);
		else this.awaitingQuestionAnswers.set(chatId, remaining);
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
				if (id === void 0 || decision !== "allow" && decision !== "reject") return;
				this.interactions.resolveOnce(id, action.chatId, action.messageId, action.operatorOpenId, decision === "allow" ? "allowed-once" : "rejected");
				return;
			}
			case "question": {
				const id = action.value.id;
				const answer = action.value.answer;
				if (id === void 0 || answer === void 0) return;
				this.interactions.resolveOnce(this.questionRequestId(id), action.chatId, action.messageId, action.operatorOpenId, answer);
				return;
			}
			case "question-toggle": {
				const id = this.questionRequestId(action.value.id ?? "");
				const option = action.value.option;
				const state = this.questionState.get(id);
				if (state === void 0 || option === void 0) return;
				if (!this.interactions.accepts(id, action.chatId, action.messageId, action.operatorOpenId)) return;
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
			default: return;
		}
	}
	/** Accept ht.4 opaque ids while tolerating callbacks from older cards. */
	questionRequestId(value) {
		return value.startsWith("question-") ? value : `question-${value}`;
	}
};
// src/workspace-path.js
/** Resolve an existing file while enforcing the session workspace boundary. */
/** Resolve `input` against `cwd` and reject traversal and symlink escapes. */
async function resolveWorkspaceFile(cwd, input) {
	const root = await realpath(cwd);
	const target = await realpath(resolve(cwd, input));
	const pathFromRoot = relative(root, target);
	if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) throw new Error("path is outside the active workspace");
	return target;
}
// src/outbound-message.js
/**
* Cross-session Feishu text messaging: a send_feishu_message tool usable from
* ANY DSH session, even when that session is not mapped to a Feishu chat.
* Without chatId it targets the session's bound chat (if any), then the most
* recently active Feishu chat.
*/
/**
* Resolve a target Feishu chat from any DSH session: an explicit id wins, then
* this session's mapped chat, then the most recently active chat, then any
* known chat. Shared by send_feishu_message and send_file.
*/
function resolveFeishuChatId(host, sessionId, provided) {
	const explicit = typeof provided === "string" ? provided.trim() : "";
	if (explicit !== "") return explicit;
	if (sessionId !== void 0) {
		const mapped = host.sessionMap.chatFor(sessionId);
		if (typeof mapped === "string" && mapped !== "") return mapped;
	}
	const recent = (host.recentChatIds?.() ?? []).find((id) => typeof id === "string" && id !== "");
	if (recent !== void 0) return recent;
	const chats = host.sessionMap.chats?.() ?? [];
	return chats.length > 0 ? chats[chats.length - 1] : "";
}
function registerFeishuMessageTool(ctx, host) {
	const tools = ctx.get("tools");
	if (tools === void 0) {
		host.logger.warn("outbound send_feishu_message: tools service absent, tool not registered");
		return;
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
				return [{
					type: "text",
					text: chatId === "" ? "Sent the Feishu message." : "Sent the Feishu message to " + chatId + "."
				}];
			}
		},
		async execute(args, exec) {
			if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("send_feishu_message: arguments must be an object");
			const text = args.text;
			if (typeof text !== "string" || text.trim() === "") throw new Error("send_feishu_message: text is required");
			if (text.length > 2e4) throw new Error("send_feishu_message: text is too long (max 20000 characters)");
			const sessionId = exec?.agent?.session?.id;
			const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
			if (chatId === "") throw new Error("send_feishu_message: no Feishu chat is known yet — message the bot once before using this tool");
			try {
				await host.transport.sendText(chatId, text);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				host.logger.warn("outbound send_feishu_message: send failed: " + message);
				throw new Error("send_feishu_message: failed to send (" + message + ")");
			}
			host.logger.debug("outbound send_feishu_message -> chat " + chatId + ": " + text.slice(0, 80));
			return {
				chatId,
				sent: true
			};
		}
	});
}
// src/outbound.js
/**
* Outbound files/images: a `send_file` tool the agent can call to deliver a
* workspace file or image to the Feishu chat.
*
* dsh has no host-level "agent produced a file" event, so instead of
* guessing from `tool/result` or fs observation, the surface registers a
* first-class tool the agent calls deliberately. The tool resolves the path
* against the chat's pinned working directory, reads the bytes, classifies
* image vs file by extension + magic bytes, uploads through the
* message-resource API, posts a native Feishu image/file message, and shows
* a `📤 Sent` receipt card. Active and self-describing — no heuristics, no
* false positives.
*
* @module @dsh-feishu/dsh-feishu/outbound
*/
/** Image containers recognized by `sniffExtension` (sent as image messages). */
const IMAGE_EXTENSIONS = /* @__PURE__ */ new Set([
	"png",
	"jpg",
	"gif",
	"webp"
]);
/**
* Resolve a send target path against a working directory. The producer tools
* (`write`/`edit`) carry an ABSOLUTE path in their `meta.diffs[].path`, while
* the surface accepts a workspace-relative path too. An absolute path is used
* as-is; a relative path is joined onto the cwd. Never re-join an absolute
* path onto a cwd — that double-prefixes it (the #31 chip-click bug).
*/
/** A short announcement before the file is sent. When the agent provided a
*  description (English; the intro IS the description), it is used verbatim;
*  otherwise fall back to `Sending <name>:`. No fixed i18n prefix. */
function sendIntro(description, name) {
	if (typeof description === "string" && description.trim() !== "") return description;
	return t("outbound.sendingFile", { name });
}
/** Classify a path's extension as an image container (image message) or file. */
function isImagePath(path) {
	const ext = basename(path).split(".").pop()?.toLowerCase() ?? "";
	return IMAGE_EXTENSIONS.has(ext);
}
/** Verify that the file body is one of the image containers Feishu accepts.
* A user-controlled `.png` suffix alone must not route arbitrary bytes to the
* image endpoint. */
async function hasSupportedImageMagic(path) {
	const handle = await open(path, "r");
	try {
		const head = Buffer.alloc(12);
		const { bytesRead } = await handle.read(head, 0, head.length, 0);
		const data = head.subarray(0, bytesRead);
		const startsWith = (bytes) => bytes.every((value, index) => data[index] === value);
		return startsWith([
			137,
			80,
			78,
			71
		]) || startsWith([
			255,
			216,
			255
		]) || data.subarray(0, 4).toString("ascii") === "GIF8" || data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
	} finally {
		await handle.close();
	}
}
/** Stream one validated workspace file through the transport when supported. */
async function sendFileFromPath(transport, chatId, filePath, preferImage = isImagePath(filePath)) {
	const info = await stat(filePath);
	if (!info.isFile()) throw new Error("not a file");
	if (info.size <= 0) throw new Error("empty files cannot be uploaded to Feishu");
	if (info.size > 31457280) throw new Error(`file exceeds Feishu's 30 MB upload limit (${info.size} bytes)`);
	const name = basename(filePath);
	const asImage = preferImage && info.size <= 10485760 && await hasSupportedImageMagic(filePath);
	if (asImage) {
		if (transport.sendImagePath !== void 0) await transport.sendImagePath(chatId, name, filePath);
		else await transport.sendImage(chatId, name, new Uint8Array(await readFile(filePath)));
	} else if (transport.sendFilePath !== void 0) await transport.sendFilePath(chatId, name, filePath);
	else await transport.sendFile(chatId, name, new Uint8Array(await readFile(filePath)));
	return {
		name,
		bytes: info.size,
		kind: asImage ? "image" : "file"
	};
}
/**
* Register the `send_file` tool on the provided context. Feature-detect:
* `tools` is an optional dsh-base service — when absent, the surface logs
* loudly and skips registration so the agent never sees a broken tool.
* @param ctx - the cordis context (the surface's `apply` context).
* @param host - the closed-over host capabilities (transport, session map).
* @returns a disposer that unregisters the tool, or `undefined` when the
*   `tools` service is not mounted.
*/
function registerSendFileTool(ctx, host) {
	const tools = ctx.get("tools");
	if (tools === void 0) {
		host.logger.warn("outbound send_file: tools service absent, tool not registered");
		return;
	}
	return tools.register({
		name: "send_file",
		description: "Send a file or image from the workspace to a Feishu chat from ANY DSH session. The path is relative to the pinned working directory. The user receives the file as a native Feishu image/file message, preceded by your `description` (or `Sending <name>:` when none given). Use when the user asked for (or would benefit from) a concrete artifact — a plot, screenshot, generated document, report, CSV, etc. When chatId is omitted it targets the session's mapped chat, otherwise the most recently active Feishu chat.",
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Workspace-relative path of the file/image to send."
				},
				description: {
					type: "string",
					description: "A short, human, English explanation of what is being sent; it is shown verbatim before the file (e.g. `greetings.py 模块示例文件:`). The intro line IS this text."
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
				const name = typeof value === "object" && value !== null && "name" in value ? String(value.name ?? "") : "";
				return [{
					type: "text",
					text: name === "" ? t("outbound.sent") : t("outbound.sentNamed", { name })
				}];
			}
		},
		async execute(args, exec) {
			if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("send_file: arguments must be an object");
			const { path, description } = args;
			if (typeof path !== "string" || path === "") throw new Error("send_file: `path` is required");
			if (description !== void 0 && typeof description !== "string") throw new Error("send_file: `description` must be a string");
			const cwd = exec.agent?.session.header.cwd;
			if (cwd === void 0 || exec.agent === void 0) throw new Error("send_file: no working directory for this session");
			const sessionId = exec.agent.session.id;
			const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
			if (chatId === "") throw new Error("send_file: no chat mapped for this session and no recent Feishu chat — pass chatId or message the bot first");
			let filePath;
			try {
				filePath = await resolveWorkspaceFile(cwd, path);
				if (!(await stat(filePath)).isFile()) throw new Error("not a file");
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				host.logger.warn(`outbound send_file ${path}: unreadable (${msg})`);
				throw new Error(`send_file: could not read '${path}' (${msg})`);
			}
			const name = basename(filePath);
			const isImage = isImagePath(path);
			try {
				try {
					await host.transport.sendText(chatId, sendIntro(description, name));
				} catch (introError) {
					host.logger.warn(`outbound send_file ${name}: intro message failed (${String(introError)})`);
				}
				const sent = await sendFileFromPath(host.transport, chatId, filePath, isImage);
				host.logger.debug(`outbound send_file ${name}: ${sent.bytes} bytes, ${sent.kind} -> chat ${chatId}`);
				return {
					name,
					sent: true
				};
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				host.logger.warn(`outbound send_file ${name}: send failed (${msg})`);
				throw new Error(`send_file: failed to send '${name}' (${msg})`);
			}
		}
	});
}
// src/cards/StreamingCardController.js
/**
* StreamingCardController: the streaming-card state machine.
*
* One authoritative {@link ChatCardState} per chat, one render path
* (`syncCard`), and the session-event → card pipeline (`handleEvent`). This
* is the state machine the UX is built on — the Bridge orchestrates agents
* and routes messages, but the card itself (state, render, event folding,
* the streaming card actions stop/copy/retry/row-details/toggle-rows) lives
* here, behind the {@link StreamingCardHost} seam.
*
* @module @dsh-feishu/dsh-feishu/cards/StreamingCardController
*/
/** Keep state bounded on a runaway stream; buildCard truncates to 45k chars for the card anyway. */
const MAX_STREAM_CONTENT_CHARS = 2e5;
function capStreamContent(text, max = MAX_STREAM_CONTENT_CHARS) {
	return text.length <= max ? text : "…" + text.slice(text.length - max + 1);
}
/** Narrow a session event to the compaction lifecycle (plugin-merged keys). */
function isCompactionLifecycleEvent(event) {
	const type = event.type;
	return type === "compaction/start" || type === "compaction/summary" || type === "compaction/end";
}
/**
* The `file_path` of a mutation tool call, parsed from its raw arguments JSON.
* The fs write/edit tools name the target in `file_path` (the schema key the
* model emits); a read also carries `file_path`, but callers gate on a
* `meta.diffs` mutation signal, so only write/edit reach this. Returns
* undefined when the field is absent or the arguments are not JSON.
*/
function filePathFromArguments(args) {
	if (args === void 0 || args === "") return void 0;
	try {
		const parsed = JSON.parse(args);
		return typeof parsed.file_path === "string" && parsed.file_path !== "" ? parsed.file_path : void 0;
	} catch {
		return;
	}
}
/** A fresh zeroed session stats accumulator (session-scoped, not per-turn). */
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
/** Sum one assistant step's `TokenUsage` (absent fields add nothing) into the
*  session accumulator. `usage` is the `assistant/message` event's optional
*  `usage` field, absent when the adapter reported none. */
function accumulateTokenUsage(stats, usage) {
	if (typeof usage !== "object" || usage === null) return;
	const u = usage;
	const num = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
	stats.tokenUsage.inputTokens += num(u.inputTokens);
	stats.tokenUsage.outputTokens += num(u.outputTokens);
	stats.tokenUsage.cacheReadTokens += num(u.cacheReadTokens);
	stats.tokenUsage.cacheWriteTokens += num(u.cacheWriteTokens);
	const context = num(u.inputTokens) + num(u.cacheReadTokens);
	if (context > 0) stats.currentContextTokens = context;
}
/**
* Build the turn-failure reason shown on the error card.
*
* This is a UX/UI hook, NOT a curated friendly copy: for now it returns the
* provider's raw `code: message` so the card is honest and diagnosable. A
* future UX pass decides how error codes map to friendly copy and how the
* text is written — here we only guarantee a non-empty result (a turn failure
* must always surface something concrete).
* @param error - the turn-failure error (`reason.error` on a `turn/end`
*   event): `code` is the stable category, `message` the provider text.
* @returns a non-empty `code: message` explanation.
*/
function friendlyTurnError(error) {
	const code = error.code ?? "";
	const message = error.message.trim();
	if (code !== "" && message !== "") return `${code}: ${message}`;
	if (code !== "") return code;
	if (message !== "") return message;
	return t("error.unspecified");
}
const MAX_TITLE_CHARS = 40;
/** Monotonic counter for think-row ids (stable across the turn). */
let thinkRowSeq = 0;
/**
* Derive the card title for a turn from the user's message.
* @param text - the inbound user message.
* @returns a single-line title capped at {@link MAX_TITLE_CHARS}.
*/
function turnTitle(text) {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length <= MAX_TITLE_CHARS ? oneLine : `${oneLine.slice(0, MAX_TITLE_CHARS)}…`;
}
/** Append a row, or update it in place when it already exists (by id). */
function upsertRow(state, row) {
	const index = state.rows.findIndex((existing) => existing.id === row.id);
	if (index >= 0) state.rows[index] = row;
	else state.rows.push(row);
}
/** Open a think row if reasoning is streaming and none is open. */
function ensureThinkRow(state, id) {
	if (state.openThinkId !== void 0) return;
	state.openThinkId = id;
	upsertRow(state, {
		kind: "think",
		id,
		text: "",
		settled: false
	});
}
/** Settle the open think row (reasoning for this block ended). */
function settleOpenThink(state) {
	if (state.openThinkId === void 0) return;
	const id = state.openThinkId;
	state.openThinkId = void 0;
	const index = state.rows.findIndex((row) => row.id === id);
	if (index >= 0 && state.rows[index]?.kind === "think") state.rows[index] = {
		...state.rows[index],
		settled: true
	};
}
/**
* The streaming-card state machine controller. One instance per bridge;
* state is per-chat.
*/
var StreamingCardController = class StreamingCardController {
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
		});
		this.pendingReactions.set(chatId, {
			messageId,
			reactionId
		});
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
		if (state === void 0) return;
		if (state.status === "working") {
			this.host.cards.patch(chatId, this.snapshot(chatId, state));
			return;
		}
		const messageId = this.host.cards.lastMessageId(chatId);
		if (messageId === void 0) return;
		const snapshot = this.snapshot(chatId, state);
		this.rememberFinishedRender(chatId, messageId, snapshot);
		const card = buildCard(snapshot);
		setTimeout(() => {
			this.host.transport.updateCard(messageId, card).catch((error) => {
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
		if (messageId === void 0) return;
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
			while (order.length > StreamingCardController.FINISHED_RENDER_LIMIT) {
				const evicted = order.shift();
				if (evicted !== void 0) perChat.delete(evicted);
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
		if (frozen === void 0) return false;
		const flipped = {
			...frozen,
			collapsed: !frozen.collapsed
		};
		this.finishedRenders.get(chatId)?.set(messageId, flipped);
		this.host.logger.debug(`streaming toggle-rows ${chatId}: historical card ${messageId} -> ${flipped.collapsed ? "collapsed" : "expanded"}`);
		const card = buildCard(flipped);
		setTimeout(() => {
			this.host.transport.updateCard(messageId, card).catch((error) => {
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
	/** Resolve action data by the exact card that was clicked, preferring its final render over a later live turn. */
	actionSnapshot(chatId, messageId) {
		const frozen = this.finishedRenders.get(chatId)?.get(messageId);
		if (frozen !== void 0) return frozen;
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
		if (pending === void 0) return;
		this.pendingReactions.delete(chatId);
		const terminal = status === "done" ? this.reactionEmojis().done : status === "stopped" ? this.reactionEmojis().stopped : this.reactionEmojis().error;
		if (pending.reactionId !== void 0) await this.host.transport.removeReaction(pending.messageId, pending.reactionId).catch((error) => {
			this.host.logger.warn(`ack reaction remove failed: ${String(error)}`);
		});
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
		if (state === void 0 || state.status !== "working") return;
		if (frame.type === "start") {
			this.liveAttempts.set(chatId, {
				attempt: frame.attemptId,
				revision: frame.revision
			});
			this.host.logger.debug(`streaming assistant-stream start ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision} turn ${frame.turn} step ${frame.step}`);
			return;
		}
		const live = this.liveAttempts.get(chatId);
		if (live !== void 0 && frame.attemptId === live.attempt && frame.revision < live.revision) {
			this.host.logger.debug(`streaming assistant-stream ${frame.type} ${chatId}: stale revision ${frame.revision} < ${live.revision}, ignored`);
			return;
		}
		this.liveAttempts.set(chatId, {
			attempt: frame.attemptId,
			revision: frame.revision
		});
		if (frame.type === "end") {
			settleOpenThink(state);
			this.host.logger.debug(`streaming assistant-stream end ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision}`);
			this.syncCard(chatId);
			return;
		}
		const chunk = frame.chunk;
		if (chunk === void 0) return;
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
				state.rows[index] = {
					...row,
					text: row.text + (chunk.text ?? "")
				};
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
				const title = plugin === "schedule" ? t("controller.reminder.title") : plugin === "compact" ? t("controller.info.compacting") : `⏰ ${plugin} notification`;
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
			case "user/message":
				if (this.pendingSteers.get(chatId)?.delete(event.data.id) === true) {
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
			case "turn/start": {
				const stats = this.sessionStatsFor(chatId);
				stats.turnCount += 1;
				this.host.logger.debug(`streaming turn/start ${chatId}: turn ${event.data.turn}`);
				if (this.host.resolveContextWindow !== void 0) {
					const cwd = this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd;
					this.host.resolveContextWindow(chatId, sessionId, cwd).then((window) => {
						if (window !== void 0) {
							stats.contextWindow = window;
							if (state.status === "working") this.syncCard(chatId);
						}
					}).catch((error) => {
						this.host.logger.warn(`streaming context-window ${chatId}: resolve failed (${String(error)})`);
					});
				}
				break;
			}
			case "assistant/attempt":
				settleOpenThink(state);
				this.host.logger.debug(`streaming assistant/attempt ${chatId}: turn ${event.data.turn} step ${event.data.step} streamed no surface message`);
				this.syncCard(chatId);
				break;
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
						if (row?.kind === "tool" && row.status === "running") return i;
					}
					return -1;
				})();
				const callRow = target >= 0 ? state.rows[target] : void 0;
				const meta = event.data.meta;
				if (meta !== void 0 && Array.isArray(meta.diffs)) {
					let path;
					if (meta.diffs.length > 0) {
						const first = meta.diffs[0];
						if (typeof first?.path === "string" && first.path !== "") path = first.path;
					} else path = filePathFromArguments(callRow?.args);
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
				} else this.host.logger.info(`turn completed for chat ${chatId}`);
				settleOpenThink(state);
				state.status = status;
				state.stopRequested = false;
				this.host.cards.patch(chatId, this.snapshot(chatId, state));
				await this.host.cards.finalize(chatId, status);
				this.captureFinishedRender(chatId, state);
				if (status !== "error" && state.content.trim() !== "") this.host.mobileRuntime?.offerGuide(chatId).catch((error) => this.host.logger.warn(`mobile guide entry: ${String(error)}`));
				await this.ackTurnEnd(chatId, status);
				const finalText = state.content.trim();
				if (finalText !== "") this.lastOutputs.set(chatId, finalText);
				if (status === "error") await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t("error.turnFailed", { error: state.errorText ?? t("error.unknown") })}`);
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
						if (state.content.trim() === "") state.content = message !== void 0 && typeof message === "string" ? `⚠️ ${message}` : t("controller.error.compactionFailed");
					}
					state.status = status;
					state.stopRequested = false;
					this.host.cards.patch(chatId, this.snapshot(chatId, state));
					await this.host.cards.finalize(chatId, status);
					this.captureFinishedRender(chatId, state);
					await this.ackTurnEnd(chatId, status);
					const finalText = state.content.trim();
					if (finalText !== "") this.lastOutputs.set(chatId, finalText);
					if (status === "error") await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t("controller.error.compactionFailedDetails")}`);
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
			case "mobile-open": {
				const runtime = this.host.mobileRuntime;
				if (runtime === void 0) return;
				const state = this.cardStates.get(action.chatId);
				const record = state?.status === "working" && this.host.cards.lastMessageId(action.chatId) === action.messageId ? state : this.finishedRenders.get(action.chatId)?.get(action.messageId);
				if (!record || record !== state && record.status === "working") return;
				return runtime.home(action.chatId);
			}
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
					if (output.length > 2e4) await this.host.transport.sendFile(action.chatId, "dsh-answer.txt", new TextEncoder().encode(output));
					else await this.host.transport.sendText(action.chatId, output);
				} else await this.host.transport.sendText(action.chatId, t("controller.info.nothingToCopy"));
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
					content: [{
						type: "text",
						text: prompt
					}],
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
					if (this.toggleHistoricalCard(action.chatId, action.messageId)) return;
					this.host.logger.warn(`toggle-rows ${action.chatId}: unretained card ${action.messageId} (not the live ${liveMessageId ?? "none"}) — ignored`);
					return;
				}
				const state = this.cardStates.get(action.chatId);
				if (state !== void 0) {
					state.collapsed = !state.collapsed;
					this.syncCard(action.chatId);
				} else this.host.logger.warn(`toggle-rows ${action.chatId}: no state for live card ${action.messageId}`);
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
					await this.host.transport.sendText(action.chatId, t("outbound.producedSendFailed", {
						path,
						message: msg
					}));
				}
				return;
			}
			case "send-log":
				this.host.logger.debug(`send-log ${action.chatId}: exporting the dsh-feishu log`);
				try {
					await this.host.sendLogFile(action.chatId);
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					this.host.logger.warn(`send-log ${action.chatId}: failed (${msg})`);
					await this.host.transport.sendText(action.chatId, t("controller.error.logSendFailed", { message: msg }));
				}
				return;
			default: return;
		}
	}
};
// src/directory.js
/**
* Working-directory resolution for user-supplied paths (/cd, /repo).
*
* @module @dsh-feishu/dsh-feishu/directory
*/
/** Resolve and validate a user-supplied working-directory path. */
function resolveDirectory(input) {
	const resolvedPath = resolve(input.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
	if (!existsSync(resolvedPath)) return {
		ok: false,
		error: `directory does not exist: ${resolvedPath}`
	};
	let isDir = false;
	try {
		isDir = statSync(resolvedPath).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir) return {
		ok: false,
		error: `not a directory: ${resolvedPath}`
	};
	return {
		ok: true,
		path: resolvedPath
	};
}
// src/workspace-compat.js
/**
* Workspace directory and status access across DSH 0.3 and 0.4.
*
* DSH 0.4 (workspace storage v3) removed `Workspace.path` and
* `Workspace.status()`: a workspace owns a default environment whose main
* directory is read through `registry.environments.mainDirectory(id)`.
* Prefer that API; the legacy fields keep older DSH versions working.
*/
/**
* Read the main directory of a workspace on both DSH API generations.
* @param {object|undefined} registry - the `ctx.workspaceRegistry` service.
* @param {object|undefined} workspace - a workspace record from the registry.
* @returns {string|undefined} the workspace's main directory, when readable.
*/
function workspaceMainDirectory(registry, workspace) {
	if (workspace === void 0 || workspace === null) return void 0;
	const environmentId = workspace.defaultEnvironmentId;
	if (environmentId !== void 0 && environmentId !== null && typeof registry?.environments?.mainDirectory === "function") try {
		const directory = registry.environments.mainDirectory(environmentId);
		if (typeof directory === "string" && directory !== "") return directory;
	} catch {}
	return typeof workspace.path === "string" ? workspace.path : void 0;
}
/**
* `Workspace.status()` replacement for DSH 0.4: stat the main directory.
* Legacy workspaces with their own status method are asked first.
* @param {object|undefined} workspace - a workspace record from the registry.
* @param {string|undefined} directory - its main directory.
* @returns {Promise<'ok'|'missing-dir'>} the old status vocabulary.
*/
async function workspaceDirectoryStatus(workspace, directory) {
	if (typeof workspace?.status === "function") try {
		return await workspace.status();
	} catch {
		return "missing-dir";
	}
	if (typeof directory !== "string" || directory === "") return "missing-dir";
	try {
		return (await stat(directory)).isDirectory() ? "ok" : "missing-dir";
	} catch {
		return "missing-dir";
	}
}
// src/model-args.js
/**
* /model argument parsing (`<provider>/<model>`).
*
* @module @dsh-feishu/dsh-feishu/model-args
*/
/**
* Parse a `/model` argument into a provider/model selection.
* @param raw - the raw argument (e.g. `deepseek-official/deepseek-r1`).
* @returns the selection, or a usage error.
*/
function parseModelArg(raw) {
	const trimmed = raw.trim();
	const slash = trimmed.split("/");
	const parts = slash.length === 2 ? slash : trimmed.split(/\s+/);
	const provider = parts[0]?.trim();
	const model = parts[1]?.trim();
	if (provider === void 0 || provider === "" || model === void 0 || model === "") return {
		ok: false,
		error: "usage: /model <provider>/<model> (e.g. /model deepseek-official/deepseek-v4-flash)"
	};
	return {
		ok: true,
		selection: {
			provider,
			model
		}
	};
}
// src/model-switch.js
/**
* Surface-local read cache for native per-Session model selection.
*
* The DSH Session controller owns model validation, durable projection and
* prompt routing. Feishu records the accepted value here only so cards can
* redraw immediately without importing or duplicating the Host Agent runtime.
*
* @module src/model-switch
*/
const refs = /* @__PURE__ */ new WeakMap();
/** Return the cache for one live Agent context, creating it on first write. */
function sessionSelectionFor(agentCtx) {
	let ref = refs.get(agentCtx);
	if (ref === void 0) {
		ref = {
			current: void 0,
			assembled: void 0
		};
		refs.set(agentCtx, ref);
	}
	return ref;
}
/** Read a previously accepted selection without creating cache state. */
function sessionSelection(agentCtx) {
	if (agentCtx === void 0) return void 0;
	return refs.get(agentCtx);
}
/** Record a selection after the native Session controller accepts it. */
function applySessionModelSwitch(agentCtx, selection, logger) {
	if (agentCtx === void 0) return;
	sessionSelectionFor(agentCtx).current = selection;
	logger?.debug(`[feishu] native model switch accepted ${selection.provider}/${selection.model}`);
}
// src/session-export.js
/**
* Session-log export: build a readable markdown transcript from a session's
* raw event log (for `/export` — the Feishu equivalent of the web's
* browser-download /export; the transcript is delivered as a file message).
*
* Pure function, no I/O. The input is a structural subset of `SessionEvent`
* (from `ctx.sessionQuery.readSession`), so the builder stays decoupled from
* the dsh session packages.
*
* @module @dsh-feishu/dsh-feishu/session-export
*/
/** The plain text of a message content block list (text blocks only). */
function blockText(content) {
	return (content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}
/** The transcript line(s) for one event, or `''` when the event renders
*  nothing (streaming deltas fold into their assembled message). */
function sessionExportLine(event) {
	switch (event.type) {
		case "user/message":
		case "message": {
			const message = event.data?.message;
			const role = message?.role ?? "user";
			const text = blockText(event.data?.content ?? message?.content);
			return text === "" ? "" : `## ${role}\n\n${text}`;
		}
		case "assistant/message": {
			const text = blockText(event.data?.message?.content);
			return text === "" ? "" : `## assistant\n\n${text}`;
		}
		case "tool/call": {
			const name = event.data?.name ?? "tool";
			const args = event.data?.arguments ?? "";
			return `## tool\n\n${args === "" ? name : `${name}\n\n\`\`\`json\n${args}\n\`\`\``}`;
		}
		case "tool/result": {
			const content = event.data?.message?.content;
			const nested = content?.[0]?.content;
			const text = blockText(nested ?? content);
			return text === "" ? "" : `\`\`\`\n${text}\n\`\`\``;
		}
		case "turn/end": return `---\n\n*turn ended: ${event.data?.reason?.kind ?? "completed"}*`;
		default: return "";
	}
}
/**
* Build the exported markdown transcript for a session log.
* @param events - the raw session events in log order.
* @param title - an optional session title for the header.
* @returns the markdown transcript (never truncated — the file message is
*   not bound by the card size cap).
*/
function buildSessionExport(events, title = void 0) {
	const header = [
		"# dsh-feishu session log",
		...title === void 0 || title === "" ? [] : [`\n> ${title}`],
		""
	].join("\n");
	const lines = events.map(sessionExportLine).filter((line) => line !== "");
	if (lines.length === 0) return `${header}\n_(no content)_\n`;
	return `${header}\n${lines.join("\n\n")}\n`;
}
// src/commands/surface.js
/**
* Surface command registration: the plugin-owned slash commands (and their
* panel buttons) behind a host seam.
*
* Every command declares a button label and category so the control panel
* can render the full command set as buttons; the button and the slash line
* execute the same handler. The Bridge implements {@link SurfaceCommandHost};
* this module owns the command COPY and the harness passthrough, so the
* Bridge's command block shrinks to one registration call.
*
* @module @dsh-feishu/dsh-feishu/commands/surface
*/
/**
* Surface-wrapped dsh web commands (mounted by dsh-base's command rows):
* thin handlers that ensure an agent, then execute the dsh registry command
* with the same arguments — the Feishu surface covers the web command set
* in-chat, buttons included. `/export` is intentionally absent: it is a
* Web-only command whose handler a browser download plugin observes.
*
* `/plan` and `/permission` are handled bespoke (state-aware): a bare
* `/plan` toggles plan mode instead of only entering it, and `/permission`
* opens a preset picker card instead of only reporting the current preset —
* a button press must be able to actually choose/switch (user report).
*/
const HARNESS_COMMANDS = [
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
/**
* Surface command name → its localized `/help` description key. The
* registry-facing `description` fields stay English (contract text); `/help`
* renders the localized copy instead. Unknown names (not ours) fall back to
* the English description.
*/
const COMMAND_HELP_KEYS = {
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
/** Mirror the harness /plan command's outcome wording for a toggle. */
function planModeResultText(target, outcome) {
	switch (outcome) {
		case "committed": return target ? t("command.info.planOn") : t("command.info.planOff");
		case "queued": return target ? t("command.info.planEnterNextStep") : t("command.info.planLeaveNextStep");
		case "cancelled": return t("command.info.planEntryCancelled");
		case "noop": return target ? t("command.info.planAlreadyActive") : t("command.info.planAlreadyInactive");
	}
}
/**
* Execute one harness command through the dsh registry (shared by the
* web-command wrappers): ensure an agent, run the line, map the result.
*/
async function runHarnessCommand(host, invocation, name) {
	if (host.executeCommand === void 0) return {
		kind: "error",
		text: t("command.error.cmdUnavailableRegistry", { name })
	};
	const agent = await host.ensureAgent(invocation.chatId);
	const result = await host.executeCommand(agent, `/${name}${invocation.rawInput}`);
	if (result !== void 0) return result;
	return {
		kind: "error",
		text: t("command.error.cmdUnavailableDeployment", { name })
	};
}
/** Localize a group-mention mode id for the /status report. */
function mentionModeLabel(mode) {
	switch (mode) {
		case "always": return t("command.status.mention.always");
		case "never": return t("command.status.mention.never");
		case "ambient": return t("command.status.mention.ambient");
		case "topic": return t("command.status.mention.topic");
		default: return t("command.status.mention.always");
	}
}
/**
* Register the built-in surface commands.
* @param commands - the surface command registry.
* @param host - the surface seam (Bridge implements it).
*/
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
				return `/${command.name}${command.usage === void 0 ? "" : ` ${command.usage}`} — ${helpKey === void 0 ? command.description : t(helpKey)}`;
			}).join("\n");
			return {
				kind: "success",
				text: `${t("command.help.title")}\n${lines}\n\n${t("command.help.hint")}`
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
			return {
				kind: "success",
				text: ""
			};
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
				await options.pushPanel(invocation.chatId, {
					kind: "input",
					command: "group"
				});
				return {
					kind: "success",
					text: ""
				};
			}
			const name = invocation.rawInput.trim() || "dsh-feishu";
			try {
				const { chatId } = await options.transport.createGroup(name, [invocation.senderOpenId]);
				return {
					kind: "success",
					text: t("command.info.groupCreated", {
						name,
						chatId
					})
				};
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
				return {
					kind: "success",
					text: t("command.result.stopped")
				};
			}
			return {
				kind: "error",
				text: t("command.error.noSessionStop")
			};
		}
	});
	commands.register({
		name: "cd",
		description: "Set this chat’s working directory (session restarts in it)",
		usage: "<path>",
		category: "session",
		buttonLabel: t("command.cmd.cd.label"),
		handler: async (invocation) => {
			const target = invocation.rawInput.trim();
			if (target === "") {
				await options.pushPanel(invocation.chatId, {
					kind: "input",
					command: "cd"
				});
				return {
					kind: "success",
					text: ""
				};
			}
			const resolved = resolveDirectory(target);
			if (!resolved.ok) return {
				kind: "error",
				text: resolved.error
			};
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
				if (!resolved.ok) return {
					kind: "error",
					text: resolved.error
				};
				roots = [resolved.path];
			}
			await options.pushPanel(invocation.chatId, {
				kind: "picker",
				picker: "repo",
				page: 0,
				...roots === void 0 ? {} : { roots }
			});
			return {
				kind: "success",
				text: ""
			};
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
				if (!resolved.ok) return {
					kind: "error",
					text: resolved.error
				};
				const registry = options.getWorkspaceRegistry?.();
				if (registry !== void 0) try {
					const existing = await registry.resolveByPath(resolved.path);
					const workspace = existing ?? await registry.create(resolved.path);
					const directory = workspaceMainDirectory(registry, workspace) ?? resolved.path;
					await options.sessionMap.setCwd(invocation.chatId, directory);
					await options.sessionMap.remint(invocation.chatId);
					options.resetChat(invocation.chatId);
					return {
						kind: "success",
						text: t(existing === void 0 ? "panel.action.workspaceAdded" : "panel.action.workspaceSelected", {
							name: workspace.title ?? resolved.path,
							path: directory
						})
					};
				} catch (error) {
					return {
						kind: "error",
						text: t("panel.action.workspaceAddFailed", { message: error instanceof Error ? error.message : String(error) })
					};
				}
				await options.pushPanel(invocation.chatId, {
					kind: "picker",
					picker: "workspace",
					page: 0,
					roots: [resolved.path]
				});
				return {
					kind: "success",
					text: ""
				};
			}
			await options.pushPanel(invocation.chatId, {
				kind: "picker",
				picker: "workspace",
				page: 0
			});
			return {
				kind: "success",
				text: ""
			};
		}
	});
	commands.register({
		name: "status",
		description: "Show this chat’s session status",
		category: "system",
		buttonLabel: t("command.cmd.status.label"),
		handler: async (invocation) => {
			const sessionId = options.sessionMap.get(invocation.chatId);
			const agent = sessionId === void 0 ? void 0 : options.agentStore.get(sessionId);
			const output = options.lastOutput(invocation.chatId);
			const cwd = options.sessionMap.cwdFor(invocation.chatId);
			let workspace = cwd ?? t("command.status.unknown");
			if (cwd !== void 0) try {
				const registered = await options.getWorkspaceRegistry?.()?.resolveByPath(cwd);
				if (registered !== void 0) {
					const directory = workspaceMainDirectory(options.getWorkspaceRegistry?.(), registered) ?? cwd;
					workspace = `${registered.title ?? cwd} (${directory})`;
				}
			} catch (error) {
				options.logger.warn(`status workspace lookup failed: ${String(error)}`);
			}
			const model = options.currentModelSelection?.(invocation.chatId) ?? t("command.status.unknown");
			const mode = await options.currentAgentPreset?.(invocation.chatId) ?? t("command.status.unknown");
			return {
				kind: "success",
				text: [
					t("command.status.chat", { id: invocation.chatId }),
					t("command.status.session", { id: sessionId === void 0 ? t("command.status.sessionNone") : sessionId }),
					t("command.status.workspace", { workspace }),
					t("command.status.model", { model }),
					t("command.status.mode", { mode }),
					t("command.status.agent", { state: agent !== void 0 ? t("command.status.agentLive") : t("command.status.agentIdle") }),
					t("command.status.lastOutput", { summary: output === void 0 ? t("command.status.lastOutputNone") : t("command.status.lastOutputChars", { count: output.length }) }),
					t("command.status.mentionMode", { mode: mentionModeLabel(options.groupMentionMode) })
				].join("\n")
			};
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
			return {
				kind: "success",
				text: ""
			};
		}
	});
	commands.register({
		name: "schedule",
		description: "List active reminders for this chat",
		category: "system",
		buttonLabel: t("command.cmd.schedule.label"),
		handler: async (invocation) => {
			const sessionId = options.sessionMap.get(invocation.chatId);
			if (sessionId === void 0) return {
				kind: "error",
				text: t("command.error.noSession")
			};
			if (options.listSchedules === void 0) return {
				kind: "error",
				text: t("command.error.scheduleUnavailable")
			};
			try {
				const active = await options.listSchedules(sessionId);
				if (active.length === 0) return {
					kind: "success",
					text: t("command.info.noReminders")
				};
				const now = Date.now();
				const lines = active.map((record) => {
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
						case "weekly":
							rule = t("command.schedule.rule.weekly", {
								weekdays: (record.weekdays ?? []).map((day) => day >= 1 && day <= 7 ? t(`command.schedule.weekday.${day}`) : String(day)).join(", "),
								time: record.time ?? "",
								timeZone: record.timeZone ?? ""
							});
							break;
						case "cron":
							rule = t("command.schedule.rule.cron", {
								expression: record.expression ?? "",
								timeZone: record.timeZone ?? ""
							});
							break;
						default: rule = t("command.schedule.rule.at", { at: record.scheduledAt });
					}
					return `${rule} · ${prompt} (${state})`;
				});
				return {
					kind: "success",
					text: `${t("command.schedule.title")}\n${lines.join("\n")}`
				};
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
		description: "Switch this session’s model (bare opens the picker); /model <provider>/<model> switches directly",
		usage: "<provider/model>",
		category: "system",
		buttonLabel: t("command.cmd.model.label"),
		handler: async (invocation) => {
			const raw = invocation.rawInput.trim();
			if (raw === "") {
				if (options.llm !== void 0) {
					await options.pushPanel(invocation.chatId, {
						kind: "picker",
						picker: "model",
						page: 0
					});
					return {
						kind: "success",
						text: ""
					};
				}
				const live = options.liveAgent(invocation.chatId);
				const switched = sessionSelection(live?.ctx)?.current;
				const selection = (switched !== void 0 ? {
					provider: switched.provider,
					model: switched.model
				} : live !== void 0 && live.options?.provider !== void 0 && live.options?.model !== void 0 ? {
					provider: live.options.provider,
					model: live.options.model
				} : void 0) ?? options.agentDefaultModel?.currentSelection();
				if (selection === void 0) return {
					kind: "error",
					text: t("command.error.modelSelectionUnavailable")
				};
				const effort = selection.reasoningEffort === void 0 ? "" : t("status.effortSuffix", { effort: selection.reasoningEffort });
				return {
					kind: "success",
					text: t("command.info.modelLine", {
						selection: `${selection.provider} · ${selection.model}`,
						effort
					})
				};
			}
			if (options.isWorking(invocation.chatId)) return {
				kind: "error",
				text: t("command.error.turnRunning")
			};
			const parsed = parseModelArg(raw);
			if (!parsed.ok) return {
				kind: "error",
				text: parsed.error
			};
			const selected = await options.selectModel(invocation.chatId, parsed.selection);
			return {
				kind: "success",
				text: t("command.info.modelSet", { selection: `${selected.provider} · ${selected.model}` })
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
				if (options.agentPresets === void 0) return {
					kind: "error",
					text: t("panel.action.agentPresetUnavailable")
				};
				await options.pushPanel(invocation.chatId, {
					kind: "picker",
					picker: "agent-preset",
					page: 0
				});
				return {
					kind: "success",
					text: ""
				};
			}
			return options.selectAgentPreset(invocation.chatId, preset);
		}
	});
	commands.register({
		name: "export",
		description: "Export this chat’s session log as a file",
		category: "system",
		buttonLabel: t("command.cmd.export.label"),
		handler: async (invocation) => {
			const sessionId = options.sessionMap.get(invocation.chatId);
			if (sessionId === void 0) return {
				kind: "error",
				text: t("command.error.exportNoSession")
			};
			if (options.readSession === void 0) return {
				kind: "error",
				text: t("command.error.exportUnavailable")
			};
			try {
				const log = await options.readSession(sessionId);
				const transcript = buildSessionExport(log.events);
				const fileName = `session-${sessionId}.md`;
				await options.transport.sendFile(invocation.chatId, fileName, new TextEncoder().encode(transcript));
				return {
					kind: "success",
					text: t("command.info.exportedEvents", {
						count: log.events.length,
						file: fileName
					})
				};
			} catch (error) {
				options.logger.warn(`session export failed: ${String(error)}`);
				const detail = String(error);
				const scopeHint = detail.includes("im:resource") ? t("inbound.unavailableUploadScope") : "";
				return {
					kind: "error",
					text: t("command.error.exportFailed", { detail }) + scopeHint
				};
			}
		}
	});
	commands.register({
		name: "sessions",
		description: "List saved sessions and act on one in this chat",
		category: "session",
		buttonLabel: t("command.cmd.sessions.label"),
		handler: async (invocation) => {
			await options.pushPanel(invocation.chatId, {
				kind: "sessions",
				archived: false
			});
			return {
				kind: "success",
				text: ""
			};
		}
	});
	commands.register({
		name: "resume",
		description: "Resume a saved session (bare opens the session list to pick one)",
		usage: "<id>",
		category: "session",
		buttonLabel: t("command.cmd.resume.label"),
		hiddenFromPanel: true,
		handler: async (invocation) => {
			const target = invocation.rawInput.trim();
			if (target === "") {
				await options.pushPanel(invocation.chatId, {
					kind: "sessions",
					archived: false
				});
				return {
					kind: "success",
					text: ""
				};
			}
			return await options.resumeSession(invocation.chatId, target);
		}
	});
	const startFresh = async (invocation) => {
		if (options.isWorking(invocation.chatId)) return {
			kind: "error",
			text: t("command.error.turnRunning")
		};
		if (options.sessionMap.get(invocation.chatId) === void 0) return {
			kind: "error",
			text: t("command.error.nothingToClear")
		};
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
	for (const spec of HARNESS_COMMANDS) commands.register({
		name: spec.name,
		description: spec.description,
		...spec.usage === void 0 ? {} : { usage: spec.usage },
		category: "system",
		buttonLabel: t(spec.buttonLabelKey),
		handler: async (invocation) => {
			if (invocation.rawInput.trim() === "" && (spec.name === "goal" || spec.name === "feedback")) {
				await options.pushPanel(invocation.chatId, {
					kind: "input",
					command: spec.name
				});
				return {
					kind: "success",
					text: ""
				};
			}
			if (options.isWorking(invocation.chatId)) return {
				kind: "error",
				text: t("command.error.turnRunning")
			};
			if (options.executeCommand === void 0) return {
				kind: "error",
				text: t("command.error.cmdUnavailableRegistry", { name: spec.name })
			};
			const agent = await options.ensureAgent(invocation.chatId);
			const result = await options.executeCommand(agent, `/${spec.name}${invocation.rawInput}`);
			if (result !== void 0) return result;
			return {
				kind: "error",
				text: t("command.error.cmdUnavailableDeployment", { name: spec.name })
			};
		}
	});
	commands.register({
		name: "permission",
		description: "Switch the permission preset — sandbox mode + approval policy",
		usage: "<preset>",
		category: "system",
		buttonLabel: t("command.cmd.permission.label"),
		handler: async (invocation) => {
			if (invocation.rawInput.trim() !== "") return runHarnessCommand(options, invocation, "permission");
			if (options.isWorking(invocation.chatId)) return {
				kind: "error",
				text: t("command.error.turnRunning")
			};
			if (options.permissionPresets === void 0) {
				options.logger.warn("[feishu] permissionPresets service unavailable; /permission degraded to report");
				return runHarnessCommand(options, invocation, "permission");
			}
			await options.pushPanel(invocation.chatId, {
				kind: "picker",
				picker: "permission",
				page: 0
			});
			return {
				kind: "success",
				text: ""
			};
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
			if (explicit === void 0 && raw !== "") return runHarnessCommand(options, invocation, "plan");
			if (options.isWorking(invocation.chatId)) return {
				kind: "error",
				text: t("command.error.turnRunning")
			};
			const planMode = options.planMode;
			if (planMode === void 0) {
				options.logger.warn("[feishu] planMode service unavailable; bare /plan degraded to harness behavior");
				return runHarnessCommand(options, invocation, "plan");
			}
			const agent = await options.ensureAgent(invocation.chatId);
			const state = planMode.get(agent);
			const target = explicit ?? !(state.pending ?? state.active);
			return {
				kind: "success",
				text: planModeResultText(target, planMode.set(agent, target))
			};
		}
	});
}
// src/commands.js
/**
* Surface command registry: plugin-owned slash commands plus the DSH
* passthrough fallback.
*
* Every command declares a button label and category so the control panel
* can render the full command set as buttons (everything-is-a-card); the
* button and the slash line execute the same handler.
*
* @module @dsh-feishu/dsh-feishu/commands
*/
/**
* Parse a slash line: `/name rest`. Not a command when the line does not
* start with `/` or the name is empty.
* @param line - the trimmed message text.
* @returns the parsed command, or `undefined`.
*/
function parseSlash(line) {
	if (!line.startsWith("/")) return void 0;
	const match = /^\/([A-Za-z0-9_-]+)([\s\S]*)$/.exec(line);
	if (match === null || match[1] === void 0) return void 0;
	return {
		name: match[1].toLowerCase(),
		rawInput: match[2] ?? ""
	};
}
/**
* Resolve a deliberately small set of exact, natural-language shortcuts to
* surface commands. Exact matching keeps ordinary prompts such as "help me
* refactor this" on the agent path while making the common mobile entry
* points discoverable without remembering slash syntax.
*
* @param {string} line - mention-stripped inbound text.
* @returns {{ name: string, rawInput: string } | undefined} the mapped command.
*/
function parseQuickAction(line) {
	const key = line.trim().toLocaleLowerCase();
	const command = QUICK_ACTIONS[key];
	return command === void 0 ? void 0 : {
		name: command,
		rawInput: ""
	};
}
/** @type {Readonly<Record<string, string>>} */
const QUICK_ACTIONS = Object.freeze({
	help: "panel",
	menu: "panel",
	panel: "panel",
	"帮助": "panel",
	"菜单": "panel",
	"面板": "panel",
	"操作面板": "panel",
	"工作区": "workspaces",
	"切换工作区": "workspaces",
	"选择工作区": "workspaces",
	"添加工作区": "workspaces",
	"新建工作区": "workspaces",
	"会话": "sessions",
	"会话列表": "sessions",
	"会话管理": "sessions",
	"切换会话": "sessions",
	"新会话": "new",
	"新对话": "new",
	"模型": "model",
	"切换模型": "model",
	"权限": "permission",
	"权限设置": "permission",
	"计划模式": "plan",
	"提醒": "schedule",
	"状态": "status",
	"插件状态": "feishu-status",
	"停止": "cancel",
	"导出会话": "export",
	workspaces: "workspaces",
	sessions: "sessions",
	"new chat": "new",
	model: "model",
	mode: "mode",
	"模式": "mode",
	"智能体模式": "mode",
	"切换模式": "mode",
	permissions: "permission",
	status: "status"
});
/** An ordered command registry. */
var CommandRegistry = class {
	byName = /* @__PURE__ */ new Map();
	order = [];
	/** Register a command; a duplicate name replaces the previous entry. */
	register(command) {
		if (!this.byName.has(command.name)) this.order.push(command);
		this.byName.set(command.name, command);
	}
	/** All commands, in registration order. */
	list() {
		return this.order;
	}
	/** One command by name, or `undefined`. */
	find(name) {
		return this.byName.get(name);
	}
};
// src/log-file.js
/**
* Shared log-file helpers: where dsh-feishu writes its dsh-feishu log and how
* the surface ships it to a chat.
*
* The console exporter appends every record to `$dataDir/logs/dsh-feishu.log`
* (see `consoleExporter`); this module locates that file and reads it so the
* `/log` command and the error-card "Export log" button can hand the raw log
* to the chat (the log is sent un-compressed so Feishu renders it readably).
*
* @module @dsh-feishu/dsh-feishu/log-file
*/
/** The absolute path of the persistent dsh-feishu log. */
function logFilePath(dataDir) {
	return join(dataDir, "logs", "dsh-feishu.log");
}
/**
* Read the dsh-feishu log for shipping.
* @param dataDir - the surface data directory the plugin resolved.
* @returns the raw log bytes + a display name, or a user-facing error when the
*   log is absent/unreadable.
*/
function readLogFile(dataDir) {
	const path = logFilePath(dataDir);
	if (!existsSync(path)) return {
		ok: false,
		error: `no dsh-feishu log at ${path} (writing it needs a running turn)`
	};
	try {
		const buffer = readFileSync(path);
		const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
		return {
			ok: true,
			content: new Uint8Array(buffer),
			name: `dsh-feishu-${stamp}.log`
		};
	} catch (error) {
		return {
			ok: false,
			error: `could not read the dsh-feishu log at ${path}: ${String(error)}`
		};
	}
}
// src/message-dedup.js
/**
* In-memory deduplication of inbound Feishu message ids.
*
* Feishu may redeliver an event (6-hour replay window, daemon restarts), so
* the surface must ignore a message id it has already processed. The bounded
* ring is persisted by the bridge when a surface-state store is present, so
* recent committed ids also survive process restarts.
*
* @module @dsh-feishu/dsh-feishu/message-dedup
*/
/** Bounded dedup set with FIFO eviction. */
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
		if (this.seen.has(messageId)) return false;
		this.seen.add(messageId);
		this.order.push(messageId);
		if (this.order.length > this.capacity) {
			const evicted = this.order.shift();
			if (evicted !== void 0) this.seen.delete(evicted);
			if (evicted !== void 0) this.committed.delete(evicted);
		}
		return true;
	}
	/** Mark a successful claim as durable. */
	commit(messageId) {
		if (!this.seen.has(messageId)) return false;
		this.committed.add(messageId);
		return true;
	}
	/** Release a failed in-flight claim so the event may be retried. */
	release(messageId) {
		if (!this.seen.delete(messageId)) return false;
		this.committed.delete(messageId);
		const index = this.order.indexOf(messageId);
		if (index >= 0) this.order.splice(index, 1);
		return true;
	}
	/** Restore committed ids from durable state, oldest first. */
	restore(messageIds) {
		for (const messageId of messageIds) if (typeof messageId === "string" && messageId !== "") {
			if (this.claim(messageId)) this.commit(messageId);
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
/**
* Panel action base class (Template Method) + action registry (Strategy).
*
* Every panel card action is a {@link PanelAction} subclass. The base class
* owns the lifecycle template — the order that makes every "panel reverts
* mid-action" bug impossible to reintroduce:
*
*   - `gate` (default: refuse when a turn runs and the action mutates);
*   - TRANSITION actions (isTransition → true): just navigate
*     (push/replace/pop) — the view's own showPanel handles loading;
*   - OPERATION actions: `runPanelOperation` — post an `⏳ Operating…`
*     placeholder FIRST (the callback-patch guarantee), run the business
*     work, post the result card, run the completion exit (which patches
*     again).
*
* A subclass implements `kind`, `isTransition`, and the hooks the chosen
* mode needs — the template forces the order, so no action can ever
* "forget" to patch before awaiting.
*
* The registry maps `action.value.kind` → action and dispatches; unknown
* kinds log and no-op. Registering a new action is one subclass + one
* `register` line (Open/Closed).
*
* @module @dsh-feishu/dsh-feishu/panel/actions/ActionRegistry
*/
/** Base class for ALL panel actions (Template Method). */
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
/** Strategy registry: `action.value.kind` → action handler. */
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
/**
* Panel state-machine shared types: the view stack model, the input/confirm
* sub-view copy, and the marker payloads stamped on card actions.
*
* The panel is a state machine — one authoritative view stack PER PANEL CARD
* (each card owns its stack: `Map<chatId, Map<messageId, PanelView[]>>`), one
* render path — NOT a set of ad-hoc patches. Every view renders in place on
* the card it was tapped on; a button PUSHES a sub-view, Back POPS, completion
* pops to the menu root.
*
* @module @dsh-feishu/dsh-feishu/panel/types
*/
/** Narrow a panel command marker to the input commands. */
function isPanelInputCommand(value) {
	return value === "cd" || value === "group" || value === "goal" || value === "feedback" || value === "rename-session" || value === "add-workspace" || value === "rename-workspace" || value === "find-session" || value === "find-workspace";
}
/** Which catalog keys each input command draws its copy from. */
const PANEL_INPUT_SPEC = {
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
/** Resolved copy for an input sub-view (translated at call time). */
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
/** Which catalog keys each confirm command draws its copy from. */
const PANEL_CONFIRM_SPEC = {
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
/** Resolved copy for a confirm sub-view (translated at call time). */
function panelConfirmCopy(command) {
	const spec = PANEL_CONFIRM_SPEC[command];
	return {
		title: t(spec.titleKey),
		message: t(spec.messageKey),
		confirmLabel: t(spec.confirmKey)
	};
}
// src/panel/actions/CommandActions.js
/**
* Command-family panel actions: the palette button (`command`), the input
* form submit (`panel-input-submit`) and the confirm submit
* (`panel-confirm`). All run the SAME handler as the slash line; the base
* class template guarantees the busy-placeholder-first patch for operations
* and the no-busy navigation for sub-view routes.
*
* @module @dsh-feishu/dsh-feishu/panel/actions/CommandActions
*/
/** Run one surface command handler with an invocation (shared by all three
*  command actions). */
function runCommand(chatId, operatorOpenId, command, rawInput) {
	return command.handler({
		chatId,
		senderOpenId: operatorOpenId,
		rawInput
	});
}
/** Whether a palette command opens a sub-view (the router). */
function subViewFor(name) {
	if (name === "cd" || name === "group" || name === "goal" || name === "feedback") return {
		view: "input",
		command: name
	};
	if (name === "sessions") return { view: "sessions" };
	if (name === "repo" || name === "model" || name === "permission" || name === "workspaces") return {
		view: "picker",
		picker: name === "workspaces" ? "workspace" : name
	};
	if (name === "mode") return {
		view: "picker",
		picker: "agent-preset"
	};
	if (name === "clear" || name === "compact") return {
		view: "confirm",
		command: name
	};
}
/** `command` — a panel palette button. Commands with a sub-view route to
*  that view (a transition — no busy); everything else runs the same
*  handler as the slash line and completes (direct-result half of the
*  principle). */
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
		const name = action.value.name;
		return name === void 0 || ctx.allowedWhileWorking(name);
	}
	async transition(ctx, action) {
		const route = subViewFor(action.value.name);
		if (route === void 0) return;
		if (route.view === "input") await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: route.command
		});
		else if (route.view === "sessions") await ctx.pushPanel(action.chatId, {
			kind: "sessions",
			archived: false,
			page: 0
		});
		else if (route.view === "picker") await ctx.pushPanel(action.chatId, {
			kind: "picker",
			picker: route.picker,
			page: 0
		});
		else await ctx.pushPanel(action.chatId, {
			kind: "confirm",
			command: route.command
		});
	}
	busyTitle(_ctx, action) {
		return action.value.name ?? t("panel.title");
	}
	work(ctx, action) {
		const name = action.value.name;
		const command = name === void 0 ? void 0 : ctx.findCommand(name);
		if (command === void 0) {
			ctx.services.logger.warn(`command button for unknown command ${name ?? "(missing)"}`);
			return;
		}
		return runCommand(action.chatId, action.operatorOpenId, command, "");
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** `panel-input-submit` — run a text-input command with the entered value.
*  `find-session` is a transition (re-filter the sessions view); rename and
*  the generic commands are operations. */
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
		const name = action.value.command;
		if (isPanelInputCommand(name)) return panelInputCopy(name).title;
		return t("panel.title");
	}
	async work(ctx, action) {
		const commandName = action.value.command;
		if (!isPanelInputCommand(commandName)) return;
		const rawInput = this.inputValue(action);
		if (commandName === "rename-session") {
			const sessionId = action.value.sessionId;
			if (sessionId === void 0 || sessionId === "") return;
			const view = ctx.panelViewFor(action.chatId);
			if (view.kind !== "input" || view.command !== "rename-session" || view.sessionId !== sessionId || !await ctx.canAccessSession(action.chatId, sessionId)) {
				ctx.services.logger.info(`ignoring session rename payload outside the current input view`);
				return;
			}
			const sessionTitle = ctx.services.sessionTitle;
			if (sessionTitle === void 0) return {
				kind: "error",
				text: t("panel.action.renameUnavailable")
			};
			return (async () => {
				try {
					let agent = ctx.services.agentStore.get(sessionId);
					if (agent === void 0) agent = await ctx.services.agentStore.resume(sessionId);
					const session = agent?.session;
					if (session === void 0) return {
						kind: "error",
						text: t("panel.action.sessionNotLoaded")
					};
					sessionTitle.rename(session, rawInput);
					return {
						kind: "success",
						text: t("panel.action.sessionRenamed", { sessionId })
					};
				} catch (error) {
					ctx.services.logger.warn(`session rename failed: ${String(error)}`);
					return {
						kind: "error",
						text: t("panel.action.renameFailed", { message: error instanceof Error ? error.message : String(error) })
					};
				}
			})();
		}
		if (commandName === "add-workspace") {
			const resolved = ctx.resolveDirectory(rawInput.trim());
			if (!resolved.ok) return {
				kind: "error",
				text: resolved.error
			};
			const registry = ctx.services.getWorkspaceRegistry?.();
			if (registry === void 0) return {
				kind: "error",
				text: t("panel.action.workspaceRegistryUnavailable")
			};
			return (async () => {
				try {
					const existing = await registry.resolveByPath(resolved.path);
					const workspace = existing ?? await registry.create(resolved.path);
					const directory = workspaceMainDirectory(registry, workspace) ?? resolved.path;
					await ctx.services.sessionMap.setCwd(action.chatId, directory);
					await ctx.services.sessionMap.remint(action.chatId);
					ctx.resetChat(action.chatId);
					return {
						kind: "success",
						text: t(existing === void 0 ? "panel.action.workspaceAdded" : "panel.action.workspaceSelected", {
							name: workspace.title ?? resolved.path,
							path: directory
						})
					};
				} catch (error) {
					ctx.services.logger.warn(`workspace add failed: ${String(error)}`);
					return {
						kind: "error",
						text: t("panel.action.workspaceAddFailed", { message: error instanceof Error ? error.message : String(error) })
					};
				}
			})();
		}
		if (commandName === "rename-workspace") {
			const workspaceId = action.value.workspaceId;
			const title = rawInput.trim();
			if (workspaceId === void 0 || workspaceId === "") return {
				kind: "error",
				text: t("panel.action.workspaceUnknown")
			};
			if (title === "") return {
				kind: "error",
				text: t("panel.action.workspaceNameRequired")
			};
			const registry = ctx.services.getWorkspaceRegistry?.();
			if (registry === void 0) return {
				kind: "error",
				text: t("panel.action.workspaceRegistryUnavailable")
			};
			const workspace = registry.get(workspaceId);
			if (workspace === void 0) return {
				kind: "error",
				text: t("panel.action.workspaceUnknown")
			};
			return (async () => {
				try {
					await workspace.setTitle(title);
					return {
						kind: "success",
						text: t("panel.action.workspaceRenamed", { name: title })
					};
				} catch (error) {
					ctx.services.logger.warn(`workspace rename failed: ${String(error)}`);
					return {
						kind: "error",
						text: t("panel.action.workspaceRenameFailed", { message: error instanceof Error ? error.message : String(error) })
					};
				}
			})();
		}
		const command = ctx.findCommand(commandName);
		if (command === void 0) return;
		return runCommand(action.chatId, action.operatorOpenId, command, rawInput);
	}
	async finish(ctx, action) {
		const commandName = action.value.command;
		const canReturn = ctx.canReturn(action.chatId);
		if (commandName === "rename-session") {
			if (canReturn) await ctx.popToDetail(action.chatId);
			else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
			return;
		}
		if (commandName === "rename-workspace") {
			if (canReturn) await ctx.popPanel(action.chatId);
			else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
			return;
		}
		if (commandName === "add-workspace") {
			if (canReturn) await ctx.popToMenu(action.chatId);
			else await ctx.replacePanel(action.chatId, {
				kind: "picker",
				picker: "workspace",
				page: 0
			});
			return;
		}
		if (canReturn) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
	/** The typed value from the form callback for this command's field. */
	inputValue(action) {
		const commandName = action.value.command;
		if (!isPanelInputCommand(commandName)) return "";
		const fieldName = panelInputCopy(commandName).fieldName;
		return action.formValue?.[fieldName] ?? "";
	}
};
/** `panel-confirm` — run a destructive command after confirmation. */
var PanelConfirmAction = class extends PanelAction {
	kind = "panel-confirm";
	allowedWhileWorking = false;
	busyTitle(_ctx, action) {
		const name = action.value.command;
		if (name === "clear" || name === "compact") return panelConfirmCopy(name).title;
		return t("panel.title");
	}
	work(ctx, action) {
		const commandName = action.value.command;
		const command = commandName === "clear" || commandName === "compact" ? ctx.findCommand(commandName) : void 0;
		if (command === void 0) return;
		return runCommand(action.chatId, action.operatorOpenId, command, "");
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** All command-family actions. */
const COMMAND_ACTIONS = [
	new CommandAction(),
	new PanelInputSubmitAction(),
	new PanelConfirmAction()
];
// src/panel/actions/NavigatorActions.js
/**
* Navigator panel actions: pure stack navigation (push/replace/pop) with no
* async business work — the "jump to a new panel view" half of the panel
* principle (a button that needs more interaction moves the panel). These
* are TRANSITION actions: no busy placeholder, no result card, no completion
* exit — the navigation IS the action.
*
* @module @dsh-feishu/dsh-feishu/panel/actions/NavigatorActions
*/
/** `panel` — the streaming card's ⚙️ Panel button: OPEN the control panel as
*  a FRESH card. (A stale panel card may be scrolled far up the chat;
*  popToMenu would silently update that off-screen card and the tap would
*  look dead — user report.) */
var PanelHomeAction = class extends PanelAction {
	kind = "panel";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const runtime = ctx.services.mobileRuntime;
		if (runtime && action.value.mobileOrigin === "reply") return runtime.home(action.chatId);
		await ctx.openPanel(action.chatId);
	}
};
/** `panel-page` — flip the palette page at the menu root only. */
var PanelPageAction = class extends PanelAction {
	kind = "panel-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
		if (ctx.panelViewFor(action.chatId).kind !== "menu") return;
		await ctx.replacePanel(action.chatId, {
			kind: "menu",
			page
		});
	}
};
/** `panel-back` — pop one stack level (the menu root never pops). */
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
/** `session-select` — open a session's detail sub-view. */
var SessionSelectAction = class extends PanelAction {
	kind = "session-select";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const sessionId = action.option ?? action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!await ctx.canAccessSession(action.chatId, sessionId)) {
			ctx.services.logger.info(`ignoring session selection outside the configured visibility scope`);
			return;
		}
		await ctx.pushPanel(action.chatId, {
			kind: "session-detail",
			sessionId
		});
	}
};
/** `session-page` — flip to another 20-row page of the sessions list. */
var SessionPageAction = class extends PanelAction {
	kind = "session-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const view = ctx.panelViewFor(action.chatId);
		if (view.kind !== "sessions") return;
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
		await ctx.replacePanel(action.chatId, {
			...view,
			page
		});
	}
};
/** `sessions-archived-toggle` — flip active ⇄ archived on the sessions view. */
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
/** `session-find` — open the find-session input (reach any session). */
var SessionFindAction = class extends PanelAction {
	kind = "session-find";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: "find-session"
		});
	}
};
/** `session-scope` — switch between all sessions and the current workspace. */
var SessionScopeAction = class extends PanelAction {
	kind = "session-scope";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		let requested = action.value.scope;
		if (requested !== "all" && requested !== "workspace" && requested !== "chat") return;
		if (ctx.services.sessionVisibility === "chat") requested = "chat";
		else if (ctx.services.sessionVisibility === "workspace" && requested === "all") requested = "workspace";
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
/** `workspace-find` — open the workspace name/path search input. */
var WorkspaceFindAction = class extends PanelAction {
	kind = "workspace-find";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: "find-workspace"
		});
	}
};
/** Open the add-workspace path input. */
var WorkspaceAddAction = class extends PanelAction {
	kind = "workspace-add";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: "add-workspace"
		});
	}
};
/** Open one registered workspace's management detail. */
var WorkspaceInspectAction = class extends PanelAction {
	kind = "workspace-inspect";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const workspaceId = action.option ?? action.value.workspaceId;
		if (workspaceId === void 0 || workspaceId === "") return;
		await ctx.pushPanel(action.chatId, {
			kind: "workspace-detail",
			workspaceId
		});
	}
};
/** Open the rename form for one registered workspace. */
var WorkspaceRenameAction = class extends PanelAction {
	kind = "workspace-rename";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const workspaceId = action.value.workspaceId;
		if (workspaceId === void 0 || workspaceId === "") return;
		await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: "rename-workspace",
			workspaceId
		});
	}
};
/** Open the destructive confirmation for removing a workspace registration. */
var WorkspaceRemoveAction = class extends PanelAction {
	kind = "workspace-remove";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const workspaceId = action.value.workspaceId;
		if (workspaceId === void 0 || workspaceId === "") return;
		await ctx.pushPanel(action.chatId, {
			kind: "workspace-remove-confirm",
			workspaceId
		});
	}
};
/** `session-rename` — open the rename-session input for one session. */
var SessionRenameAction = class extends PanelAction {
	kind = "session-rename";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		const view = ctx.panelViewFor(action.chatId);
		if (view.kind !== "session-detail" || view.sessionId !== sessionId || !await ctx.canAccessSession(action.chatId, sessionId)) {
			ctx.services.logger.info(`ignoring session rename outside the current detail view`);
			return;
		}
		await ctx.pushPanel(action.chatId, {
			kind: "input",
			command: "rename-session",
			sessionId
		});
	}
};
/** `repo-page` — flip the repo picker page. */
var RepoPageAction = class extends PanelAction {
	kind = "repo-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
		const view = ctx.panelViewFor(action.chatId);
		await ctx.replacePanel(action.chatId, {
			kind: "picker",
			picker: "repo",
			page,
			...view.kind === "picker" && view.picker === "repo" && view.roots !== void 0 ? { roots: view.roots } : {}
		});
	}
};
/** `workspace-page` — flip the workspace picker page. */
var WorkspacePageAction = class extends PanelAction {
	kind = "workspace-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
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
/** `model-page` — flip the model picker page. */
var ModelPageAction = class extends PanelAction {
	kind = "model-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
		await ctx.replacePanel(action.chatId, {
			kind: "picker",
			picker: "model",
			page
		});
	}
};
/** `agent-preset-page` — flip the Agent mode picker page. */
var AgentPresetPageAction = class extends PanelAction {
	kind = "agent-preset-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const page = Number(action.value.page);
		if (!Number.isInteger(page) || page < 0) return;
		await ctx.replacePanel(action.chatId, {
			kind: "picker",
			picker: "agent-preset",
			page
		});
	}
};
/** panel-refresh — re-render the current panel view from live state. */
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
/** All navigator actions (registered together). */
const NAVIGATOR_ACTIONS = [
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
/**
* Picker apply actions: the dropdown selection → apply → result → pop to
* menu half of the panel principle. One template (the base class) covers
* repo/model/permission picks; each subclass owns only its business step.
*
* @module @dsh-feishu/dsh-feishu/panel/actions/PickActions
*/
/** `repo-pick` — pin the working directory and remint a fresh session. */
var RepoPickAction = class extends PanelAction {
	kind = "repo-pick";
	allowedWhileWorking = false;
	busyTitle() {
		return t("card.repo.title");
	}
	async work(ctx, action) {
		const path = action.option ?? action.value.path;
		if (path === void 0 || path === "") return {
			kind: "error",
			text: t("panel.action.invalidProjectPick")
		};
		const resolved = ctx.resolveDirectory(path);
		if (!resolved.ok) return {
			kind: "error",
			text: resolved.error
		};
		await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
		await ctx.services.sessionMap.remint(action.chatId);
		ctx.resetChat(action.chatId);
		return {
			kind: "success",
			text: t("command.info.cwdSetRestart", { path: resolved.path })
		};
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** `workspace-pick` — pin the working directory and remint a fresh session
*  (the same apply semantics as a repo pick, for an ordinary workspace
*  directory). */
var WorkspacePickAction = class extends PanelAction {
	kind = "workspace-pick";
	allowedWhileWorking = false;
	busyTitle() {
		return t("card.workspace.title");
	}
	async work(ctx, action) {
		const path = action.option ?? action.value.path;
		if (path === void 0 || path === "") return {
			kind: "error",
			text: t("panel.action.invalidProjectPick")
		};
		const resolved = ctx.resolveDirectory(path);
		if (!resolved.ok) return {
			kind: "error",
			text: resolved.error
		};
		await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
		await ctx.services.sessionMap.remint(action.chatId);
		ctx.resetChat(action.chatId);
		return {
			kind: "success",
			text: t("command.info.cwdSetRestart", { path: resolved.path })
		};
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** Toggle the current workspace in the durable favourites list. */
var WorkspaceFavoriteToggleAction = class extends PanelAction {
	kind = "workspace-favorite-toggle";
	allowedWhileWorking = true;
	busyTitle() {
		return t("card.workspace.title");
	}
	async work(ctx, action) {
		const path = action.value.path;
		if (path === void 0 || path === "") return {
			kind: "error",
			text: t("panel.action.invalidProjectPick")
		};
		const resolved = ctx.resolveDirectory(path);
		if (!resolved.ok) return {
			kind: "error",
			text: resolved.error
		};
		return {
			kind: "success",
			text: await ctx.services.sessionMap.toggleFavoriteWorkspace(resolved.path) ? t("command.info.workspaceFavorited", { path: resolved.path }) : t("command.info.workspaceUnfavorited", { path: resolved.path })
		};
	}
	async finish(ctx, action) {
		await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** `permission-pick` — switch the permission preset through the service. */
var PermissionPickAction = class extends PanelAction {
	kind = "permission-pick";
	allowedWhileWorking = false;
	busyTitle() {
		return t("command.cmd.permission.label");
	}
	work(ctx, action) {
		const preset = action.option ?? action.value.preset;
		if (preset === void 0 || preset === "") return;
		const service = ctx.services.permissionPresets;
		const agent = ctx.liveAgent(action.chatId);
		if (service === void 0 || agent === void 0) return {
			kind: "error",
			text: t("panel.action.permissionPickUnavailable")
		};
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
		return {
			kind: "success",
			text: t("command.info.permissionSwitched", { preset: permissionPresetLabel(service.optionOf(preset).name ?? preset) })
		};
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** `model-pick` — set the deployment default model. */
var ModelPickAction = class extends PanelAction {
	kind = "model-pick";
	allowedWhileWorking = false;
	busyTitle() {
		return t("panel.model.title");
	}
	async work(ctx, action) {
		const selection = action.option ?? action.value.selection;
		if (selection === void 0 || selection === "") return;
		const parsed = ctx.parseModelArg(selection);
		if (!parsed.ok) return {
			kind: "error",
			text: parsed.error
		};
		const selected = await ctx.selectModel(action.chatId, parsed.selection);
		return {
			kind: "success",
			text: t("command.info.modelSet", { selection: `${selected.provider} · ${selected.model}` })
		};
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** `agent-preset-pick` — preserve the old session and start a new one with
*  the selected Agent/tool composition. */
var AgentPresetPickAction = class extends PanelAction {
	kind = "agent-preset-pick";
	allowedWhileWorking = false;
	busyTitle() {
		return t("panel.agentPreset.title");
	}
	work(ctx, action) {
		const preset = action.option ?? action.value.preset;
		if (preset === void 0 || preset === "") return {
			kind: "error",
			text: t("panel.action.agentPresetUnknown", { preset: "" })
		};
		return ctx.selectAgentPreset(action.chatId, preset);
	}
	async finish(ctx, action) {
		if (ctx.canReturn(action.chatId)) await ctx.popToMenu(action.chatId);
		else await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
	}
};
/** All picker apply actions. */
const PICK_ACTIONS = [
	new RepoPickAction(),
	new WorkspacePickAction(),
	new WorkspaceFavoriteToggleAction(),
	new PermissionPickAction(),
	new ModelPickAction(),
	new AgentPresetPickAction()
];
// src/panel/actions/SessionActions.js
/**
* Session-operation panel actions: rename, archive, export, resume — the
* async mutations inside the session detail/list views. Each goes through
* the base-class template (busy placeholder → work → result → exit), so the
* callback-patch guarantee is structural.
*
* @module @dsh-feishu/dsh-feishu/panel/actions/SessionActions
*/
/** Require a session-operation payload to match the detail view on the card
* that emitted it. Card values are input, not authority. */
function isCurrentSessionDetail(ctx, action, sessionId) {
	const view = ctx.panelViewFor(action.chatId);
	const matches = view.kind === "session-detail" && view.sessionId === sessionId;
	if (!matches) ctx.services.logger.info(`ignoring ${action.value.kind} for a session outside the current detail view`);
	return matches;
}
/** `resume-session` — resume a persisted session and rebind the chat. */
var ResumeSessionAction = class extends PanelAction {
	kind = "resume-session";
	allowedWhileWorking = false;
	busyTitle() {
		return t("sessions.detail.title");
	}
	work(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!isCurrentSessionDetail(ctx, action, sessionId)) return;
		return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
	}
	async finish(ctx, action) {
		await ctx.popToMenu(action.chatId);
	}
};
/** `session-archive` — archive a session through the host workspace seam. */
var SessionArchiveAction = class extends PanelAction {
	kind = "session-archive";
	allowedWhileWorking = false;
	busyTitle() {
		return t("sessions.detail.title");
	}
	async work(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!isCurrentSessionDetail(ctx, action, sessionId) || !await ctx.canAccessSession(action.chatId, sessionId)) return;
		const workspace = ctx.services.getWorkspaceRegistry?.();
		if (workspace === void 0) return {
			kind: "error",
			text: t("panel.action.archiveUnavailable")
		};
		try {
			await workspace.archiveSession(sessionId);
			return {
				kind: "success",
				text: t("panel.action.sessionArchived", { sessionId })
			};
		} catch (error) {
			ctx.services.logger.warn(`session archive failed: ${String(error)}`);
			return {
				kind: "error",
				text: t("panel.action.archiveFailed", { message: error instanceof Error ? error.message : String(error) })
			};
		}
	}
	async finish(ctx, action) {
		await ctx.replacePanel(action.chatId, {
			kind: "sessions",
			archived: false,
			page: 0
		});
	}
};
/** `session-export` — export the session log as a file; stay on the detail. */
var SessionExportAction = class extends PanelAction {
	kind = "session-export";
	allowedWhileWorking = true;
	busyTitle() {
		return t("sessions.detail.title");
	}
	work(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!isCurrentSessionDetail(ctx, action, sessionId)) return;
		return ctx.exportSessionLog(action.chatId, sessionId);
	}
	async finish(ctx, action) {
		await ctx.popToDetail(action.chatId);
	}
};
/** `session-fork` — fork through DSH's native controller and bind the chat to the child. */
var SessionForkAction = class extends PanelAction {
	kind = "session-fork";
	allowedWhileWorking = false;
	busyTitle() {
		return t("sessions.detail.title");
	}
	work(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!isCurrentSessionDetail(ctx, action, sessionId)) return;
		return ctx.forkSession(action.chatId, sessionId, action.value.cwd);
	}
	async finish(ctx, action) {
		await ctx.popToMenu(action.chatId);
	}
};
/** `session-switch` — quick-switch from the session list without the detail step. */
var SessionSwitchAction = class extends PanelAction {
	kind = "session-switch";
	allowedWhileWorking = false;
	busyTitle() {
		return t("sessions.detail.title");
	}
	async work(ctx, action) {
		const sessionId = action.option ?? action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		if (!await ctx.canAccessSession(action.chatId, sessionId)) return {
			kind: "error",
			text: t("resume.error.sessionUnavailable")
		};
		return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
	}
	async finish(ctx, action) {
		await ctx.popToMenu(action.chatId);
	}
};
/** `session-history` — open the readable conversation history from the detail view. */
var SessionHistoryAction = class extends PanelAction {
	kind = "session-history";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const sessionId = action.value.sessionId;
		if (sessionId === void 0 || sessionId === "") return;
		const view = ctx.panelViewFor(action.chatId);
		if (view.kind !== "session-detail" || view.sessionId !== sessionId) return;
		if (!await ctx.canAccessSession(action.chatId, sessionId)) return;
		await ctx.pushPanel(action.chatId, {
			kind: "session-history",
			sessionId,
			page: 0
		});
	}
};
/** `session-history-page` — move between conversation-history pages. */
var SessionHistoryPageAction = class extends PanelAction {
	kind = "session-history-page";
	allowedWhileWorking = true;
	isTransition() {
		return true;
	}
	async transition(ctx, action) {
		const sessionId = action.value.sessionId;
		const page = Number(action.value.page);
		if (sessionId === void 0 || sessionId === "" || !Number.isInteger(page) || page < 0) return;
		const view = ctx.panelViewFor(action.chatId);
		if (view.kind !== "session-history" || view.sessionId !== sessionId) return;
		await ctx.replacePanel(action.chatId, {
			kind: "session-history",
			sessionId,
			page
		});
	}
};
/** All session-operation actions. */
const SESSION_ACTIONS = [
	new SessionHistoryAction(),
	new SessionHistoryPageAction(),
	new SessionSwitchAction(),
	new ResumeSessionAction(),
	new SessionArchiveAction(),
	new SessionExportAction(),
	new SessionForkAction()
];
// src/panel/actions/WorkspaceActions.js
/** Workspace-registry mutations that require confirmation. */
/** Remove a Workspace registration while preserving its directory and sessions. */
var WorkspaceRemoveConfirmAction = class extends PanelAction {
	kind = "workspace-remove-confirm";
	allowedWhileWorking = false;
	busyTitle() {
		return t("command.confirm.remove-workspace.title");
	}
	async work(ctx, action) {
		const workspaceId = action.value.workspaceId;
		if (workspaceId === void 0 || workspaceId === "") return {
			kind: "error",
			text: t("panel.action.workspaceUnknown")
		};
		const registry = ctx.services.getWorkspaceRegistry?.();
		if (registry === void 0) return {
			kind: "error",
			text: t("panel.action.workspaceRegistryUnavailable")
		};
		const workspace = registry.get(workspaceId);
		if (workspace === void 0) return {
			kind: "error",
			text: t("panel.action.workspaceUnknown")
		};
		const directory = workspaceMainDirectory(registry, workspace);
		try {
			if (!await registry.delete(workspaceId)) return {
				kind: "error",
				text: t("panel.action.workspaceUnknown")
			};
			const current = ctx.services.sessionMap.cwdFor(action.chatId);
			if (current !== void 0 && directory !== void 0 && current.toLowerCase() === directory.toLowerCase()) {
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
				text: t("panel.action.workspaceRemoveFailed", { message: error instanceof Error ? error.message : String(error) })
			};
		}
	}
	async finish(ctx, action) {
		await ctx.popToMenu(action.chatId);
	}
};
const WORKSPACE_ACTIONS = [new WorkspaceRemoveConfirmAction()];
// src/panel/actions/registry.js
/**
* Panel action wiring: register every panel action in one place.
*
* @module @dsh-feishu/dsh-feishu/panel/actions/registry
*/
/** Build the panel action registry with every registered action. */
function buildPanelActionRegistry() {
	const registry = new PanelActionRegistry();
	for (const action of [
		...NAVIGATOR_ACTIONS,
		...PICK_ACTIONS,
		...SESSION_ACTIONS,
		...WORKSPACE_ACTIONS,
		...COMMAND_ACTIONS
	]) registry.register(action);
	return registry;
}
// src/panel/PanelController.js
/**
* The panel controller: ONE authoritative view stack per PANEL CARD and ONE
* render path (`showPanel`) — the state-machine rule applied to the control
* panel. Each card owns its stack, so a callback updates the card it was
* tapped on, never a different one.
*
* Responsibilities (all panel mechanics, no business logic):
* - the per-(chat, card) view stacks (`menu` root at the bottom; push/pop/
*   replace); unknown cards default to the menu root;
* - the single render path `showPanel` — posts a `⏳ Loading…` placeholder
*   first for async-data views, then the real card, then re-asserts the
*   streaming card; a render failure resets the stack to the menu root and
*   reposts the menu card so page flips and Back never go dead;
* - `postPanelCard` — post-or-update the ONE panel card, with a
*   post-on-update-failure fallback (state and the on-screen card never
*   diverge silently);
* - `runPanelOperation` — THE single wrapper for async panel operations
*   (template method: busy placeholder → work → result card → completion
*   exit). Lark restores the pre-click card whenever a callback carries no
*   panel patch, so ANY await inside a panel action must be preceded by a
*   patch; this wrapper makes that guarantee structural.
*
* Business logic (rendering a view's content, running a command handler)
* lives behind {@link PanelHost} — the Bridge implements it; each panel view
* renders through a registered view state (see `panel/views/`) that declares
* its own async-ness.
*
* @module @dsh-feishu/dsh-feishu/panel/PanelController
*/
/** The view header title for a panel view (busy/loading placeholders reuse
*  the real view's title so the transition reads as in-place work). */
function panelViewTitle(view) {
	switch (view.kind) {
		case "menu": return t("panel.title");
		case "input": return panelInputTitle(view.command);
		case "confirm": return panelConfirmCopy(view.command).title;
		case "sessions": return t("sessions.list.title");
		case "session-detail": return t("sessions.detail.title");
		case "session-history": return t("sessions.history.title");
		case "workspace-detail": return t("card.workspace.detailTitle");
		case "workspace-remove-confirm": return t("command.confirm.remove-workspace.title");
		case "picker": return view.picker === "repo" ? t("card.repo.title") : view.picker === "model" ? t("panel.model.title") : view.picker === "agent-preset" ? t("panel.agentPreset.title") : view.picker === "workspace" ? t("card.workspace.title") : t("command.cmd.permission.label");
	}
}
/** Input-view titles — resolved from the catalog at call time. */
function panelInputTitle(command) {
	if (isPanelInputCommand(command)) return panelInputCopy(command).title;
	return command;
}
/**
* The panel state machine controller. One instance per bridge; state is
* per-(chat, card) (each panel card's own view stack, plus the chat's latest
* panel card id and palette root).
*/
var PanelController = class PanelController {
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
			while (this.panelViews.size > PanelController.CHAT_STATE_LIMIT) {
				const oldestChatId = this.panelViews.keys().next().value;
				if (oldestChatId === void 0) break;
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
			stack = [{
				kind: "menu",
				page: 0
			}];
			stacks.set(messageId, stack);
			while (stacks.size > PanelController.CARD_STACK_LIMIT_PER_CHAT) {
				const oldestMessageId = stacks.keys().next().value;
				if (oldestMessageId === void 0) break;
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
		if (state === null || typeof state !== "object") return;
		const validView = (view) => view !== null && typeof view === "object" && typeof view.kind === "string";
		if (Array.isArray(state.views)) for (const entry of state.views) {
			if (!Array.isArray(entry) || entry.length < 2) continue;
			const [chatId, cards] = entry;
			if (typeof chatId !== "string" || !Array.isArray(cards)) continue;
			for (const pair of cards) {
				if (!Array.isArray(pair) || pair.length < 2 || typeof pair[0] !== "string" || !Array.isArray(pair[1])) continue;
				const views = pair[1].filter(validView);
				if (views.length === 0) continue;
				const stack = this.stackFor(chatId, pair[0]);
				stack.length = 0;
				stack.push(...views);
			}
		}
		if (Array.isArray(state.latest)) {
			for (const pair of state.latest) if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") this.panelMessageIds.set(pair[0], pair[1]);
		}
		if (Array.isArray(state.roots)) {
			for (const pair of state.roots) if (Array.isArray(pair) && typeof pair[0] === "string" && validView(pair[1])) this.panelMessageRoots.set(pair[0], pair[1]);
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
		this.panelMessageRoots.set(chatId, {
			kind: "menu",
			page
		});
		return (await this.showPanel(chatId, void 0, {
			kind: "menu",
			page
		})).messageId;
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
		this.panelMessageRoots.set(chatId, {
			kind: "menu",
			page: 0
		});
		return (await this.showPanel(chatId, void 0, view)).messageId;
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
			const view = seed ?? {
				kind: "menu",
				page: 0
			};
			const isMenu = view.kind === "menu";
			let initial;
			if (isMenu) initial = this.host.buildMenuCard(chatId, 0);
			else if (this.host.isAsyncView(view)) initial = this.loadingPanelCard(view);
			else initial = await this.host.renderPanelView(chatId, view);
			const sent = await this.postPanelCard(chatId, void 0, initial ?? this.host.buildMenuCard(chatId, 0));
			const stack = this.stackFor(chatId, sent.messageId);
			stack[0] = view;
			if (this.host.isAsyncView(view)) {
				let card;
				try {
					card = await this.host.renderPanelView(chatId, view);
				} catch (error) {
					this.host.logger.error(`panel seed render failed: ${String(error)}`);
					card = this.host.buildMenuCard(chatId, 0);
				}
				await this.postPanelCard(chatId, sent.messageId, card);
			}
			this.host.syncCard(chatId);
			return sent;
		}
		const stack = this.stackFor(chatId, messageId);
		const view = stack[stack.length - 1] ?? {
			kind: "menu",
			page: 0
		};
		if (this.host.isAsyncView(view)) await this.postPanelCard(chatId, messageId, this.loadingPanelCard(view, stack.length > 1));
		let card;
		try {
			card = await this.host.renderPanelView(chatId, view);
		} catch (error) {
			this.host.logger.error(`panel view render failed: ${String(error)}`);
			stack[0] = {
				kind: "menu",
				page: 0
			};
			stack.length = 1;
			try {
				await this.postPanelCard(chatId, messageId, this.host.buildMenuCard(chatId, 0));
			} catch (postError) {
				this.host.logger.warn(`panel menu repost after render failure failed: ${String(postError)}`);
			}
			await this.host.text(chatId, t("panel.renderFailedView"));
			return { messageId };
		}
		if (stack.length > 1) card = {
			...card,
			elements: [...card.elements, {
				tag: "action",
				actions: [{
					tag: "button",
					text: {
						tag: "plain_text",
						content: t("panel.back")
					},
					value: actionValue({ kind: "panel-back" })
				}]
			}]
		};
		await this.postPanelCard(chatId, messageId, card);
		this.host.syncCard(chatId);
		return { messageId };
	}
	/** The loading placeholder for an async panel view; Back when there is a parent. */
	loadingPanelCard(view, canReturn = false) {
		const card = buildPanelNoticeCard({
			title: panelViewTitle(view),
			hint: t("panel.loading")
		});
		if (canReturn) card.elements.push({
			tag: "action",
			actions: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("panel.back")
				},
				value: actionValue({ kind: "panel-back" })
			}]
		});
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
		this.stackFor(chatId, messageId).push(view);
		await this.showPanel(chatId, messageId);
	}
	/** POP one level on a card (Back); the menu root never pops. */
	async popPanel(chatId, messageId) {
		this.host.logger.debug(`panel POP on card ${messageId} (chat ${chatId})`);
		const stack = this.stackFor(chatId, messageId);
		if (stack.length > 1) stack.pop();
		await this.showPanel(chatId, messageId);
	}
	/** Replace a card's stack top (e.g. a page flip inside the current view). */
	async replacePanel(chatId, messageId, view) {
		this.host.logger.debug(`panel REPLACE -> ${view.kind} on card ${messageId} (chat ${chatId})`);
		const stack = this.stackFor(chatId, messageId);
		if (stack.length > 0) stack[stack.length - 1] = view;
		await this.showPanel(chatId, messageId);
	}
	/** POP a card back to the menu root (keeping its page). */
	async popToMenu(chatId, messageId) {
		this.host.logger.debug(`panel popToMenu on card ${messageId} (chat ${chatId})`);
		const stack = this.stackFor(chatId, messageId);
		const root = [...stack].reverse().find((view) => view.kind === "menu") ?? this.panelMessageRoots.get(chatId) ?? {
			kind: "menu",
			page: 0
		};
		stack.length = 0;
		stack.push(root);
		await this.showPanel(chatId, messageId);
	}
	/** POP a card back to the session detail (after a rename completes), if present. */
	async popToDetail(chatId, messageId) {
		this.host.logger.debug(`panel popToDetail on card ${messageId} (chat ${chatId})`);
		const stack = this.stackFor(chatId, messageId);
		const detailIndex = stack.findLastIndex((view) => view.kind === "session-detail");
		if (detailIndex >= 0) stack.length = detailIndex + 1;
		else {
			const root = stack[0] ?? {
				kind: "menu",
				page: 0
			};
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
		return stack[stack.length - 1] ?? {
			kind: "menu",
			page: 0
		};
	}
	/** Whether one (chat, card) has a parent to return to (its view stack is
	*  deeper than one). A standalone card seeded directly by a typed slash
	*  command is at depth one → cannot pop. */
	canReturn(chatId, messageId) {
		return this.stackFor(chatId, messageId).length > 1;
	}
};
// src/panel/views/PanelViewState.js
/**
* Panel view state + registry (Strategy): one state per panel view.
*
* A view state owns two things the old `renderPanelView` switch spread across
* the Bridge:
*   - `asyncData`: whether rendering needs async data (the controller posts a
*     `⏳ Loading…` placeholder first — the callback-patch guarantee);
*   - `render`: the card for the view, through the {@link PanelViewContext}
*     seam.
*
* The registry maps a view KEY → state and answers the controller's two
* questions (`isAsync`, `render`). The key is the view kind, except pickers
* where it includes the picker subtype (`picker:repo` / `picker:model` /
* `picker:permission`) so each picker is its own state (Open/Closed: a new
* picker is one state class + one `register` line — no shared router). The
* former `panelViewIsAsync` kind list is gone.
*
* @module @dsh-feishu/dsh-feishu/panel/views/PanelViewState
*/
/** The registry key for a panel view (kind, or picker subtype). */
function panelViewKey(view) {
	if (view.kind === "picker") return `picker:${view.picker}`;
	return view.kind;
}
/** Strategy registry: panel view key → view state. */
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
		if (state === void 0) throw new Error(`no panel view state registered for ${panelViewKey(view)}`);
		return state.render(ctx, chatId, view);
	}
};
/** Plain text from a message content block list. */
function sessionMessageText(content) {
	if (!Array.isArray(content)) return "";
	return content.filter((block) => block?.type === "text").map((block) => block.text ?? "").join("");
}
/**
* Extract the user/assistant conversation from raw session events.
* @param events - raw sessionQuery.readSession events.
* @returns ordered [{ role: 'user'|'assistant', text, time }] entries.
*/
function sessionHistoryMessages(events) {
	const messages = [];
	for (const event of events ?? []) {
		if (event === null || typeof event !== "object") continue;
		if (event.type === "user/message") {
			const source = event.data?.source;
			if (source?.kind !== void 0 && source.kind !== "user") continue;
			const text = sessionMessageText(event.data?.content ?? event.data?.message?.content).trim();
			if (text !== "") messages.push({
				role: "user",
				text,
				...typeof event.time === "number" ? { time: event.time } : {}
			});
		} else if (event.type === "assistant/message") {
			const text = sessionMessageText(event.data?.message?.content ?? event.data?.content).trim();
			if (text !== "") messages.push({
				role: "assistant",
				text,
				...typeof event.time === "number" ? { time: event.time } : {}
			});
		} else if (event.type === "message") {
			const message = event.data?.message;
			const role = message?.role ?? event.data?.role;
			if (role !== "user" && role !== "assistant") continue;
			const source = message?.source ?? event.data?.source;
			if (role === "user" && source?.kind !== void 0 && source.kind !== "user") continue;
			const text = sessionMessageText(message?.content ?? event.data?.content).trim();
			if (text !== "") messages.push({
				role,
				text,
				...typeof event.time === "number" ? { time: event.time } : {}
			});
		}
	}
	return messages;
}
/**
* Page through conversation messages, newest page first. Page 0 is the most
* recent window; within one page messages stay in chronological order.
* @param messages - full conversation in log order.
* @param requestedPage - zero-based page index; clamped to the valid range.
*/
function sessionHistoryPage(messages, requestedPage = 0) {
	const total = messages.length;
	const pageCount = Math.max(1, Math.ceil(total / 4));
	const page = Math.min(Math.max(Number.isInteger(requestedPage) ? requestedPage : 0, 0), pageCount - 1);
	const end = total - page * 4;
	const start = Math.max(0, end - 4);
	return {
		page,
		pageCount,
		total,
		messages: messages.slice(start, end)
	};
}
/**
* Relative age label for a `createdAt` timestamp, or `''` when unknown.
* @param createdAt - epoch milliseconds (0 or negative = unknown).
* @param now - current epoch milliseconds (injectable for tests).
* @returns a short label like `3h ago`, or `''`.
*/
function ageLabel(createdAt, now = Date.now()) {
	if (createdAt <= 0) return "";
	const minutes = Math.floor(Math.max(0, now - createdAt) / 6e4);
	if (minutes < 1) return t("sessions.age.justNow");
	if (minutes < 60) return t("sessions.age.minutes", { count: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("sessions.age.hours", { count: hours });
	return t("sessions.age.days", { count: Math.floor(hours / 24) });
}
/**
* Build the `/sessions` picker card: a dropdown of saved sessions (title, id,
* current/live badges) — pick one to open its detail sub-view (Resume/
* Rename/Archive/Export); the current session's option is marked ★. Archived
* sessions are hidden unless `archived` (then only archived ones show).
* `query` filters by title or id substring so ANY session is reachable even
* when the corpus exceeds the dropdown cap (Feishu caps select_static at
* {@link SESSION_SELECT_MAX}) — the 🔎 Find session input opens that filter.
* @param sessions - the session rows, newest-first.
* @param archived - whether to show the archived view instead of active.
* @param query - optional id/title substring filter (case-insensitive).
* @returns Feishu interactive card JSON (v1 layout).
*/
function buildSessionsCard(sessions, archived = false, query, options = {}) {
	const scope = options.scope ?? "all";
	const availableScopes = options.availableScopes ?? [
		"all",
		"workspace",
		"chat"
	];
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
					content: `${candidate === scope ? "✓ " : ""}${t(scopeLabels[candidate])}`
				},
				...candidate === scope ? { type: "primary" } : {},
				value: actionValue({
					kind: "session-scope",
					scope: candidate
				})
			}))
		},
		{
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: scopeHint
			}]
		},
		{
			tag: "action",
			actions: [{
				tag: "button",
				text: {
					tag: "plain_text",
					content: archived ? t("sessions.list.toggleActive") : t("sessions.list.toggleArchived")
				},
				value: actionValue({ kind: "sessions-archived-toggle" })
			}, {
				tag: "button",
				text: {
					tag: "plain_text",
					content: t("sessions.list.find")
				},
				value: actionValue({ kind: "session-find" })
			}]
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
				title: {
					tag: "plain_text",
					content: t("sessions.list.title")
				},
				template: "wathet"
			},
			elements
		};
	}
	const pageCount = Math.max(1, Math.ceil(filtered.length / 20));
	const requestedPage = Number.isInteger(options.page) ? options.page : 0;
	const pageIndex = Math.min(Math.max(requestedPage, 0), pageCount - 1);
	const pageSessions = filtered.slice(pageIndex * 20, (pageIndex + 1) * 20);
	const optionFor = (row) => ({
		text: {
			tag: "plain_text",
			content: `${stripAngleBrackets(row.title === void 0 || row.title.trim() === "" ? t("common.untitled") : row.title.trim())}${row.current ? ` ${t("sessions.badge.currentMark")}` : ""}${row.live ? ` ${t("sessions.badge.liveMark")}` : ""} · ${row.sessionId}`
		},
		value: row.sessionId
	});
	elements.push({
		tag: "action",
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("sessions.list.placeholder")
			},
			options: pageSessions.map(optionFor),
			value: actionValue({ kind: "session-select" })
		}]
	});
	elements.push({
		tag: "action",
		actions: [{
			tag: "select_static",
			placeholder: {
				tag: "plain_text",
				content: t("sessions.list.switchPlaceholder")
			},
			options: pageSessions.map(optionFor),
			value: actionValue({ kind: "session-switch" })
		}]
	});
	if (pageCount > 1) {
		const nav = [];
		if (pageIndex > 0) nav.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.page.prev")
			},
			value: actionValue({
				kind: "session-page",
				page: pageIndex - 1
			})
		});
		if (pageIndex < pageCount - 1) nav.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("card.page.next")
			},
			value: actionValue({
				kind: "session-page",
				page: pageIndex + 1
			})
		});
		elements.push({
			tag: "action",
			actions: nav
		});
		elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("sessions.list.page", {
					current: pageIndex + 1,
					total: pageCount,
					count: filtered.length
				})
			}]
		});
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("sessions.list.title")
			},
			template: "wathet"
		},
		elements
	};
}
/**
* Build the session detail card: the session's info plus action buttons —
* Resume / Rename / Archive / Fork / Export. Archived sessions stay
* read-only because DSH 0.1.5 RC2 has no unarchive operation. Rename and
* Archive are hidden when the host seam is unavailable (the bridge decides
* and passes `canMutate`).
*/
function buildSessionDetailCard(view, canMutate, canFork = false) {
	const rows = [
		`**${stripAngleBrackets(view.title ?? t("common.untitled"))}**`,
		`\`${view.sessionId}\``,
		view.cwd !== void 0 ? t("sessions.detail.cwd", { cwd: view.cwd }) : t("sessions.detail.cwdNone"),
		view.createdAt > 0 ? t("sessions.detail.created", { age: ageLabel(view.createdAt) }) : t("sessions.detail.createdNone"),
		view.lastActivityAt !== void 0 && view.lastActivityAt > 0 ? t("sessions.detail.lastActivity", { age: ageLabel(view.lastActivityAt) }) : t("sessions.detail.lastActivityNone"),
		t("sessions.detail.messages", { count: view.messageCount }),
		...view.lastSummary !== void 0 && view.lastSummary !== "" ? [
			"",
			t("sessions.detail.lastAnswer"),
			view.lastSummary.slice(0, 200)
		] : [],
		...view.archived ? ["", t("sessions.detail.archived")] : []
	];
	const actions = [];
	if (!view.current && !view.archived) actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("sessions.action.resume")
		},
		type: "primary",
		value: actionValue({
			kind: "resume-session",
			sessionId: view.sessionId,
			...view.cwd !== void 0 ? { cwd: view.cwd } : {}
		})
	});
	if (canMutate && !view.archived) {
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("sessions.action.rename")
			},
			value: actionValue({
				kind: "session-rename",
				sessionId: view.sessionId
			})
		});
		actions.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("sessions.action.archive")
			},
			value: actionValue({
				kind: "session-archive",
				sessionId: view.sessionId
			})
		});
	}
	if (canFork && !view.archived) actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("sessions.action.fork")
		},
		value: actionValue({
			kind: "session-fork",
			sessionId: view.sessionId,
			...view.cwd !== void 0 ? { cwd: view.cwd } : {}
		})
	});
	if (view.messageCount > 0) actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("sessions.action.history")
		},
		value: actionValue({
			kind: "session-history",
			sessionId: view.sessionId
		})
	});
	actions.push({
		tag: "button",
		text: {
			tag: "plain_text",
			content: t("sessions.action.export")
		},
		value: actionValue({
			kind: "session-export",
			sessionId: view.sessionId
		})
	});
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("sessions.detail.title")
			},
			template: "wathet"
		},
		elements: [
			{
				tag: "markdown",
				content: rows.join("\n")
			},
			{ tag: "hr" },
			{
				tag: "action",
				actions
			}
		]
	};
}
/** Max characters of one message shown in a Feishu card. */
const SESSION_HISTORY_MESSAGE_MAX = 1400;
/**
* Build the readable conversation-history card for one session. Page 0 is the
* newest window; page buttons walk backward through older messages.
* @param detail - session detail with a `messages` array.
* @param requestedPage - zero-based page index, clamped by sessionHistoryPage.
*/
function buildSessionHistoryCard(detail, requestedPage = 0) {
	const page = sessionHistoryPage(Array.isArray(detail.messages) ? detail.messages : [], requestedPage);
	const elements = [
		{
			tag: "markdown",
			content: "**" + stripAngleBrackets(detail.title === void 0 || detail.title === "" ? t("common.untitled") : detail.title) + "** · " + detail.sessionId
		},
		{
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("sessions.history.page", {
					current: page.page + 1,
					total: page.pageCount,
					count: page.total
				})
			}]
		},
		{ tag: "hr" }
	];
	if (page.total === 0) elements.push({
		tag: "markdown",
		content: t("sessions.history.empty")
	});
	page.messages.forEach((message, index) => {
		let text = message.text;
		if (text.length > SESSION_HISTORY_MESSAGE_MAX) text = text.slice(0, SESSION_HISTORY_MESSAGE_MAX) + t("sessions.history.truncated");
		elements.push({
			tag: "markdown",
			content: `**${message.role === "user" ? t("sessions.history.user") : t("sessions.history.assistant")}**\n\n${text}`
		});
		if (index < page.messages.length - 1) elements.push({ tag: "hr" });
	});
	if (page.pageCount > 1) {
		const navigation = [];
		if (page.page > 0) navigation.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("sessions.history.newer")
			},
			value: actionValue({
				kind: "session-history-page",
				sessionId: detail.sessionId,
				page: page.page - 1
			})
		});
		if (page.page < page.pageCount - 1) navigation.push({
			tag: "button",
			text: {
				tag: "plain_text",
				content: t("sessions.history.older")
			},
			value: actionValue({
				kind: "session-history-page",
				sessionId: detail.sessionId,
				page: page.page + 1
			})
		});
		elements.push({
			tag: "action",
			actions: navigation
		});
	}
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: t("sessions.history.title")
			},
			template: "wathet"
		},
		elements
	};
}
// src/panel/views/PanelViewStates.js
/**
* Panel view states: one renderer per panel view (Strategy objects).
*
* Each state declares its `asyncData` flag (whether the controller must post
* a `⏳ Loading…` placeholder before rendering) and renders its card through
* the {@link PanelViewContext} seam. The former `panelViewIsAsync` kind list
* in PanelController is gone — async-ness is a property of the view itself.
* Each picker subtype is its own state (`picker:repo` / `picker:model` /
* `picker:permission`), so adding a picker never touches a shared router.
*
* @module @dsh-feishu/dsh-feishu/panel/views/PanelViewStates
*/
/** `menu` — the dashboard root: live state + recent sessions + primary actions. */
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
/** `input` — a text-input sub-view (sync; copy lives in types.ts). */
var InputViewState = class {
	key = "input";
	asyncData = false;
	render(_ctx, _chatId, view) {
		if (view.kind !== "input") return Promise.resolve(this.fallback());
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
/** `confirm` — a destructive-action confirmation sub-view (sync). */
var ConfirmViewState = class {
	key = "confirm";
	asyncData = false;
	render(_ctx, _chatId, view) {
		if (view.kind !== "confirm") return Promise.resolve(this.fallback());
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
/** `sessions` — the session list (async: loads the session corpus). */
var SessionsViewState = class {
	key = "sessions";
	asyncData = true;
	async render(ctx, chatId, view) {
		const archived = view.kind === "sessions" ? view.archived : false;
		const query = view.kind === "sessions" ? view.query : void 0;
		const requestedScope = view.kind === "sessions" ? view.scope : void 0;
		const scope = ctx.sessionVisibility === "chat" ? "chat" : ctx.sessionVisibility === "workspace" && (requestedScope === void 0 || requestedScope === "all") ? "workspace" : requestedScope ?? "all";
		const availableScopes = ctx.sessionVisibility === "chat" ? ["chat"] : ctx.sessionVisibility === "workspace" ? ["workspace", "chat"] : [
			"all",
			"workspace",
			"chat"
		];
		const page = view.kind === "sessions" && Number.isInteger(view.page) ? view.page : 0;
		return buildSessionsCard(await ctx.loadSessions(chatId, archived, scope, query) ?? [], archived, query, {
			scope,
			availableScopes,
			workspacePath: ctx.workspaceCwd(chatId),
			page
		});
	}
};
/** `session-detail` — one session's detail sub-view (async: reads the log). */
var SessionDetailViewState = class {
	key = "session-detail";
	asyncData = true;
	async render(ctx, chatId, view) {
		const sessionId = view.kind === "session-detail" ? view.sessionId : t("panel.view.unknownSession");
		const detail = await ctx.sessionDetail(chatId, sessionId);
		if (detail === void 0) return this.unknown(sessionId, ctx);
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
/** `session-history` — readable conversation messages for one session. */
var SessionHistoryViewState = class {
	key = "session-history";
	asyncData = true;
	async render(ctx, chatId, view) {
		const sessionId = view.kind === "session-history" ? view.sessionId : t("panel.view.unknownSession");
		const page = view.kind === "session-history" && Number.isInteger(view.page) ? view.page : 0;
		const detail = await ctx.sessionDetail(chatId, sessionId);
		if (detail === void 0) return buildSessionHistoryCard({
			sessionId,
			title: t("panel.view.unknownSession"),
			messages: []
		}, 0);
		return buildSessionHistoryCard(detail, page);
	}
};
/** `picker:repo` — the project-directory picker (async: scans the roots). */
var RepoPickerViewState = class {
	key = "picker:repo";
	asyncData = true;
	async render(ctx, _chatId, view) {
		const roots = view.kind === "picker" && view.picker === "repo" ? view.roots ?? ctx.repoRoots : [];
		const page = view.kind === "picker" && view.picker === "repo" ? view.page : 0;
		return buildRepoPickerCard(await ctx.listProjects(roots), roots, page);
	}
};
/** `picker:workspace` — the ordinary-workspace picker (async: scans the
*  roots for non-Git workspace directories). */
var WorkspacePickerViewState = class {
	key = "picker:workspace";
	asyncData = true;
	async render(ctx, chatId, view) {
		const roots = view.kind === "picker" && view.picker === "workspace" ? view.roots ?? ctx.repoRoots : [];
		const page = view.kind === "picker" && view.picker === "workspace" ? view.page : 0;
		const query = view.kind === "picker" && view.picker === "workspace" ? view.query : void 0;
		return buildWorkspacePickerCard(await ctx.listWorkspaces(roots), ctx.workspaceCwd(chatId), roots, page, {
			query,
			recentPaths: ctx.recentWorkspaces(),
			favoritePaths: ctx.favoriteWorkspaces()
		});
	}
};
/** `workspace-detail` — inspect and manage one registered DSH workspace. */
var WorkspaceDetailViewState = class {
	key = "workspace-detail";
	asyncData = true;
	async render(ctx, chatId, view) {
		const workspaceId = view.kind === "workspace-detail" ? view.workspaceId : "";
		return buildWorkspaceDetailCard(workspaceId === "" ? void 0 : await ctx.workspaceDetail(workspaceId), ctx.workspaceCwd(chatId));
	}
};
/** Confirmation before removing a workspace registration. */
var WorkspaceRemoveConfirmViewState = class {
	key = "workspace-remove-confirm";
	asyncData = true;
	async render(ctx, _chatId, view) {
		const workspaceId = view.kind === "workspace-remove-confirm" ? view.workspaceId : "";
		const workspace = workspaceId === "" ? void 0 : await ctx.workspaceDetail(workspaceId);
		return buildConfirmCard({
			title: t("command.confirm.remove-workspace.title"),
			message: workspace === void 0 ? t("card.workspace.unknown") : t("command.confirm.remove-workspace.message", {
				name: workspace.name,
				path: workspace.path
			}),
			confirmLabel: t("command.confirm.remove-workspace.submit"),
			command: "remove-workspace",
			kind: "workspace-remove-confirm",
			workspaceId
		});
	}
};
/** `picker:model` — the model picker (async: loads the provider catalog). */
var ModelPickerViewState = class {
	key = "picker:model";
	asyncData = true;
	async render(ctx, chatId, _view) {
		const options = await ctx.loadModelOptions();
		const current = ctx.currentModelSelection(chatId);
		return buildModelPickerCard((options ?? []).map((option) => ({
			...option,
			current: option.value === current
		})), current);
	}
};
/** `picker:permission` — the permission-preset picker (async: resolves the
*  live agent + preset service). */
var AgentPresetPickerViewState = class {
	key = "picker:agent-preset";
	asyncData = true;
	async render(ctx, chatId, view) {
		const page = view.kind === "picker" && view.picker === "agent-preset" ? view.page : 0;
		return buildAgentPresetPickerCard(await ctx.loadAgentPresetOptions(chatId) ?? [], page);
	}
};
var PermissionPickerViewState = class {
	key = "picker:permission";
	asyncData = true;
	async render(ctx, chatId, _view) {
		const service = ctx.permissionPresets();
		if (service === void 0) return {
			config: { wide_screen_mode: true },
			header: {
				title: {
					tag: "plain_text",
					content: t("command.cmd.permission.label")
				},
				template: "wathet"
			},
			elements: [{
				tag: "markdown",
				content: t("panel.permission.serviceUnavailable")
			}]
		};
		const agent = await ctx.ensureAgent(chatId);
		const currentPreset = service.current(agent.session);
		return buildPermissionPickerCard(service.names.map((name) => {
			const option = service.optionOf(name);
			return {
				name,
				label: permissionPresetLabel(option.name ?? name),
				description: option.description,
				current: name === currentPreset
			};
		}));
	}
};
// src/panel/views/registry.js
/**
* Panel view wiring: register every view state in one place.
*
* @module @dsh-feishu/dsh-feishu/panel/views/registry
*/
/** Build the panel view registry with every registered view state. */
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
	]) registry.register(state);
	return registry;
}
// src/projects.js
/**
* Recursive project discovery for the `/repo` picker.
*
* Semantics replicate botmux's `project-scanner.ts` (the reference
* implementation for repo-picking UX): walk up to `maxDepth` levels, skip
* dot-directories and heavyweight dependency trees, treat a valid `.git`
* marker (directory containing `HEAD`, or a gitfile for linked worktrees) as
* a project, deduplicate by git common-dir and absolute path, and bound the
* whole walk with a directory-count and wall-clock budget so a misconfigured
* scan root (e.g. `~`) cannot stall the daemon.
*
* Unlike botmux (synchronous `readdirSync`/`execSync`), this module is
* async — the surface runs in-process with dsh and must never block the
* event loop.
*
* @module @dsh-feishu/dsh-feishu/projects
*/
const execFileAsync = promisify(execFile);
/** Directories skipped at every level (dot-dirs, dependency trees). */
const SKIP_ENTRIES = /* @__PURE__ */ new Set([
	"node_modules",
	"vendor",
	"dist"
]);
/** Run git, returning trimmed stdout or `null` on any failure. `ceilingDir`,
*  when given, is passed as `GIT_CEILING_DIRECTORIES` so git's upward
*  repository discovery cannot escape the scan root — a fake/partial `.git`
*  marker inside the root must never resolve to an ancestor repository
*  outside it. */
async function runGit(args, cwd, ceilingDir) {
	try {
		const { stdout } = await execFileAsync("git", [...args], {
			cwd,
			timeout: 5e3,
			encoding: "utf-8",
			maxBuffer: 1048576,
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
/** A `.git` entry that is a regular file (worktree gitlink) or a directory
*  containing `HEAD`. Empty `.git/` dirs are rejected so the walk keeps
*  recursing past stray markers. */
async function isValidGitMarker(parentDir) {
	const gitPath = join(parentDir, ".git");
	let stats;
	try {
		stats = await stat(gitPath);
	} catch {
		return false;
	}
	if (stats.isFile()) return true;
	if (stats.isDirectory()) try {
		await stat(join(gitPath, "HEAD"));
		return true;
	} catch {
		return false;
	}
	return false;
}
/** `rev-parse --abbrev-ref HEAD` returns literal `HEAD` when detached —
*  fall through to tag/SHA then. */
async function getGitRef(dir, ceilingDir) {
	const branch = await runGit([
		"rev-parse",
		"--abbrev-ref",
		"HEAD"
	], dir, ceilingDir);
	if (branch && branch !== "HEAD") return branch;
	const tag = await runGit([
		"describe",
		"--tags",
		"--exact-match",
		"HEAD"
	], dir, ceilingDir);
	if (tag) return tag;
	return await runGit([
		"rev-parse",
		"--short",
		"HEAD"
	], dir, ceilingDir) || "unknown";
}
/** Shorten a detached-HEAD SHA for display. */
function describeDetachedHead(headSha) {
	return headSha ? headSha.slice(0, 7) : "unknown";
}
/** Sibling worktrees of one repo share a common-dir — the dedup key so main
*  + linked checkouts aren't double-registered. Falls back to the dir itself
*  when git is unavailable (e.g. in tests with synthetic `.git` markers). */
async function getGitCommonDir(dir, ceilingDir) {
	const out = await runGit(["rev-parse", "--git-common-dir"], dir, ceilingDir);
	return out ? resolve(dir, out) : dir;
}
/** Parse `git worktree list --porcelain` into {path, branch} entries. */
function parseWorktreeList(output) {
	const entries = [];
	let currentPath = "";
	let currentHead = "";
	let currentBranch = "";
	for (const line of [...output.split("\n"), ""]) if (line.startsWith("worktree ")) currentPath = line.slice(9);
	else if (line.startsWith("HEAD ")) currentHead = line.slice(5);
	else if (line.startsWith("branch ")) currentBranch = line.slice(7).replace("refs/heads/", "");
	else if (line === "" && currentPath !== "") {
		entries.push({
			path: currentPath,
			branch: currentBranch || (currentHead !== "" ? describeDetachedHead(currentHead) : "unknown")
		});
		currentPath = "";
		currentHead = "";
		currentBranch = "";
	}
	return entries;
}
/** List the main checkout + linked worktrees of one repo, or a single entry
*  when git is unavailable. All entries share the main checkout's basename. */
async function scanRepoFromAnyWorktree(anyWorktreePath, options, ceilingDir) {
	const fallback = [{
		name: basename(anyWorktreePath),
		path: anyWorktreePath,
		type: "repo",
		branch: await getGitRef(anyWorktreePath, ceilingDir)
	}];
	const output = await runGit([
		"worktree",
		"list",
		"--porcelain"
	], anyWorktreePath, ceilingDir);
	if (output === null) return fallback;
	const entries = parseWorktreeList(output);
	if (entries.length === 0) return fallback;
	const first = entries[0];
	if (first === void 0) return fallback;
	const repoName = basename(first.path);
	const includeWorktrees = options.includeWorktrees !== false;
	return entries.filter((_entry, index) => includeWorktrees || index === 0).map((entry, index) => ({
		name: repoName,
		path: entry.path,
		type: index === 0 ? "repo" : "worktree",
		branch: entry.branch
	}));
}
function compareProjects(a, b) {
	if (a.type !== b.type) return a.type === "repo" ? -1 : 1;
	return a.name.localeCompare(b.name) || a.branch.localeCompare(b.branch);
}
/**
* Recursively scan `baseDir` (up to `maxDepth` levels) for git checkouts.
* @param baseDir - absolute directory to scan.
* @param maxDepth - recursion depth cap; botmux's default is 3.
* @param options - budgets and worktree control.
* @returns discovered projects, sorted repos-first then by name.
*/
async function scanProjects(baseDir, maxDepth = 3, options = {}) {
	const projects = [];
	const seenRepos = /* @__PURE__ */ new Set();
	const seenPaths = /* @__PURE__ */ new Set();
	const maxScanDirs = options.maxScanDirs ?? 4e3;
	const maxScanMs = options.maxScanMs ?? 4e3;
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
		if (depth > maxDepth || overBudget()) return;
		dirsVisited += 1;
		let entries;
		try {
			entries = await readdir(dir);
		} catch {
			return;
		}
		if (entries.includes(".git") && await isValidGitMarker(dir)) {
			const commonDir = await getGitCommonDir(dir, baseDir);
			if (seenRepos.has(commonDir)) return;
			seenRepos.add(commonDir);
			for (const project of await scanRepoFromAnyWorktree(dir, options, baseDir)) if (!seenPaths.has(project.path)) {
				seenPaths.add(project.path);
				projects.push(project);
			}
			return;
		}
		for (const entry of entries) {
			if (entry.startsWith(".") || SKIP_ENTRIES.has(entry)) continue;
			if (overBudget()) return;
			const fullPath = join(dir, entry);
			try {
				if ((await stat(fullPath)).isDirectory()) await walk(fullPath, depth + 1);
			} catch {}
		}
	};
	await walk(baseDir, 0);
	projects.sort(compareProjects);
	if (budgetReason) options.onBudgetExceeded?.({
		reason: budgetReason,
		dirsVisited,
		baseDir
	});
	return projects;
}
/**
* Scan several roots and merge, deduplicating by absolute path.
* @param baseDirs - absolute directories to scan.
* @param maxDepth - per-root recursion depth cap.
* @param options - budgets and worktree control.
* @returns merged projects, sorted repos-first then by name.
*/
async function scanMultipleProjects(baseDirs, maxDepth = 3, options = {}) {
	const seen = /* @__PURE__ */ new Set();
	const merged = [];
	for (const dir of baseDirs) for (const project of await scanProjects(dir, maxDepth, options)) if (!seen.has(project.path)) {
		seen.add(project.path);
		merged.push(project);
	}
	merged.sort(compareProjects);
	return merged;
}
// src/session-visibility.js
/** Resolve a requested card scope against the deployment's maximum visibility. */
function effectiveSessionScope(configured, requested) {
	if (configured === "chat") return "chat";
	if (configured === "workspace" && requested === "all") return "workspace";
	return requested;
}
/** Filter session rows to one workspace or one Feishu chat. */
function filterSessionRowsByScope(rows, scope, options) {
	if (scope === "chat") {
		const visibleIds = new Set(options.chatSessionIds);
		return rows.filter((row) => visibleIds.has(row.sessionId));
	}
	if (scope !== "workspace") return [...rows];
	if (options.currentCwd === void 0) {
		const visibleIds = new Set(options.chatSessionIds);
		return rows.filter((row) => visibleIds.has(row.sessionId));
	}
	const currentKey = pathKey$1(options.currentCwd);
	return rows.filter((row) => row.cwd !== void 0 && pathKey$1(row.cwd) === currentKey);
}
/** Apply the active/archived split. With no archive service, archived is empty. */
function filterArchivedSessionRows(rows, archivedIds, archived) {
	if (archivedIds.size === 0) return archived ? [] : [...rows];
	return archived ? rows.filter((row) => archivedIds.has(row.sessionId)) : rows.filter((row) => !archivedIds.has(row.sessionId));
}
function pathKey$1(path) {
	const trimmed = path.replace(/[\\/]+$/, "");
	return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}
// src/interaction-routing.js
/** Return the Feishu chat that owns an interactive Agent request, if any. */
function feishuChatForRequest(sessionMap, request) {
	const sessionId = request?.agent?.session?.id;
	if (sessionId === void 0 || sessionId === null) return void 0;
	return sessionMap.chatFor(String(sessionId));
}
/**
* Return why the inbound access boundary rejects an event, or undefined when it
* is allowed. The Feishu surface defaults to deny: with neither allowedChats
* nor allowedUsers configured (both empty) and allowAll not explicitly true,
* every inbound message and card callback is rejected. A non-empty allowlist
* is enforced on its own dimension: when both lists are set both must match.
*
* @param chatId - the chat that sent the event.
* @param userId - the open id of the user who sent it.
* @param allowedChats - allowed chat ids; empty means not restricted by chat.
* @param allowedUsers - allowed user open ids; empty means not restricted by user.
* @param allowAll - explicit opt-in to bypass the boundary (unsafe).
* @returns 'unconfigured' when no allowlist exists, 'user' or 'chat' when one
*   does not match, otherwise undefined.
*/
function accessDeniedBy(chatId, userId, allowedChats = [], allowedUsers = [], allowAll = false) {
	if (allowAll === true) return void 0;
	const chats = Array.isArray(allowedChats) ? allowedChats : [];
	const users = Array.isArray(allowedUsers) ? allowedUsers : [];
	if (chats.length === 0 && users.length === 0) return "unconfigured";
	if (users.length > 0 && !users.includes(userId)) return "user";
	if (chats.length > 0 && !chats.includes(chatId)) return "chat";
}
/**
* Return why a card callback is rejected, if any. Card buttons are commands,
* so they must pass the same chat and user boundaries as messages.
*/
function cardActionDeniedBy(action, allowedChats = [], allowedUsers = [], allowAll = false) {
	return accessDeniedBy(action.chatId, action.operatorOpenId, allowedChats, allowedUsers, allowAll);
}
// src/workspaces.js
const DEFAULT_MAX_ENTRIES = 200;
const SKIPPED_NAMES = /* @__PURE__ */ new Set([
	"node_modules",
	"vendor",
	"dist"
]);
function compareText(left, right) {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}
function compareDirectories(left, right) {
	return compareText(left.name, right.name) || compareText(left.path, right.path);
}
function pathKey(path) {
	return process.platform === "win32" ? path.toLowerCase() : path;
}
async function listWorkspaceDirectories(roots, options = {}) {
	const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : DEFAULT_MAX_ENTRIES;
	const directories = [];
	const seenPaths = /* @__PURE__ */ new Set();
	for (const root of roots) {
		if (directories.length >= maxEntries) break;
		const absoluteRoot = resolve(root);
		let names;
		try {
			names = await readdir(absoluteRoot);
		} catch {
			continue;
		}
		names.sort(compareText);
		for (const name of names) {
			if (directories.length >= maxEntries) break;
			if (name.startsWith(".") || SKIPPED_NAMES.has(name)) continue;
			const path = resolve(absoluteRoot, name);
			const key = pathKey(path);
			if (seenPaths.has(key)) continue;
			try {
				if (!(await stat(path)).isDirectory()) continue;
			} catch {
				continue;
			}
			seenPaths.add(key);
			directories.push({
				name,
				path,
				root: absoluteRoot
			});
		}
	}
	for (const candidate of options.extraPaths ?? []) {
		if (directories.length >= maxEntries) break;
		const path = resolve(candidate);
		const key = pathKey(path);
		if (seenPaths.has(key)) continue;
		try {
			if (!(await stat(path)).isDirectory()) continue;
		} catch {
			continue;
		}
		const matchingRoot = roots.map((root) => resolve(root)).filter((root) => pathKey(path) === pathKey(root) || pathKey(path).startsWith(`${pathKey(root)}\\`) || pathKey(path).startsWith(`${pathKey(root)}/`)).sort((left, right) => right.length - left.length)[0];
		seenPaths.add(key);
		directories.push({
			name: basename(path),
			path,
			root: matchingRoot ?? dirname(path)
		});
	}
	directories.sort(compareDirectories);
	return directories;
}
/**
* Project the authoritative DSH workspace registry into the Feishu picker
* shape. Unlike directory discovery, this preserves the user's workspace
* title and durable registry order.
*
* @param {object} registry - structural `ctx.workspaceRegistry` service.
* @param {Array<object>} [workspaces] - optional rows to project instead of registry.list().
* @returns {Promise<Array<object>>} registered workspace rows.
*/
async function listRegisteredWorkspaces(registry, workspaces) {
	const rows = workspaces ?? (typeof registry?.list === "function" ? registry.list() : []);
	return Promise.all(rows.map(async (workspace) => {
		const path = workspaceMainDirectory(registry, workspace);
		const directory = typeof path === "string" ? path : "";
		const status = await workspaceDirectoryStatus(workspace, path);
		return {
			workspaceId: String(workspace.id),
			name: workspace.title?.trim() || (directory === "" ? String(workspace.id) : basename(directory)),
			path: directory,
			root: directory === "" ? void 0 : dirname(directory),
			registered: true,
			sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
			status
		};
	}));
}
// src/bridge.js
/**
* The surface orchestrator.
*
* Inbound Feishu messages are delivered into a per-chat dsh session
* (`agent.followup`); dsh session events stream back into the chat as one
* live streaming card per turn, and the final answer is delivered as a fresh
* message (Feishu card patches are silent — no unread — so the answer itself
* must notify; botmux rule).
*
* Core identity: DSH-native — the agent never does anything to be seen. The
* bridge subscribes to the session event stream and renders it; there is no
* capture and no explicit "send" contract.
*
* @module @dsh-feishu/dsh-feishu/bridge
*/
/** Sniff a file extension (no dot) from leading bytes, for inbound files —
*  Feishu file events carry no original name, so the surface derives a
*  usable extension from the content. Unknown content → `bin`. */
function sniffExtension(data) {
	const head = data.slice(0, 8);
	const startsWith = (bytes) => bytes.every((b, i) => head[i] === b);
	const text = new TextDecoder().decode(head);
	if (startsWith([
		37,
		80,
		68,
		70
	])) return "pdf";
	if (startsWith([
		80,
		75,
		3,
		4
	]) || startsWith([
		80,
		75,
		5,
		6
	])) return "zip";
	if (startsWith([
		137,
		80,
		78,
		71
	])) return "png";
	if (startsWith([
		255,
		216,
		255
	])) return "jpg";
	if (text.startsWith("GIF8")) return "gif";
	if (startsWith([
		82,
		73,
		70,
		70
	]) && String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === "WEBP") return "webp";
	if (startsWith([
		82,
		73,
		70,
		70
	]) && String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === "AVI ") return "avi";
	if (data[4] === 102 && data[5] === 116 && data[6] === 121 && data[7] === 112) return "mp4";
	if (startsWith([
		26,
		69,
		223,
		163
	])) return "webm";
	if (text.startsWith("{\"") || text.startsWith("[{")) return "json";
	if (text.startsWith("<?xml")) return "xml";
	if ([...head].every((b) => b === 9 || b === 10 || b === 13 || b >= 32 && b <= 126)) return "txt";
	return "bin";
}
/** Whether a group is a 1-person-1-bot solo group (mention gate relaxation). */
function isSoloGroup(stats) {
	return stats.userCount <= 1 && stats.botCount <= 1;
}
/** Remove only the inline token that Feishu says represents THIS bot.
*  A wildcard `@word` replacement corrupts ordinary content such as email
*  addresses and scoped package names. Raw mention metadata gives us the
*  exact placeholder (`@_user_1`), so unrelated text is left untouched. */
function stripBotMention(text, message, botOpenId) {
	if (!text.includes("@") || botOpenId === void 0) return text;
	const tokens = (message.mentionTokens ?? []).filter((mention) => mention.openId === botOpenId).map((mention) => mention.key).filter((key) => key !== "").sort((left, right) => right.length - left.length);
	if (tokens.length === 0) return text;
	let cleaned = text;
	for (const token of new Set(tokens)) cleaned = cleaned.split(token).join(" ");
	return cleaned.replace(/\s+/g, " ").trim();
}
/**
* The user-visible text of one queued message (message-queue): the joined
* `text` blocks of its content, used for the queue-card row preview and the
* edit default. Empty when a message carries only non-text blocks.
*/
function queueMessageText(message) {
	return message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}
/** Map the byte-sniffed image extension to DSH's accepted media types. */
function imageMediaType(extension) {
	switch (extension) {
		case "png": return "image/png";
		case "jpg": return "image/jpeg";
		case "webp": return "image/webp";
		case "gif": return "image/gif";
		default: return;
	}
}
/**
* Scan the configured roots for candidate projects. Recursive (botmux
* semantics: up to depth 3, skipping dot/dependency directories, budgeted),
* so nested checkouts like `~/src/<repo>` are surfaced.
*/
async function listProjects(roots) {
	return scanMultipleProjects(roots);
}
var Bridge = class Bridge {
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
		if (this.chatTypes.get(chatId) !== "group") return "";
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
		if (this.chatTypes.get(chatId) !== "group") return "";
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
		this.mobileRuntime = void 0;
		this.pruneInactiveChatState();
		options.transport.onMessage((message) => {
			this.handleMessage(message).catch((error) => {
				options.logger.error(`feishu message handling failed: ${String(error)}`);
			});
		});
		options.transport.onCardAction((action) => {
			this.handleCardAction(action).catch((error) => {
				options.logger.error(`feishu card action handling failed: ${String(error)}`);
			});
		});
		this.disposeEvents = options.onSessionEvent((sessionId, event) => {
			this.handleEvent(sessionId, event).catch((error) => {
				options.logger.error(`session event handling failed: ${String(error)}`);
			});
		});
		this.disposeStream = options.onAssistantStream((sessionId, frame) => {
			if (this.disposed) return;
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
		if (state === void 0) return;
		if (Array.isArray(state.dedupIds)) this.dedup.restore(state.dedupIds);
		for (const [chatId, files] of Object.entries(state.pendingInbound ?? {})) if (Array.isArray(files)) {
			const valid = files.filter((entry) => entry !== null && typeof entry === "object");
			const restored = valid.slice(0, this.options.maxPendingAttachments ?? Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS);
			if (restored.length < valid.length) this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess pending attachment(s) for chat ${chatId}`);
			if (restored.length > 0) this.pendingInbound.set(chatId, restored);
		}
		for (const [chatId, items] of Object.entries(state.queued ?? {})) {
			if (!Array.isArray(items)) continue;
			const valid = items.filter((entry) => entry !== null && typeof entry === "object" && typeof entry.message?.id === "string" && entry.feishu?.chatId === chatId).map((entry) => ({
				...entry,
				status: "queued"
			}));
			const restored = valid.slice(0, this.options.maxQueuedTurns ?? Bridge.DEFAULT_MAX_QUEUED_TURNS);
			if (restored.length < valid.length) this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess queued turn(s) for chat ${chatId}`);
			if (restored.length === 0) continue;
			this.queued.set(chatId, restored);
			this.queueCards.set(chatId, new Map(restored.map((entry) => [entry.message.id, entry])));
		}
		for (const [chatId, ids] of Object.entries(state.ownedThreads ?? {})) if (Array.isArray(ids)) this.ownedThreads.set(chatId, new Set(ids.filter((id) => typeof id === "string" && id !== "").slice(-Bridge.THREAD_IDS_PER_CHAT_LIMIT)));
		for (const [chatId, openId] of Object.entries(state.requesterOpenIds ?? {})) if (typeof openId === "string" && openId !== "") this.requesterOpenIds.set(chatId, openId);
		for (const [chatId, type] of Object.entries(state.chatTypes ?? {})) if (type === "p2p" || type === "group") this.chatTypes.set(chatId, type);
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
		for (const [chatId, at] of activity) this.chatActivity.set(chatId, at);
		return state;
	}
	snapshotSurfaceState() {
		return {
			dedupIds: this.dedup.snapshot(),
			pendingInbound: Object.fromEntries([...this.pendingInbound].filter(([, entries]) => entries.length > 0)),
			queued: Object.fromEntries([...this.queued].filter(([, entries]) => entries.length > 0)),
			ownedThreads: Object.fromEntries([...this.ownedThreads].map(([chatId, ids]) => [chatId, [...ids]])),
			requesterOpenIds: Object.fromEntries(this.requesterOpenIds),
			chatTypes: Object.fromEntries(this.chatTypes),
			chatActivity: Object.fromEntries(this.chatActivity),
			panel: this.panel.snapshotState(),
			...this.options.surfaceState?.load?.()?.kept !== void 0 ? { kept: this.options.surfaceState.load().kept } : {},
			...this.mobileRuntime?.snapshotPreferences?.() ?? {}
		};
	}
	/** Atomically persist dedup, pending files, queued turns and topic ownership. */
	async persistSurfaceState() {
		this.pruneInactiveChatState();
		const snapshot = this.snapshotSurfaceState();
		await this.options.surfaceState?.persist(snapshot);
		this.mobileRuntime?.markPersisted?.(snapshot);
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
		if (this.chatActivity.size <= Bridge.CHAT_STATE_LIMIT) return;
		for (const chatId of [...this.chatActivity.keys()]) {
			if (this.chatActivity.size <= Bridge.CHAT_STATE_LIMIT) break;
			if (this.chatStateProtected(chatId)) continue;
			this.chatActivity.delete(chatId);
			this.requesterOpenIds.delete(chatId);
			this.chatTypes.delete(chatId);
			this.ownedThreads.delete(chatId);
			this.queueCards.delete(chatId);
			if (this.options.transport.releaseChatState !== void 0) this.options.transport.releaseChatState(chatId);
			else this.options.transport.setReplyTarget?.(chatId, void 0);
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
		for (const chatId of [...this.queued.keys()]) await this.enqueueChat(chatId, async () => {
			if (!this.streaming.isWorking(chatId)) await this.drainQueue(chatId);
			await this.persistSurfaceState();
		});
	}
	/** Run one state mutation after all earlier work for the same chat. */
	enqueueChat(chatId, task) {
		if (this.disposed) return Promise.resolve();
		const previous = this.chatTasks.get(chatId) ?? Promise.resolve();
		let queued;
		queued = previous.catch(() => {}).then(() => this.disposed ? void 0 : task()).finally(() => {
			if (this.chatTasks.get(chatId) === queued) this.chatTasks.delete(chatId);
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
		const host = this;
		return {
			get mobileRuntime() {
				return host.mobileRuntime;
			},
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
			sendLogFile: (chatId) => this.sendLogFile(chatId).then(() => {})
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
				if (registry !== void 0 && typeof registry.list === "function") return listRegisteredWorkspaces(registry);
				this.options.logger.warn("[feishu] workspace registry unavailable; workspace picker degraded to directory discovery");
				return listWorkspaceDirectories(roots, { extraPaths: [...this.options.sessionMap.favoriteWorkspaces(), ...this.options.sessionMap.recentWorkspaces(12)] });
			},
			workspaceDetail: async (workspaceId) => {
				const registry = this.options.getWorkspaceRegistry?.();
				const workspace = registry?.get?.(workspaceId);
				if (workspace === void 0) return void 0;
				const [row] = await listRegisteredWorkspaces(registry, [workspace]);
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
		const host = this;
		return {
			services: {
				get mobileRuntime() {
					return host.mobileRuntime;
				},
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
			allowedWhileWorking: (kind) => Bridge.ALLOWED_WHILE_WORKING.has(kind),
			findCommand: (name) => this.commands.find(name),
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
		if (this.disposed) return;
		this.disposed = true;
		for (const timer of this.panelRefreshTimers.values()) clearTimeout(timer);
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
		if (!this.dedup.claim(message.messageId)) return;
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
		if (!await this.shouldRespond(message)) return;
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
		await this.deliverTurn(text === message.text ? message : {
			...message,
			text
		});
	}
	/** Route a slash command: surface command, DSH passthrough, or unknown. */
	async handleCommand(message, slash) {
		const command = this.commands.find(slash.name);
		if (command !== void 0) {
			if (this.refuseWhileWorking(message.chatId) && !Bridge.ALLOWED_WHILE_WORKING.has(slash.name)) {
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
		const text = result.kind === "error" ? `⚠️ ${result.text}` : result.text;
		if (text !== "") await this.options.transport.sendText(chatId, text);
	}
	/**
	* Post a panel action's FINAL result as a NEW pure-information card (no
	* buttons/inputs) — the panel principle: intermediate steps live in the
	* panel card, results leave it as an inert card (user requirement).
	* @param chatId - the chat.
	* @param result - the command result to render.
	*/
	async replyResultCard(chatId, result) {
		const text = result.kind === "error" ? `⚠️ ${result.text}` : result.text;
		if (text === "") return;
		const title = result.kind === "error" ? t("result.failedTitle") : t("card.status.note.done");
		await this.options.transport.sendCard(chatId, buildResultCard(title, text, result.kind === "error")).catch(async (error) => {
			this.options.logger.warn(`result card send failed: ${String(error)}`);
			await this.options.transport.sendText(chatId, text).catch(() => {});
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
		if (sessionId === "") return false;
		const visibility = this.options.sessionVisibility ?? "all";
		if (visibility === "all") return true;
		const chatSessionIds = this.options.sessionMap.sessionsFor(chatId);
		if (visibility === "chat") return chatSessionIds.includes(sessionId);
		const currentCwd = this.options.sessionMap.cwdFor(chatId);
		if (currentCwd === void 0 || this.options.listSessions === void 0) return chatSessionIds.includes(sessionId);
		try {
			const rows = await this.options.listSessions({ includeTitles: false });
			if (rows === void 0) return false;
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
		if (this.refuseWhileWorking(chatId)) return {
			kind: "error",
			text: t("command.error.turnRunning")
		};
		if (this.options.sessionMap.get(chatId) === sessionId) return {
			kind: "error",
			text: t("resume.error.sessionBusy", { sessionId })
		};
		if (!await this.canAccessSession(chatId, sessionId)) return {
			kind: "error",
			text: t("resume.error.sessionUnavailable")
		};
		const agent = this.options.agentStore.get(sessionId);
		if (agent !== void 0 && agent.status === "running") return {
			kind: "error",
			text: t("resume.error.sessionTurnRunning", { sessionId })
		};
		let resumedAgent = agent;
		if (resumedAgent === void 0) try {
			resumedAgent = await this.options.agentStore.resume(sessionId);
		} catch (error) {
			this.options.logger.warn(`resume of session ${sessionId} failed: ${String(error)}`);
			return {
				kind: "error",
				text: t("resume.error.failed", {
					sessionId,
					detail: String(error)
				})
			};
		}
		let adopted = cwd;
		if (adopted === void 0 && this.options.listSessions !== void 0) try {
			adopted = (await this.options.listSessions({ includeTitles: false }))?.find((row) => row.sessionId === sessionId)?.cwd;
		} catch (error) {
			this.options.logger.warn(`resume cwd lookup failed: ${String(error)}`);
		}
		try {
			if (adopted !== void 0) await this.options.sessionMap.setCwd(chatId, adopted, { defer: true });
			this.options.sessionMap.set(chatId, sessionId);
			const resumedPreset = this.agentPresetsService()?.composedPreset?.(resumedAgent.ctx);
			if (resumedPreset !== void 0 && resumedPreset !== "") this.options.sessionMap.agentPresets.set(chatId, resumedPreset);
			await this.options.sessionMap.persist();
		} catch (error) {
			return {
				kind: "error",
				text: `${t("mobile.live.switchFailed")}: ${String(error)}`
			};
		}
		this.resetChatState(chatId);
		const hint = this.options.sessionMap.cwdFor(chatId) === void 0 ? t("resume.noCwdHint") : "";
		return {
			kind: "success",
			text: t("resume.success", { sessionId }) + hint
		};
	}
	async forkSession(chatId, sessionId, cwd) {
		if (this.refuseWhileWorking(chatId)) return {
			kind: "error",
			text: t("command.error.turnRunning")
		};
		if (!await this.canAccessSession(chatId, sessionId)) return {
			kind: "error",
			text: t("resume.error.sessionUnavailable")
		};
		if (this.options.forkSession === void 0) return {
			kind: "error",
			text: t("panel.action.sessionForkUnavailable")
		};
		try {
			const childId = await this.options.forkSession(sessionId);
			this.options.sessionMap.rememberSession(chatId, childId);
			const resumed = await this.resumeSession(chatId, childId, cwd);
			if (resumed.kind === "error") return resumed;
			return {
				kind: "success",
				text: t("panel.action.sessionForked", { sessionId: childId })
			};
		} catch (error) {
			this.options.logger.warn(`session fork failed for ${sessionId}: ${String(error)}`);
			return {
				kind: "error",
				text: t("panel.action.sessionForkFailed", { message: error instanceof Error ? error.message : String(error) })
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
	async loadSessions(chatId, archived = false, scope = this.options.sessionVisibility ?? "all", query, listSessions = this.options.listSessions) {
		const effectiveScope = effectiveSessionScope(this.options.sessionVisibility ?? "all", scope);
		const scopeOptions = {
			chatSessionIds: this.options.sessionMap.sessionsFor(chatId),
			currentCwd: this.options.sessionMap.cwdFor(chatId)
		};
		let rows;
		let listed;
		if (this.options.listSessions !== void 0) try {
			listed = await listSessions({
				scope: effectiveScope,
				...scopeOptions,
				...typeof query === "string" && query.trim() !== "" ? { query: query.trim() } : {}
			});
		} catch (error) {
			this.options.logger.warn(`[feishu] session list query failed; falling back to bound sessions: ${String(error)}`);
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
		if (needle !== "") rows = rows.filter((row) => row.sessionId.toLowerCase().includes(needle) || (row.title ?? "").toLowerCase().includes(needle) || (row.cwd ?? "").toLowerCase().includes(needle));
		return rows;
	}
	/** Fallback rows derived only from chat->session bindings (query unavailable/failed). */
	boundSessionRows(chatId) {
		const current = this.options.sessionMap.get(chatId);
		const seen = /* @__PURE__ */ new Set();
		const bound = [];
		for (const chat of this.options.sessionMap.chats()) {
			const sessionId = this.options.sessionMap.get(chat);
			if (sessionId === void 0 || seen.has(sessionId)) continue;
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
			if (workspace === void 0) return /* @__PURE__ */ new Set();
			return new Set(workspace.archivedSessionIds);
		} catch (error) {
			this.options.logger.warn(`archived session list failed: ${String(error)}`);
			return /* @__PURE__ */ new Set();
		}
	}
	/** Build one session's detail view for the panel detail sub-view. */
	async sessionDetailView(chatId, sessionId) {
		let row = (await this.loadSessions(chatId, false))?.find((entry) => entry.sessionId === sessionId);
		if (row === void 0) row = (await this.loadSessions(chatId, true))?.find((entry) => entry.sessionId === sessionId);
		let messageCount = 0;
		let lastSummary;
		let messages = [];
		if (this.options.readSession !== void 0) try {
			messages = sessionHistoryMessages((await this.options.readSession(sessionId))?.events);
			messageCount = messages.length;
			for (let index = messages.length - 1; index >= 0; index -= 1) {
				const message = messages[index];
				if (message.role !== "assistant") continue;
				if (message.text !== "") {
					lastSummary = message.text;
					break;
				}
			}
		} catch (error) {
			this.options.logger.warn(`session detail read failed: ${String(error)}`);
		}
		if (row === void 0) return void 0;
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
		if (!await this.canAccessSession(chatId, sessionId)) return {
			kind: "error",
			text: t("resume.error.sessionUnavailable")
		};
		if (this.options.readSession === void 0) return {
			kind: "error",
			text: t("command.error.exportUnavailable")
		};
		try {
			const log = await this.options.readSession(sessionId);
			const transcript = buildSessionExport(log.events);
			const fileName = `session-${sessionId}.md`;
			await this.options.transport.sendFile(chatId, fileName, new TextEncoder().encode(transcript));
			return {
				kind: "success",
				text: t("command.info.exportedEvents", {
					count: log.events.length,
					file: fileName
				})
			};
		} catch (error) {
			this.options.logger.warn(`session export failed: ${String(error)}`);
			const detail = String(error);
			const scopeHint = detail.includes("im:resource") ? t("inbound.unavailableUploadScope") : "";
			return {
				kind: "error",
				text: t("command.error.exportFailed", { detail }) + scopeHint
			};
		}
	}
	/** The panel command palette: every surface command as a button, grouped
	*  by category (session → chat → system) so the palette reads as sections
	*  regardless of registration order. */
	panelCommands() {
		const categoryOrder = [
			"session",
			"chat",
			"config",
			"diagnostics",
			"system"
		];
		const configNames = /* @__PURE__ */ new Set([
			"model",
			"mode",
			"permission",
			"plan",
			"schedule"
		]);
		const diagnosticNames = /* @__PURE__ */ new Set([
			"status",
			"feishu-status",
			"log",
			"export"
		]);
		const categoryFor = (command) => {
			if (command.category !== "system") return command.category;
			if (configNames.has(command.name)) return "config";
			if (diagnosticNames.has(command.name)) return "diagnostics";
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
		if (this.disposed || this.panel.latestPanelCardId(chatId) === void 0) return;
		if (this.panelRefreshTimers.has(chatId)) return;
		const timer = setTimeout(() => {
			this.panelRefreshTimers.delete(chatId);
			if (this.disposed) return;
			const messageId = this.panel.latestPanelCardId(chatId);
			if (messageId === void 0) return;
			this.enqueueChat(chatId, async () => {
				if (this.disposed) return;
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
		const contextLine = pinned === void 0 && this.options.requireWorkingDir !== false ? t("panel.context.noCwd") : sessionId === void 0 ? t("panel.context.noSession", { cwd }) : t("panel.context.session", {
			session: sessionId,
			cwd
		});
		const model = this.currentModelSelection(chatId);
		let permission;
		const permissionService = this.permissionPresetsService();
		if (permissionService !== void 0 && agent?.session !== void 0) try {
			const name = permissionService.current(agent.session);
			if (name !== void 0) permission = permissionPresetLabel(permissionService.optionOf(name)?.name ?? name);
		} catch {}
		const presetService = this.agentPresetsService();
		let agentPreset;
		if (agent !== void 0) try {
			agentPreset = presetService?.composedPreset?.(agent.ctx);
		} catch {}
		agentPreset ??= this.options.sessionMap.agentPresetFor(chatId) ?? this.options.defaultAgentPreset ?? presetService?.defaultId;
		const stats = this.streaming.state(chatId) === void 0 ? void 0 : this.streaming.sessionStatsFor(chatId);
		const contextPercent = stats?.contextWindow !== void 0 && stats?.currentContextTokens !== void 0 && stats.contextWindow > 0 ? Math.min(100, Math.round(stats.currentContextTokens / stats.contextWindow * 100)) : void 0;
		const queueCount = this.queued.get(chatId)?.length ?? 0;
		const pendingCount = this.pendingInbound.get(chatId)?.length ?? 0;
		const details = [];
		if (model !== void 0) details.push(t("panel.context.model", { model }));
		if (permission !== void 0) details.push(t("panel.context.permission", { permission }));
		if (agentPreset !== void 0 && agentPreset !== "") details.push(t("panel.context.agentPreset", { preset: agentPreset }));
		if (contextPercent !== void 0) details.push(t("panel.context.contextUsage", { percent: contextPercent }));
		if (queueCount > 0) details.push(t("panel.context.queue", { count: queueCount }));
		if (pendingCount > 0) details.push(t("panel.context.pendingAttachments", { count: pendingCount }));
		const fullContextLine = details.length === 0 ? contextLine : `${contextLine}\n${details.join(" · ")}`;
		const modelShort = model?.split("/").slice(-1)[0];
		const commands = this.panelCommands().map((command) => {
			if (command.name === "plan") return {
				...command,
				buttonLabel: this.planModeButtonLabel(chatId)
			};
			if (command.name === "model" && modelShort !== void 0) return {
				...command,
				buttonLabel: `${command.buttonLabel} · ${modelShort}`
			};
			if (command.name === "permission" && permission !== void 0) return {
				...command,
				buttonLabel: `${command.buttonLabel} · ${permission}`
			};
			if (command.name === "mode" && agentPreset !== void 0 && agentPreset !== "") return {
				...command,
				buttonLabel: `${command.buttonLabel} · ${agentPreset}`
			};
			return command;
		});
		const currentId = this.options.sessionMap.get(chatId);
		let dashboard;
		if (Array.isArray(recentSessions)) {
			const current = recentSessions.find((row) => row.sessionId === currentId);
			const recent = recentSessions.filter((row) => row.sessionId !== currentId).slice(0, 3);
			if (current !== void 0 || recent.length > 0) dashboard = {
				...current !== void 0 ? { current } : {},
				recent
			};
		}
		return buildPanelCard(`${statusLine}\n${fullContextLine}`, running, commands, page, dashboard);
	}
	/** The plan-mode toggle button label for a chat's current state. */
	planModeButtonLabel(chatId) {
		const planMode = this.planModeService();
		if (planMode === void 0) return t("panel.planMode.plan");
		const sessionId = this.options.sessionMap.get(chatId);
		const agent = sessionId === void 0 ? void 0 : this.options.agentStore.get(sessionId);
		if (agent === void 0) return t("panel.planMode.plan");
		const current = planMode.get(agent);
		return current.pending ?? current.active ? t("panel.planMode.leave") : t("panel.planMode.plan");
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
		if (switched !== void 0) return `${switched.provider}/${switched.model}`;
		if (live?.options?.provider !== void 0 && live?.options?.model !== void 0) return `${live.options.provider}/${live.options.model}`;
		const selection = this.agentDefaultModelService()?.currentSelection();
		if (selection === void 0) return void 0;
		return `${selection.provider}/${selection.model}`;
	}
	/** Validate and apply a model through DSH's native Session controller. */
	async selectModel(chatId, selection) {
		const defaults = this.agentDefaultModelService();
		if (defaults === void 0) throw new Error("agentDefaultModel service unavailable");
		const sessionId = this.options.sessionMap.get(chatId);
		let selected = selection;
		if (sessionId !== void 0) {
			if (this.options.selectModel === void 0) throw new Error("sessionController model selection is unavailable");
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
		if (llm === void 0 || selection === void 0 || llm.resolveModelInfo === void 0) return;
		const slash = selection.indexOf("/");
		if (slash <= 0 || slash === selection.length - 1) return void 0;
		const provider = selection.slice(0, slash);
		const model = selection.slice(slash + 1);
		try {
			return (await llm.resolveModelInfo(provider, model)).context?.contextWindow;
		} catch (error) {
			this.options.logger.warn(`context-window ${chatId}: resolveModelInfo ${selection} failed (${String(error)})`);
			return;
		}
	}
	/**
	* Load the model catalog for the /model picker: every registered provider
	* × its advisory model list (a failing provider catalog is skipped, loud
	* in the log). `undefined` when the llm service is absent.
	*/
	async loadModelOptions() {
		const llm = this.llmService();
		if (llm === void 0) return void 0;
		const options = [];
		for (const provider of llm.listProviders()) try {
			const models = await llm.listModels(provider.id);
			for (const model of models) options.push({
				value: `${provider.id}/${model.id}`,
				label: `${provider.id} · ${model.name}`,
				current: false
			});
		} catch (error) {
			this.options.logger.warn(`model catalog for ${provider.id} failed: ${String(error)}`);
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
		if (mapped !== void 0) return mapped;
		const sessionId = this.options.sessionMap.get(chatId);
		if (sessionId !== void 0 && this.options.agentStore.presetFor !== void 0) try {
			const stored = await this.options.agentStore.presetFor(sessionId);
			if (stored !== void 0 && stored !== "") {
				await this.options.sessionMap.setAgentPreset(chatId, stored);
				return stored;
			}
		} catch (error) {
			this.options.logger.warn(`agent preset lookup for session ${sessionId} failed: ${String(error)}`);
		}
		return this.options.defaultAgentPreset ?? service?.defaultId;
	}
	/** Load every configured Agent preset for the Feishu mode picker. Broken
	*  presets remain visible with their diagnostic, but cannot be selected. */
	async loadAgentPresetOptions(chatId) {
		const service = this.agentPresetsService();
		if (service === void 0) return void 0;
		const [presets, current] = await Promise.all([service.list(), this.currentAgentPreset(chatId)]);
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
		if (this.refuseWhileWorking(chatId)) return {
			kind: "error",
			text: t("command.error.turnRunning")
		};
		const service = this.agentPresetsService();
		if (service === void 0) return {
			kind: "error",
			text: t("panel.action.agentPresetUnavailable")
		};
		let preset;
		try {
			preset = await service.resolve(presetId);
		} catch {
			return {
				kind: "error",
				text: t("panel.action.agentPresetUnknown", { preset: presetId })
			};
		}
		if (preset.broken !== void 0) return {
			kind: "error",
			text: t("panel.action.agentPresetBroken", {
				preset: preset.name ?? preset.id,
				detail: preset.broken
			})
		};
		if (await this.currentAgentPreset(chatId) === preset.id) return {
			kind: "success",
			text: t("panel.action.agentPresetAlreadySelected", { preset: preset.name ?? preset.id })
		};
		await this.options.sessionMap.setAgentPreset(chatId, preset.id);
		await this.options.sessionMap.remint(chatId);
		this.resetChatState(chatId);
		return {
			kind: "success",
			text: t("panel.action.agentPresetSwitched", { preset: preset.name ?? preset.id })
		};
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
		if (live !== void 0) return live;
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
			const limit = this.options.maxQueuedTurns ?? Bridge.DEFAULT_MAX_QUEUED_TURNS;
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
		if (queue === void 0) return;
		const index = queue.findIndex((entry) => entry.message.id === itemId);
		if (index >= 0) queue.splice(index, 1);
		if (queue.length === 0) this.queued.delete(chatId);
	}
	/** Keep pending entries plus only the newest terminal marker cards. */
	pruneQueueCards(chatId) {
		const entries = this.queueCards.get(chatId);
		if (entries === void 0) return;
		const detachedIds = [...entries].filter(([, entry]) => entry.status === "sent" || entry.status === "steering" || entry.status === "steered" || entry.status === "removed").map(([itemId]) => itemId);
		const excess = detachedIds.length - Bridge.TERMINAL_QUEUE_CARD_LIMIT;
		for (let index = 0; index < excess; index++) entries.delete(detachedIds[index]);
		if (entries.size === 0) this.queueCards.delete(chatId);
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
		const card = buildQueueItemCard({
			id: itemId,
			text: entry.text,
			status: entry.status
		}, this.streaming.isWorking(chatId));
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
			entry.cardMessageId = (await this.options.transport.sendCard(chatId, card)).messageId;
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
			case "queue-steer":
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
				} else await this.markItemConsumed(action.chatId, id, entry);
				await this.renderQueueItem(action.chatId, id, entry);
				break;
			case "queue-edit":
				if (pending) {
					entry.status = "editing";
					this.options.logger.debug(`queue edit open ${id} (chat ${action.chatId})`);
					await this.renderQueueItem(action.chatId, id, entry);
				} else await this.markItemConsumed(action.chatId, id, entry);
				break;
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
							return {
								...block,
								text
							};
						}
						return block;
					});
					if (!replacedPrompt) content.unshift({
						type: "text",
						text
					});
					entry.message = {
						...createSurfaceUserMessage({
							content,
							source: { kind: "user" }
						}),
						id: stableId
					};
					entry.text = text;
					entry.status = "queued";
					this.options.logger.debug(`queue edit ${id} -> queued (chat ${action.chatId})`);
					await this.renderQueueItem(action.chatId, id, entry);
				} else await this.markItemConsumed(action.chatId, id, entry);
				break;
			}
			case "queue-edit-cancel":
				entry.status = "queued";
				this.options.logger.debug(`queue edit cancel ${id} -> queued (chat ${action.chatId})`);
				await this.renderQueueItem(action.chatId, id, entry);
				break;
			case "queue-remove":
				if (pending) {
					this.removeQueued(action.chatId, messageId);
					entry.status = "removed";
					this.options.logger.debug(`queue remove ${id} -> removed (chat ${action.chatId})`);
					await this.renderQueueItem(action.chatId, id, entry);
				} else await this.markItemConsumed(action.chatId, id, entry);
				break;
			default: this.options.logger.warn(`unknown queue card action kind: ${kind}`);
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
		if (entry.status === "queued" || entry.status === "editing") entry.status = "sent";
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
		if (queue === void 0) return;
		if (queue.length === 0) {
			this.queued.delete(chatId);
			return;
		}
		const item = queue[0];
		if (item === void 0) return;
		if (item.status !== "queued" && item.status !== "editing") {
			queue.shift();
			if (queue.length === 0) this.queued.delete(chatId);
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
		if (queue.length === 0) this.queued.delete(chatId);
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
		if (entries === void 0 || entries.size === 0) return;
		if (event.type === "turn/end") await this.drainQueue(chatId);
		const turnBoundary = event.type === "turn/start" || event.type === "turn/end";
		for (const [itemId, entry] of [...entries]) if (turnBoundary && (entry.status === "queued" || entry.status === "editing")) await this.renderQueueItem(chatId, itemId, entry);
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
		if (message.text !== "") blocks.push({
			type: "text",
			text: message.text
		});
		for (const attachment of message.attachments ?? []) await this.inboundFile(message, attachment, blocks);
		if (blocks.length === 0) blocks.push({
			type: "text",
			text: message.text
		});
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
		if (pending.imageAttachment !== void 0) blocks.push({
			type: "image",
			attachment: pending.imageAttachment
		});
		else if (pending.fileAttachment !== void 0) blocks.push({
			type: "file",
			attachment: pending.fileAttachment
		});
		blocks.push({
			type: "text",
			text: pending.savedPath === void 0 ? `[user sent a file: ${pending.name}]` : `[user sent a file: ${pending.name} — saved at ${pending.savedPath}. You can read it with your file tools.]`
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
		const name = attachment.name ?? attachment.key;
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
				if (mediaType !== void 0 && this.options.saveInboundImage !== void 0) try {
					imageAttachment = await this.options.saveInboundImage({
						data: new Uint8Array(bytes),
						mediaType,
						name
					});
				} catch (error) {
					this.options.logger.warn(`inbound image ${attachment.key}: native image admission failed, keeping file fallback (${String(error)})`);
				}
				const body = new Readable({ read() {} });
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
			} else this.options.logger.warn(`inbound file ${attachment.key}: save seam absent, name-only note (${message.chatId})`);
		} catch (error) {
			this.options.logger.warn(`inbound file ${attachment.key} download failed: ${String(error)}`);
		}
		return {
			attachment,
			name,
			savedPath,
			imageAttachment,
			fileAttachment
		};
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
		const limit = this.options.maxPendingAttachments ?? Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS;
		const attachments = message.attachments ?? [];
		const available = Math.max(0, limit - pending.length);
		const accepted = attachments.slice(0, available);
		const dropped = attachments.length - accepted.length;
		if (dropped > 0) {
			this.options.logger.warn(`message ${message.messageId}: ${dropped} attachment(s) refused because pending limit ${limit} was reached (chat ${message.chatId})`);
			try {
				await this.options.transport.sendText(message.chatId, t("inbound.pendingLimit", {
					limit,
					dropped
				}));
			} catch (error) {
				this.options.logger.warn(`pending attachment limit notice failed: ${String(error)}`);
			}
		}
		if (accepted.length === 0) return;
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
			if (placeholder === void 0) continue;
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
		if (pending === void 0 || pending.length === 0) return;
		this.pendingInbound.delete(chatId);
		const notes = pending.flatMap((file) => [...file.imageAttachment === void 0 ? file.fileAttachment === void 0 ? [] : [{
			type: "file",
			attachment: file.fileAttachment
		}] : [{
			type: "image",
			attachment: file.imageAttachment
		}], {
			type: "text",
			text: file.savedPath === void 0 ? `[user sent a file: ${file.name}]` : `[user sent a file: ${file.name} — saved at ${file.savedPath}. You can read it with your file tools.]`
		}]);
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
		if (owned === void 0) return false;
		return [
			message.threadId,
			message.rootId,
			message.replyToMessageId
		].some((id) => id !== void 0 && owned.has(id));
	}
	/** Remember every stable identifier available for an accepted topic root. */
	rememberTopic(message) {
		let owned = this.ownedThreads.get(message.chatId);
		if (owned === void 0) {
			owned = /* @__PURE__ */ new Set();
			this.ownedThreads.set(message.chatId, owned);
		}
		for (const id of [
			message.messageId,
			message.threadId,
			message.rootId,
			message.replyToMessageId
		]) if (id !== void 0 && id !== "") {
			owned.delete(id);
			owned.add(id);
		}
		while (owned.size > Bridge.THREAD_IDS_PER_CHAT_LIMIT) {
			const oldestId = owned.values().next().value;
			if (oldestId === void 0) break;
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
		const deniedBy = accessDeniedBy(message.chatId, message.senderOpenId, this.options.allowedChats ?? [], this.options.allowedUsers ?? [], this.options.allowAll === true);
		if (deniedBy === "unconfigured") {
			this.options.logger.warn(`ignoring message from chat ${message.chatId}: no allowedChats/allowedUsers configured and allowAll is false (default deny; configure an allowlist or set allowAll: true)`);
			return false;
		}
		if (deniedBy === "user") {
			this.options.logger.info(`ignoring message from user ${message.senderOpenId}: not in user allowlist`);
			return false;
		}
		if (deniedBy === "chat") {
			this.options.logger.info(`ignoring message from chat ${message.chatId}: not in chat allowlist`);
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
			case "ambient":
				if (botOpenId !== void 0 && message.mentions.some((id) => id !== botOpenId) && !mentioned) {
					this.options.logger.info("ignoring group message: redirect to another member (ambient)");
					return false;
				}
				this.options.logger.debug(`message ${message.messageId}: group mode 'ambient' -> respond (mentioned=${mentioned})`);
				return true;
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
			default: return false;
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
		if (chatId === void 0) return this.handleEventNow(sessionId, event);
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
		if (chatId !== void 0 && this.queueCards.has(chatId)) await this.syncQueueAfterEvent(chatId, event);
		if (chatId !== void 0 && (event.type === "turn/start" || event.type === "turn/end")) this.schedulePanelRefresh(chatId);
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
		const deniedBy = cardActionDeniedBy(action, this.options.allowedChats ?? [], allowedUsers, this.options.allowAll === true);
		if (deniedBy === "unconfigured") {
			this.options.logger.warn(`ignoring card action from chat ${action.chatId}: no allowedChats/allowedUsers configured and allowAll is false (default deny; configure an allowlist or set allowAll: true)`);
			return;
		}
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
			case "mobile-open":
			case "stop":
			case "copy":
			case "retry":
			case "row-details":
			case "toggle-rows":
			case "send-produced":
			case "send-log":
				await this.streaming.handleStreamingAction(action);
				break;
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
			case "agent-preset-page":
				this.options.logger.debug(`panel action ${kind} on card ${action.messageId} (chat ${action.chatId}) -> registry`);
				await this.panelActions.handle(this.panelContext(action.messageId), action);
				break;
			case "approval":
			case "question":
			case "question-toggle":
			case "question-submit":
			case "question-cancel":
				await this.interactions.handleCardAction(action);
				break;
			case "queue-steer":
			case "queue-edit":
			case "queue-edit-submit":
			case "queue-edit-cancel":
			case "queue-remove":
				await this.handleQueueCardAction(action);
				break;
			default: this.options.logger.warn(`unknown card action kind: ${kind ?? "(missing)"}`);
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
			return {
				kind: "error",
				text: t("command.error.logExportDisabled")
			};
		}
		const file = readLogFile(this.options.dataDir);
		if (!file.ok) return {
			kind: "error",
			text: file.error
		};
		try {
			await this.options.transport.sendFile(chatId, file.name, file.content);
			this.options.logger.info(`log export ${file.name}: ${file.content.length} bytes -> chat ${chatId}`);
			return {
				kind: "success",
				text: t("command.info.logSent", { count: file.content.length })
			};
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
function normalizePath(path) {
	if (typeof path !== "string" || path === "") return "";
	const resolved = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
	const trimmed = resolved !== "/" ? resolved.replace(/\/+$/, "") : "/";
	return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}
function sessionMatchesQuery(row, needle) {
	const query = (needle ?? "").trim().toLocaleLowerCase();
	return query === "" || [
		row.title,
		row.sessionId,
		row.cwd,
		row.workTitle
	].some((value) => typeof value === "string" && value.toLocaleLowerCase().includes(query));
}
function sessionPage(rows, page, size = 16) {
	const count = Math.max(1, Math.ceil(rows.length / size));
	const index = Math.min(Math.max(Number.isInteger(page) ? page : 0, 0), count - 1);
	const start = index * size;
	return {
		rows: rows.slice(start, start + size),
		page: index,
		count,
		total: rows.length,
		start
	};
}
// src/cards/mobile.js
function mobileCard(title, template, elements) {
	return {
		config: { wide_screen_mode: true },
		header: {
			title: {
				tag: "plain_text",
				content: truncateHead(title, 80)
			},
			template
		},
		elements
	};
}
function mobileButton(label, kind, extra = {}, type = "default") {
	const { snapshot, ...rest } = extra;
	const value = actionValue({
		kind,
		...rest
	});
	if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) value.snapshot = snapshot;
	return {
		tag: "button",
		text: {
			tag: "plain_text",
			content: truncateHead(label, 80)
		},
		type,
		value
	};
}
function buildMobileHistoryCard({ sessionId, title = "", page, readFailed = false, workspace, running = false, current = false, archived = false }) {
	const elements = [];
	if (title) elements.push({
		tag: "markdown",
		content: "**" + stripAngleBrackets(truncateHead(title.replace(/[*_`~]/g, ""), 100)) + "** · " + sessionId
	});
	else elements.push({
		tag: "markdown",
		content: sessionId
	});
	if (workspace) elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: [
				workspace,
				running ? t("mobile.sessions.live") : "",
				current ? t("mobile.sessions.current") : "",
				archived ? t("mobile.sessions.archived") : ""
			].filter(Boolean).join(" · ")
		}]
	});
	if (readFailed || !page) return mobileCard(t("sessions.history.title"), "orange", [
		...elements,
		{ tag: "hr" },
		{
			tag: "markdown",
			content: t("mobile.history.unavailable")
		},
		{
			tag: "action",
			actions: [mobileButton(t("card.panel.refresh"), "history-browse", {
				sessionId,
				page: 0
			}), mobileButton(t("mobile.action.sessionHome"), "mobile-open")]
		}
	]);
	const latest = page.page === 0;
	const size = 3;
	const from = latest ? Math.max(1, page.total - 2) : (page.pageCount - page.page - 1) * size + 1;
	const to = page.pageCount - page.page === 1 ? page.total : (page.pageCount - page.page) * size;
	elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: t("sessions.history.page", {
				current: page.page + 1,
				total: page.pageCount,
				count: page.total
			}) + " · " + from + "–" + to
		}]
	}, { tag: "hr" });
	if (page.total === 0) elements.push({
		tag: "markdown",
		content: t("sessions.history.empty")
	});
	for (const [i, m] of page.messages.entries()) {
		for (const text of m.text.match(/[\s\S]{1,1350}/g) ?? []) elements.push({
			tag: "markdown",
			content: "**" + (m.role === "user" ? t("sessions.history.user") : t("sessions.history.assistant")) + "**\n\n" + stripAngleBrackets(text)
		});
		if (i < page.messages.length - 1) elements.push({ tag: "hr" });
	}
	elements.push({
		tag: "action",
		actions: [
			...latest && !current && !archived && !running ? [mobileButton(t("mobile.history.continue"), "history-continue", {
				sessionId,
				cwd: workspace ?? ""
			}, "primary")] : [],
			mobileButton(t("mobile.action.sessions"), "session-browser"),
			mobileButton(t("mobile.action.sessionHome"), "mobile-open")
		]
	});
	if (page.pageCount > 1) elements.push({
		tag: "action",
		actions: [...page.page + 1 < page.pageCount ? [mobileButton(t("sessions.history.older"), "history-browse", {
			sessionId,
			page: page.page + 1
		}, "primary")] : [], ...page.page > 0 ? [mobileButton(t("sessions.history.newer"), "history-browse", {
			sessionId,
			page: page.page - 1
		})] : []]
	});
	elements.push({
		tag: "note",
		elements: [{
			tag: "plain_text",
			content: t("mobile.history.note")
		}]
	});
	return mobileCard(t("sessions.history.title"), "blue", elements);
}
// src/mobile-live.js
function formatLifespan(ms) {
	if (!Number.isFinite(ms) || ms < 2e3) return "0s";
	if (ms < 6e4) return `${Math.floor(ms / 1e3)}s`;
	return `${Math.floor(ms / 6e4)}m ${Math.floor(ms % 6e4 / 1e3)}s`;
}
/** Conservative labels; unknown activities remain visibly in progress without inventing a count. */
function liveProgress(snapshot, now) {
	const rows = snapshot?.rows ?? [];
	const active = rows.findLast?.((row) => row.kind === "tool" && row.status === "running");
	const completed = rows.filter((row) => row.kind === "tool" && row.status !== "running" || row.kind === "tool" && row.status === "done").length;
	return {
		label: active ? t("mobile.live.tool", { name: active.name }) : snapshot?.content ? t("mobile.live.draft") : t("mobile.live.working"),
		completed,
		elapsed: formatLifespan(now - (snapshot.startedAt ?? now))
	};
}
// src/session-browser.js
function sessionDetailProjection({ row, messages, archived = false, readFailed = false, live = false }) {
	const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant" && m.text.trim() !== "");
	return {
		sessionId: row.sessionId,
		title: row.title,
		cwd: row.cwd,
		createdAt: row.createdAt,
		lastActivityAt: row.lastActivityAt ?? row.createdAt,
		messageCount: messages.length,
		lastSummary: lastAssistant?.text,
		live: live || row.live === true,
		current: row.current === true,
		archived,
		...readFailed ? { historyUnavailable: true } : {}
	};
}
// src/mobile-runtime.js
/** Feishu mobile navigation core. Reads never resume or rebind a session. */
const samePath = (a, b) => typeof a === "string" && typeof b === "string" && normalizePath(a) === normalizePath(b);
const plain = (text, max = 100) => String(text ?? "").replace(/[*_`~]/g, "").slice(0, max);
const MOBILE_KINDS = /* @__PURE__ */ new Set([
	"workspace-browser",
	"m-workspaces",
	"workspace-enter",
	"m-workspace-edit",
	"workspace-page",
	"workspace-use",
	"workspace-favorite-toggle",
	"workspace-search",
	"workspace-add",
	"workspace-add-text",
	"workspace-rename",
	"workspace-rename-submit",
	"workspace-remove",
	"workspace-remove-confirm",
	"session-browser",
	"session-scope",
	"session-page",
	"session-open",
	"session-history",
	"history-latest",
	"history-retry",
	"history-browse",
	"history-page",
	"history-search",
	"session-search",
	"history-pick",
	"session-switch",
	"history-continue",
	"mobile-open",
	"mobile-new",
	"mobile-live",
	"mobile-live-progress",
	"mobile-live-stop",
	"mobile-input-submit",
	"mobile-input-cancel"
]);
/** Install after the original Bridge has constructed its controllers. */
function registerMobileSurface(bridge, transport) {
	if (bridge.mobileRuntime) return bridge.mobileRuntime;
	const originalMessage = transport.handler;
	transport.actionHandler;
	const runtime = new MobileRuntime(bridge, transport);
	bridge.mobileRuntime = runtime;
	runtime.runtime = runtime;
	runtime.register();
	transport.onMessage((message) => {
		if (message.unsupportedType === void 0 && !message.attachments?.length) {
			bridge.handleMessage(message).catch((e) => bridge.options.logger.error(`mobile message failed: ${String(e)}`));
			return;
		}
		originalMessage?.(message);
	});
	transport.onCardAction((action) => {
		bridge.handleCardAction(action).catch((e) => bridge.options.logger.error(`mobile card failed: ${String(e)}`));
	});
	const originalCommands = /* @__PURE__ */ new Map();
	for (const name of [
		"history",
		"sessions",
		"workspaces"
	]) {
		const existing = bridge.commands.find(name);
		if (existing) originalCommands.set(name, existing);
	}
	for (const [name, command] of originalCommands) bridge.commands.register({
		...command,
		name: name + "-dashboard"
	});
	for (const name of ["history", "workspaces"]) bridge.constructor.ALLOWED_WHILE_WORKING.add(name);
	for (const [name, route] of Object.entries({
		history: (chatId, arg) => runtime.historySelect(chatId, arg ?? ""),
		sessions: (chatId) => runtime.sessions(chatId),
		workspaces: (chatId, arg) => runtime.commandWorkspace(chatId, arg)
	})) bridge.commands.register({
		name,
		description: t("mobile.command." + name),
		handler: async ({ chatId, rawInput }) => {
			await route(chatId, (rawInput ?? "").trim());
			return {
				kind: "success",
				text: ""
			};
		}
	});
	const oldHandle = bridge.handleClaimedMessage.bind(bridge);
	bridge.handleClaimedMessage = async (message) => {
		if (!bridge.mobileRuntime.inputs.has(String(message.chatId))) return oldHandle(message);
		bridge.dedup.release(message.messageId);
		return runtime.message(message);
	};
	const originalReply = bridge.replyCommandResult.bind(bridge);
	bridge.replyCommandResult = async (chatId, result) => result?.kind === "success" && !result.text ? void 0 : originalReply(chatId, result);
	const dispose = bridge.dispose.bind(bridge);
	bridge.dispose = async () => {
		runtime.dispose();
		await dispose();
	};
	return runtime;
}
var MobileRuntime = class {
	constructor(bridge, transport) {
		this.bridge = bridge;
		this.transport = transport;
		this.options = bridge.options;
		this.logger = bridge.options.logger;
		this.views = /* @__PURE__ */ new Map();
		this.tokens = /* @__PURE__ */ new Map();
		this.selected = /* @__PURE__ */ new Map();
		this.reads = /* @__PURE__ */ new Map();
		this.inputs = /* @__PURE__ */ new Map();
		this.lived = /* @__PURE__ */ new Map();
		this.syncing = /* @__PURE__ */ new Map();
		this.guides = /* @__PURE__ */ new Set();
		this.guideSeen = /* @__PURE__ */ new Set();
		const saved = this.options.surfaceState?.load?.()?.mobile;
		for (const [chatId, id] of Object.entries(saved?.workspaces ?? {})) if (typeof id === "string") this.selected.set(chatId, id);
		for (const chatId of saved?.guide?.seen ?? []) if (typeof chatId === "string") this.guideSeen.add(chatId);
	}
	snapshotPreferences() {
		return { mobile: {
			...this.options.surfaceState?.load?.()?.mobile,
			workspaces: Object.fromEntries(this.selected),
			guide: { seen: [...this.guideSeen].slice(-512) }
		} };
	}
	markPersisted(snapshot) {
		const seen = snapshot?.mobile?.guide?.seen;
		if (!Array.isArray(seen)) return;
		for (const id of seen) if (typeof id === "string") this.guideSeen.add(id);
		const persisted = new Set(seen);
		for (const id of this.guides) if (!persisted.has(id)) this.guides.delete(id);
	}
	dispose() {
		this.views.clear();
		this.tokens.clear();
		this.reads.clear();
		this.inputs.clear();
		this.lived.clear();
		this.unsubscribe?.();
		this.unsubscribe = void 0;
		for (const stamp of this.lived.values()) stamp.closed = true;
		this.syncing.clear();
		this.guides.clear();
	}
	get map() {
		return this.options.sessionMap;
	}
	isRunning(chatId) {
		return this.bridge.refuseWhileWorking(chatId);
	}
	isLive(id) {
		return this.options.agentStore.get(id)?.status === "running";
	}
	async notify(chatId, text) {
		if (text) await this.transport.sendText(chatId, text);
	}
	token(chatId, meta = {}) {
		const value = `m${Math.random().toString(36).slice(2)}${Date.now()}`;
		this.tokens.set(value, {
			chatId,
			meta
		});
		while (this.tokens.size > 512) this.tokens.delete(this.tokens.keys().next().value);
		return value;
	}
	scope(action) {
		const t = this.tokens.get(action.value?.token);
		return t?.chatId === String(action.chatId) && t?.messageId === String(action.messageId) ? {
			...t.meta,
			target: action.messageId
		} : void 0;
	}
	/** Retire only an actually clicked guide token; a rejected callback must not suppress the guide. */
	async markGuideUsed(chatId) {
		const id = String(chatId);
		this.guides.delete(id);
		if (this.guideSeen.has(id)) return;
		this.guideSeen.add(id);
		try {
			await this.bridge.persistSurfaceState();
		} catch (error) {
			this.guideSeen.delete(id);
			this.guides.add(id);
			throw error;
		}
	}
	/** Optional, one-time shortcut after a new native result; failures never affect the submitted turn. */
	async offerGuide(chatId) {
		const id = String(chatId), state = this.options.surfaceState;
		if (this.guides.has(id) || this.guideSeen.has(id)) return;
		const saved = state?.load?.();
		if (!saved?.mobile?.workspaces && !saved?.mobile?.guide?.seen) return;
		this.guides.add(id);
		try {
			if (await this.guide(id)) await this.bridge.persistSurfaceState();
		} catch (error) {
			this.guides.delete(id);
			this.logger.warn(`mobile guide: ${String(error)}`);
			throw error;
		}
	}
	async guide(chatId) {
		const view = mobileCard(t("mobile.action.sessionHome"), "blue", [
			{
				tag: "markdown",
				content: t("mobile.guide.intro")
			},
			{
				tag: "action",
				actions: [
					mobileButton(t("mobile.action.workspaces"), "workspace-browser", {}, "primary"),
					mobileButton(t("mobile.action.sessions"), "session-browser"),
					mobileButton(t("mobile.action.history"), "history-latest")
				]
			},
			{
				tag: "action",
				actions: [mobileButton(t("mobile.action.new"), "mobile-new")]
			},
			{
				tag: "note",
				elements: [{
					tag: "plain_text",
					content: t("mobile.guide.note")
				}]
			}
		]);
		return this.put(chatId, void 0, view, { guide: true });
	}
	async put(chatId, messageId, card, meta = {}) {
		if (this.disposed) return;
		if (messageId && !meta.live && !meta.finished) this.stopWatching(chatId, messageId);
		if (meta.guide) for (const a of card.elements.flatMap((e) => e.actions ?? [])) a.value = {
			...a.value,
			guide: true
		};
		const key = String(chatId), originalId = messageId, prior = this.views.get(messageId);
		const old = [...this.tokens].filter(([, v]) => v.messageId === String(originalId ?? "") && v.chatId === key);
		const token = this.token(key, meta);
		const stamped = {
			...card,
			elements: card.elements.map((e) => e.tag === "action" ? {
				...e,
				actions: e.actions.map((a) => a.value?.kind ? {
					...a,
					value: {
						...a.value,
						token
					}
				} : a)
			} : e)
		};
		if (prior) {
			if (this.views.get(messageId) !== prior) return;
			for (const [id] of old) this.tokens.delete(id);
			await this.transport.updateCard(messageId, stamped);
		} else {
			messageId = (await this.transport.sendCard(chatId, stamped))?.messageId;
			if (!messageId) return;
			for (const [id] of old) this.tokens.delete(id);
		}
		this.views.delete(messageId);
		this.views.set(messageId, {
			chat: key,
			meta
		});
		this.tokens.set(token, {
			chatId: key,
			messageId: String(originalId ?? messageId),
			meta
		});
		while (this.views.size > 256) this.views.delete(this.views.keys().next().value);
		return messageId;
	}
	async message(message) {
		if (!this.bridge.dedup.claim(message.messageId)) return;
		try {
			if (!await this.bridge.shouldRespond(message)) return;
			this.bridge.touchChatState(message.chatId);
			this.bridge.configureReplyTarget(message);
			const chatId = message.chatId, raw = String(message.text ?? "").trim(), pending = this.inputs.get(String(chatId));
			if (pending && !raw.startsWith("/")) {
				this.inputs.delete(String(chatId));
				await this.replyText(pending, raw);
			} else {
				if (this.options.agentStore.get(String(this.map.get(message.chatId)))) return;
				const m = raw.replace(/^\/+/, "").match(/^(history|历史|sessions|会话|workspaces|工作区)(?:\s+(.*))?$/i);
				if (!m) return;
				const arg = (m[2] ?? "").trim();
				if (/workspace|工作区/.test(m[1])) {
					if (!arg) await this.home(chatId);
					else if (arg.startsWith("/") || arg.startsWith("~")) await this.switchExact(chatId, arg);
					else await this.workspaces(chatId, 0, arg);
				} else if (arg) await this.historySelect(chatId, arg);
				else if (/session|会话/.test(m[1])) await this.sessions(chatId);
				else await this.historySelect(chatId, "");
			}
			this.bridge.dedup.commit(message.messageId);
		} catch (e) {
			this.bridge.dedup.release(message.messageId);
			throw e;
		}
	}
	async replyText(pending, text) {
		const chatId = pending.chatId;
		if (!text) return this.notify(chatId, t("mobile.input.invalid"));
		if (pending.kind === "workspace-search") return this.workspaces(chatId, 0, text);
		if (pending.kind === "session-search") return this.sessions(chatId, "all", text);
		if (pending.kind === "history-search") return this.historySelect(chatId, text);
		if (pending.kind === "workspace-add") return this.addWorkspace(chatId, text);
		if (pending.kind === "workspace-rename") {
			const ws = this.options.getWorkspaceRegistry?.()?.get?.(pending.id);
			if (!ws) return this.notify(chatId, t("panel.action.workspaceUnknown"));
			if (text.length > 100) return this.notify(chatId, t("mobile.workspace.nameInvalid"));
			try {
				await ws.setTitle(text);
			} catch (e) {
				return this.notify(chatId, t("panel.action.workspaceRenameFailed", { message: String(e) }));
			}
			return this.workspaceDetail(chatId, ws.id);
		}
	}
	async ask(action, meta, kind, prompt) {
		this.inputs.set(String(action.chatId), {
			kind,
			chatId: action.chatId,
			...meta.id ? { id: meta.id } : {}
		});
		return this.put(action.chatId, action.messageId, mobileCard(t("mobile.action.enterText"), "blue", [{
			tag: "markdown",
			content: prompt
		}, {
			tag: "action",
			actions: [mobileButton(t("mobile.input.cancel"), "mobile-input-cancel")]
		}]), meta);
	}
	async selectOption(action) {
		const opt = typeof action.option === "string" ? action.option : action.value?.option ?? action.value?.selectedOption;
		return typeof opt === "string" ? opt : void 0;
	}
	async canRead(chatId, row) {
		const visibility = this.options.sessionVisibility ?? "all";
		if (visibility === "all") return this.bridge.canAccessSession(chatId, row.sessionId);
		if (visibility === "chat") return this.map.sessionsFor(chatId).includes(row.sessionId);
		if (row.archived) return false;
		return this.canReadWorkspace(chatId, row.cwd);
	}
	async canReadWorkspace(chatId, path) {
		if (typeof path !== "string" || !path) return false;
		if (samePath(this.map.cwdFor(chatId), path)) return true;
		return (await this.options.listSessions?.({
			scope: "workspace",
			cwd: path
		}) ?? []).some((r) => r.sessionId && r.cwd && samePath(r.cwd, path) && this.map.sessionsFor(chatId).includes(r.sessionId));
	}
	async rowFor(chatId, id) {
		if (typeof id !== "string" || !id) return void 0;
		let rows = await this.load(chatId, "all");
		if (!rows.some((row) => row.sessionId === id && row.archived) && !rows.some((row) => row.sessionId === id)) {
			let archived = (await this.options.listSessions?.({
				scope: this.options.sessionVisibility ?? "all",
				archived: true
			}) ?? [id]).filter((r) => r.sessionId && !r.live).map((r) => ({
				...r,
				archived: true
			}));
			if ((this.options.sessionVisibility ?? "all") === "workspace") archived = archived.filter((r) => samePath(r.cwd, this.map.cwdFor(chatId)) && this.map.sessionsFor(chatId).includes(r.sessionId));
			rows = [...rows, ...archived.map((r) => ({
				...r,
				archived: true
			}))];
		}
		for (const row of rows) if (row.sessionId === id && await this.canRead(chatId, row)) return row;
	}
	async load(chatId, scope = "all", query = "", withTitles = false) {
		const visibility = this.options.sessionVisibility ?? "all";
		if (visibility === "chat" || scope === "chat") {
			const raw = await this.options.listSessions?.({ scope: "all" }) ?? await this.bridge.loadSessions(chatId, false, "all");
			const ids = new Set(this.map.sessionsFor(chatId));
			return (raw ?? []).filter((r) => ids.has(r.sessionId) && sessionMatchesQuery(r, query)).map((r) => ({
				...r,
				current: this.map.get(chatId) === r.sessionId
			}));
		}
		const list = withTitles ? this.options.listSessions : this.options.listSessionsForPicker ?? this.options.listSessions;
		if (list) return await this.bridge.loadSessions(chatId, false, visibility === "workspace" ? "workspace" : scope, query, list) ?? [];
		return await this.bridge.loadSessions(chatId, false, visibility === "workspace" ? "workspace" : scope, query) ?? [];
	}
	async allWorkspaces() {
		const out = /* @__PURE__ */ new Map(), registry = this.options.getWorkspaceRegistry?.(), seen = /* @__PURE__ */ new Set();
		for (const ws of registry?.list?.() ?? []) {
			const path = workspaceMainDirectory(registry, ws);
			if (typeof path !== "string") continue;
			const key = normalizePath(path);
			const row = {
				id: ws.id ?? ws.workspaceId,
				path,
				name: plain(ws.title || basename(path), 80),
				title: ws.title,
				workspace: ws
			};
			out.set(seen.has(key) ? key + "\0" + String(row.id ?? out.size) : key, row);
			seen.add(key);
		}
		const dirs = await listWorkspaceDirectories(this.options.repoRoots ?? [], { extraPaths: [...this.map.favoriteWorkspaces() ?? [], ...this.map.recentWorkspaces(12) ?? []] });
		for (const d of dirs) if (d.name !== ".dsh_feishu" && !seen.has(normalizePath(d.path))) {
			seen.add(normalizePath(d.path));
			out.set(normalizePath(d.path), {
				path: d.path,
				name: plain(d.name, 80)
			});
		}
		return [...out.values()];
	}
	async wsFor(path, id) {
		const registry = this.options.getWorkspaceRegistry?.();
		let ws = id ? registry?.get?.(id) : void 0;
		if (!ws && path) ws = (await this.allWorkspaces()).find((w) => samePath(w.path, path))?.workspace;
		if (!ws) return void 0;
		const directory = workspaceMainDirectory(registry, ws);
		return directory !== void 0 && await workspaceDirectoryStatus(ws, directory) !== "missing-dir" && (!path || samePath(path, directory)) ? ws : void 0;
	}
	async workspaces(chatId, page = 0, query = "") {
		let all;
		try {
			all = await this.allWorkspaces();
		} catch (e) {
			this.logger.warn(`mobile workspaces ${String(e)}`);
			return this.notify(chatId, t("mobile.workspaces.registryUnavailable"));
		}
		const q = query.trim().toLocaleLowerCase(), shown = all.filter((w) => (w.name + " " + w.path).toLocaleLowerCase().includes(q));
		const p = sessionPage(shown, page, 8), cwd = this.map.cwdFor(chatId), fav = this.map.favoriteWorkspaces() ?? [], favorites = Array.isArray(fav) ? fav : [];
		const card = mobileCard(t("mobile.workspaces.title"), "blue", [
			{
				tag: "markdown",
				content: (cwd ? `● ${cwd}` : t("mobile.workspaces.noCurrent")) + "\n" + t("mobile.workspaces.ask")
			},
			{
				tag: "action",
				actions: [
					mobileButton(t("sessions.list.find"), "workspace-search"),
					mobileButton(t("mobile.action.add"), "workspace-add"),
					mobileButton(t("mobile.action.sessionHome"), "mobile-open")
				]
			},
			{ tag: "hr" }
		]);
		if (!shown.length) card.elements.push({
			tag: "markdown",
			content: t("mobile.workspaces.empty")
		});
		const pick = card.elements.flatMap((e) => e.actions ?? []).find((a) => a.tag === "select_static");
		if (pick) pick.value = {
			...pick.value,
			snapshot: { workspace: p.rows[0]?.path ?? "" }
		};
		for (const w of p.rows) card.elements.push({
			tag: "markdown",
			content: (samePath(w.path, cwd) ? "● " : "") + (favorites.includes(w.path) ? "★ " : "") + "**" + w.name + "** · `" + w.path + "`"
		}, {
			tag: "action",
			actions: [
				mobileButton(t("mobile.workspace.open"), "workspace-enter", {
					workspace: w.path,
					id: w.id ?? ""
				}, "primary"),
				...w.id ? [mobileButton(t("mobile.action.manage"), "m-workspace-edit", { snapshot: {
					id: w.id,
					path: w.path
				} })] : [],
				mobileButton(favorites.includes(w.path) ? t("mobile.workspace.unfavorite") : t("mobile.workspace.favorite"), "workspace-favorite-toggle", { snapshot: {
					path: w.path,
					id: w.id ?? ""
				} })
			]
		});
		if (p.total) card.elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("mobile.page", {
					current: p.page + 1,
					total: p.count,
					count: p.total
				})
			}]
		});
		if (p.count > 1) card.elements.push({
			tag: "action",
			actions: [...p.page > 0 ? [mobileButton(t("card.page.prev"), "workspace-page", { page: p.page - 1 })] : [], ...p.page + 1 < p.count ? [mobileButton(t("card.page.next"), "workspace-page", { page: p.page + 1 })] : []]
		});
		return this.put(chatId, void 0, card, {
			query: q,
			page: p.page
		});
	}
	async workspace(chatId, path, id) {
		const registry = this.options.getWorkspaceRegistry?.();
		let ws = id ? registry?.get?.(id) : void 0;
		if (!ws && path) ws = (await this.allWorkspaces().catch(() => [])).find((w) => samePath(w.path, path))?.workspace;
		const directory = ws ? workspaceMainDirectory(registry, ws) : void 0;
		if (!ws || directory === void 0 || path && !samePath(path, directory)) return this.notify(chatId, t("panel.action.workspaceUnknown"));
		const cwd = this.map.cwdFor(chatId), name = plain(ws.title || basename(directory)), rows = (await this.load(chatId, "all")).filter((r) => samePath(r.cwd, directory));
		const card = mobileCard(t("mobile.workspace.title", { name: name.slice(0, 60) }), "blue", [
			{
				tag: "markdown",
				content: `**${name}** · ${directory}`
			},
			{
				tag: "action",
				actions: [
					...!samePath(cwd, directory) ? [mobileButton(t("mobile.action.useWorkspace"), "workspace-use", {}, "primary")] : [],
					mobileButton(t("mobile.action.manage"), "m-workspace-edit", {}),
					mobileButton(t("mobile.action.sessionHome"), "mobile-open")
				]
			},
			{ tag: "hr" },
			{
				tag: "markdown",
				content: t("mobile.workspace.sessions")
			}
		]);
		if (rows.length) {
			const options = rows.slice(0, 50).map((r) => ({
				text: {
					tag: "plain_text",
					content: plain((r.live ? "▶ " : "") + (r.title?.trim() || r.sessionId), 80)
				},
				value: r.sessionId
			}));
			card.elements.push({
				tag: "action",
				actions: [{
					tag: "select_static",
					placeholder: {
						tag: "plain_text",
						content: t("mobile.workspace.openSession")
					},
					options,
					value: { kind: "session-open" }
				}]
			});
			card.elements.push({
				tag: "action",
				actions: [{
					tag: "select_static",
					placeholder: {
						tag: "plain_text",
						content: t("mobile.workspace.switchSession")
					},
					options,
					value: { kind: "session-switch" }
				}]
			});
		} else card.elements.push({
			tag: "markdown",
			content: t("mobile.workspace.noSessions")
		});
		card.elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("mobile.workspace.viewOnlyNote")
			}]
		});
		return this.put(chatId, void 0, card, {
			id: ws.id ?? ws.workspaceId ?? "",
			path: directory
		});
	}
	async workspaceDetail(chatId, id) {
		const registry = this.options.getWorkspaceRegistry?.(), ws = registry?.get?.(id);
		if (!ws) return this.notify(chatId, t("panel.action.workspaceUnknown"));
		const [view] = await listRegisteredWorkspaces(registry, [ws]);
		const directory = view?.path ?? "";
		const card = buildWorkspaceDetailCard(view, this.map.cwdFor(chatId));
		card.elements = card.elements.filter((e) => e.tag !== "action" || e.actions?.some((a) => a.value?.kind === "workspace-pick"));
		card.elements.unshift({
			tag: "action",
			actions: [
				mobileButton(t("mobile.action.viewSessions"), "workspace-enter", { workspace: directory }, "primary"),
				mobileButton(t("mobile.action.renameWorkspace"), "workspace-rename", {}),
				mobileButton(t("card.workspace.remove"), "workspace-remove", {}, "danger"),
				mobileButton(t("mobile.action.backWorkspaces"), "workspace-browser")
			]
		});
		return this.put(chatId, void 0, card, {
			manage: true,
			id: String(ws.id ?? id),
			path: directory
		});
	}
	async switchWorkspace(chatId, path, id) {
		if (this.isRunning(chatId)) return this.notify(chatId, t("command.error.turnRunning"));
		const ws = await this.wsFor(path, id);
		if (!ws) return this.notify(chatId, t("panel.action.workspaceUnknown"));
		const directory = workspaceMainDirectory(this.options.getWorkspaceRegistry?.(), ws);
		if (directory === void 0) return this.notify(chatId, t("panel.action.workspaceUnknown"));
		const resolved = resolveDirectory(directory);
		if (!resolved.ok || !samePath(resolved.path, directory)) return this.notify(chatId, resolved.error ?? t("panel.action.workspaceUnknown"));
		if (this.options.agentStore.get(this.map.get(chatId))?.status === "running") return this.notify(chatId, t("command.error.turnRunning"));
		await this.map.setCwd(chatId, resolved.path, { defer: true });
		await this.map.remint(chatId);
		if (ws.id ?? ws.workspaceId) this.selected.set(String(chatId), String(ws.id ?? ws.workspaceId));
		else this.selected.delete(String(chatId));
		await this.saveSelected();
		this.bridge.resetChatState(chatId);
		return this.home(chatId, t("mobile.status.workspaceSwitched", {
			name: plain(ws.title || basename(directory), 80),
			session: this.map.get(chatId)
		}));
	}
	async switchExact(chatId, path) {
		const ws = (await this.allWorkspaces()).find((w) => samePath(w.path, path));
		return ws ? this.switchWorkspace(chatId, ws.path, ws.id) : this.notify(chatId, t("mobile.workspaces.registryUnavailable"));
	}
	async addWorkspace(chatId, text) {
		if (this.isRunning(chatId)) return this.notify(chatId, t("command.error.turnRunning"));
		const registry = this.options.getWorkspaceRegistry?.(), resolved = resolveDirectory(text.trim());
		if (!registry?.create) return this.notify(chatId, t("panel.action.workspaceRegistryUnavailable"));
		if (!resolved.ok) return this.notify(chatId, resolved.error);
		try {
			let ws = await registry.resolveByPath?.(resolved.path);
			ws ??= await registry.create(resolved.path);
			const directory = ws ? workspaceMainDirectory(registry, ws) : void 0;
			if (!ws?.id || directory === void 0) throw Error("created workspace unavailable");
			await this.switchWorkspace(chatId, directory, ws.id);
		} catch (e) {
			this.logger.warn(`mobile workspace add ${String(e)}`);
			return this.notify(chatId, t("panel.action.workspaceAddFailed", { message: String(e) }));
		}
	}
	async saveSelected() {
		if (!this.options.surfaceState) return;
		await this.bridge.persistSurfaceState();
	}
	async sessions(chatId, scope = "all", query = "", page = 0) {
		const visibility = this.options.sessionVisibility ?? "all";
		if (visibility === "chat") scope = "chat";
		else if (visibility === "workspace") scope = "workspace";
		if (![
			"all",
			"workspace",
			"chat"
		].includes(scope)) return this.notify(chatId, t("mobile.error.stale"));
		let rows = await this.load(chatId, scope, query, true);
		rows = rows.filter((r) => r.origin !== "subagent");
		const p = sessionPage(rows, page, 8);
		const card = mobileCard(t("sessions.list.title"), "blue", [
			...query ? [{
				tag: "markdown",
				content: t("mobile.sessions.query", { query })
			}] : [],
			{
				tag: "action",
				actions: [mobileButton(t("sessions.list.find"), "session-search"), mobileButton(t("mobile.action.sessionHome"), "mobile-open")]
			},
			{
				tag: "action",
				actions: [
					"all",
					"workspace",
					"chat"
				].filter((s) => visibility === "all" || s === "chat").map((s) => mobileButton((s === scope ? "✓ " : "") + t("sessions.scope." + s), "session-scope", { scope: s }, s === scope ? "primary" : "default"))
			},
			{ tag: "hr" }
		]);
		if (!p.total) card.elements.push({
			tag: "markdown",
			content: query ? t("sessions.list.noMatch", { query }) : t("sessions.list.empty")
		});
		for (const r of p.rows) {
			const shown = (r.current ? "✓ " : r.live ? "▶ " : "") + ((r.title ?? "").trim() || t("common.untitled"));
			card.elements.push({
				tag: "action",
				actions: [mobileButton(plain(shown, 80), "session-switch", { snapshot: { id: r.sessionId } }, r.current ? "primary" : "default")]
			});
		}
		if (p.total) card.elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("mobile.page", {
					current: p.page + 1,
					total: p.count,
					count: p.total
				})
			}]
		});
		if (p.count > 1) card.elements.push({
			tag: "action",
			actions: [...p.page > 0 ? [mobileButton(t("card.page.prev"), "session-page", { page: p.page - 1 })] : [], ...p.page + 1 < p.count ? [mobileButton(t("card.page.next"), "session-page", { page: p.page + 1 })] : []]
		});
		return this.put(chatId, void 0, card, {
			scope,
			query,
			page: p.page
		});
	}
	async detail(chatId, id) {
		const row = await this.rowFor(chatId, id);
		if (!row) return this.notify(chatId, t("resume.error.sessionUnavailable"));
		let log;
		try {
			log = await this.options.readSession?.(id);
		} catch (e) {
			this.logger.warn(`mobile detail ${String(e)}`);
		}
		const card = buildSessionDetailCard(sessionDetailProjection({
			row,
			messages: log?.events ? sessionHistoryMessages(log.events) : [],
			readFailed: !log,
			archived: row.archived ?? false,
			live: this.isLive(id)
		}), false, false);
		card.elements = card.elements.filter((e) => e.tag !== "action");
		card.elements.unshift({
			tag: "action",
			actions: [mobileButton(t("sessions.action.history"), "history-browse", { snapshot: {
				id,
				page: 0
			} }, "primary"), ...log && !row.archived && !row.live && !this.isRunning(chatId) ? [mobileButton(t("mobile.history.continue"), "history-continue", { snapshot: { id } })] : []]
		}, {
			tag: "action",
			actions: [
				mobileButton(t("mobile.action.sessions"), "session-browser"),
				mobileButton(t("mobile.action.workspaces"), "workspace-browser"),
				mobileButton(t("mobile.action.sessionHome"), "mobile-open")
			]
		});
		return this.put(chatId, void 0, card, { path: row.cwd ?? "" });
	}
	async history(chatId, id, page = 0, target) {
		const row = await this.rowFor(chatId, id);
		if (!row) return this.notify(chatId, t("resume.error.sessionUnavailable"));
		let log;
		try {
			log = await this.options.readSession?.(id);
		} catch (e) {
			this.logger.warn(`mobile history ${String(e)}`);
		}
		let p;
		if (log?.events) {
			const messages = sessionHistoryMessages(log.events);
			p = splitMessages(messages, Number(page), 3);
			p.messages = p.messages.map((m) => ({
				...m,
				text: historyViewSpan(m.text)
			}));
		}
		const card = buildMobileHistoryCard({
			sessionId: id,
			title: row.title ?? "",
			workspace: row.cwd,
			page: p,
			readFailed: !p,
			archived: row.archived ?? false,
			current: this.map.get(chatId) === id,
			running: this.isLive(id)
		});
		for (const e of card.elements) if (e.tag === "action") {
			for (const a of e.actions) if (a.value?.kind === "history-browse" && a.value?.page !== void 0 && p) a.value = {
				...a.value,
				sessionId: id,
				kind: "history-page",
				page: Number(a.value.page)
			};
			e.actions = e.actions.filter((a) => ![
				"mobile-open",
				"session-browser",
				"history-continue"
			].includes(a.value?.kind));
		}
		card.elements = card.elements.filter((e) => e.tag !== "action" || e.actions.length > 0);
		if (p && !samePath(row.cwd ?? "", this.map.cwdFor(chatId)) && !row.archived && !row.live && !this.isRunning(chatId)) card.elements.push({
			tag: "action",
			actions: [mobileButton(t("mobile.history.continue"), "history-continue", { snapshot: { id } })]
		});
		if (p) card.elements.push({
			tag: "action",
			actions: [mobileButton(t("mobile.history.backSessions"), "session-browser"), mobileButton(t("mobile.action.sessionHome"), "mobile-open")]
		});
		if (p && !p.total) card.elements.push({
			tag: "markdown",
			content: t("sessions.history.empty")
		});
		card.header.template = p ? "blue" : "orange";
		if (!p) card.elements.push({
			tag: "action",
			actions: [mobileButton(t("mobile.action.sessions"), "session-browser"), mobileButton(t("mobile.action.sessionHome"), "mobile-open")]
		});
		if (p) card.elements.push({
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("mobile.history.quiet")
			}]
		});
		return this.put(chatId, target, card, {
			id,
			page: p?.page ?? 0,
			path: row.cwd ?? "",
			...!p ? { retry: true } : {}
		});
	}
	async commandWorkspace(chatId, arg) {
		if (!arg) return this.workspaces(chatId, 0, "");
		return arg.startsWith("/") || arg.startsWith("~") ? this.switchExact(chatId, arg) : this.workspaces(chatId, 0, arg);
	}
	async historySelect(chatId, arg) {
		const rows = await this.load(chatId, "all"), q = arg.trim();
		if (q) {
			const exact = await this.rowFor(chatId, q);
			if (exact) return this.history(chatId, exact.sessionId, 0);
			const found = rows.filter((r) => sessionMatchesQuery(r, q));
			if (found.length) return this.history(chatId, found[0].sessionId, 0);
			return this.sessions(chatId, "all", q);
		}
		if (rows.length) {
			const card = mobileCard(t("mobile.history.title"), "blue", [
				{
					tag: "markdown",
					content: t("mobile.history.choose") + "\n" + t("mobile.history.quiet")
				},
				{
					tag: "action",
					actions: [{
						tag: "select_static",
						placeholder: {
							tag: "plain_text",
							content: t("mobile.history.title")
						},
						options: rows.slice(0, 50).map((r) => ({
							text: {
								tag: "plain_text",
								content: plain((r.live ? "▶ " : "") + (r.title?.trim() || r.sessionId), 80)
							},
							value: r.sessionId
						})),
						value: { kind: "history-pick" }
					}]
				},
				{
					tag: "action",
					actions: [
						mobileButton(t("mobile.action.history"), "history-search"),
						mobileButton(t("mobile.action.sessions"), "session-browser"),
						mobileButton(t("mobile.action.workspaces"), "workspace-browser"),
						mobileButton(t("mobile.action.sessionHome"), "mobile-open")
					]
				}
			]);
			return this.put(chatId, void 0, card, {});
		}
		return this.sessions(chatId);
	}
	async subscribe(chatId, id) {
		if (id === this.map.get(chatId)) return this.home(chatId);
		if (this.isRunning(chatId)) return this.notify(chatId, t("command.error.turnRunning"));
		const row = await this.rowFor(chatId, id);
		if (!row || row.archived || row.live) return this.notify(chatId, t("resume.error.sessionUnavailable"));
		const result = await this.bridge.resumeSession(chatId, row.sessionId, row.cwd ?? "");
		if (result?.kind !== "success") return this.notify(chatId, result?.text ?? t("panel.action.sessionUnavailable"));
		return this.home(chatId, result.text);
	}
	register() {
		const b = this.bridge, runtime = this, originalNow = b.constructor.prototype.handleCardActionNow, originalEnqueue = b.constructor.prototype.enqueueChat;
		b.handleCardActionNow = function(action) {
			const kind = action?.value?.kind;
			if (kind === "mobile-open" && !action.value?.token) return originalNow.call(b, action);
			if (cardActionDeniedBy(action, b.options.allowedChats, b.options.allowedUsers, b.options.allowAll === true)) return;
			if (!MOBILE_KINDS.has(kind)) return originalNow.call(b, action);
			return runtime.action(action);
		};
		const originalDispose = b.dispose;
		b.dispose = async function() {
			runtime.dispose();
			runtime.syncing.clear();
			return originalDispose.call(b);
		};
		const enqueue = originalEnqueue.bind(b);
		b.handleMessage = (message) => enqueue(message.chatId, () => b.handleMessageNow(message));
		const emit = b.options.onSessionEvent;
		b.options.onSessionEvent = (listener) => {
			const unwatch = emit((id, event) => {
				listener(id, event);
				if ([
					"turn/start",
					"tool/call",
					"tool/result",
					"assistant/message",
					"turn/end",
					"compaction/start",
					"compaction/end"
				].includes(event.type)) {
					for (const [chatId, card] of this.lived) if (card.id === id && (event.type === "turn/end" || this.map.get(chatId) === id)) this.publish(chatId, event.type === "turn/start" ? 200 : event.type === "turn/end" ? 450 : 900);
				}
			});
			this.unsubscribe = unwatch;
			return unwatch;
		};
	}
	stopWatching(chatId, messageId) {
		const stamp = this.lived.get(String(chatId));
		if (messageId && stamp?.messageId === messageId) stamp.closed = true;
	}
	async action(action) {
		const scoped = this.scope(action);
		if (!scoped) return this.notify(action.chatId, t("mobile.error.stale"));
		const snapshot = action.value?.snapshot;
		const meta = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) ? {
			...scoped,
			...snapshot
		} : scoped;
		if (meta.guide) try {
			await this.markGuideUsed(action.chatId);
		} catch (error) {
			this.logger.warn(`mobile guide acknowledgment failed: ${String(error)}`);
		}
		const c = action.chatId, kind = action.value.kind, page = Number(action.value.page ?? meta.page ?? 0), id = meta.id ?? action.value.id, pick = await this.selectOption(action);
		try {
			switch (kind) {
				case "mobile-open": return this.home(c);
				case "workspace-browser": return this.workspaces(c, meta.page ?? 0, meta.query ?? "");
				case "workspace-search": return this.ask(action, meta, "workspace-search", t("mobile.workspaces.ask"));
				case "workspace-add": return this.ask(action, meta, "workspace-add", t("mobile.input.workspacePath"));
				case "workspace-page": return this.workspaces(c, page, meta.query ?? "");
				case "workspace-enter": {
					const raw = action.value.workspace ?? meta.workspace ?? meta.path;
					if (!raw) return this.workspaces(c, meta.page ?? 0, meta.query ?? "");
					const w = typeof raw === "string" && raw.startsWith("{") ? this.parse(raw) : selectionWorkspace(action.option, raw);
					return this.workspace(c, w.path ?? raw, w.id ?? action.value.id ?? "");
				}
				case "m-workspace-edit": return this.workspaceDetail(c, id);
				case "workspace-use": return this.switchWorkspace(c, meta.path, id);
				case "workspace-favorite-toggle": {
					const ws = await this.wsFor(meta.path);
					if (!ws) return this.notify(c, t("panel.action.workspaceUnknown"));
					const directory = workspaceMainDirectory(this.options.getWorkspaceRegistry?.(), ws);
					if (directory === void 0) return this.notify(c, t("panel.action.workspaceUnknown"));
					const fav = await this.map.toggleFavoriteWorkspace(directory);
					await this.notify(c, t(fav ? "command.info.workspaceFavorited" : "command.info.workspaceUnfavorited", { path: directory }));
					return this.workspaces(c, meta.page ?? 0, meta.query ?? "");
				}
				case "workspace-rename": return this.ask(action, meta, "workspace-rename", t("mobile.input.workspaceName"));
				case "workspace-remove": {
					const ws = await this.wsFor(meta.path, id);
					if (!ws) return this.notify(c, t("panel.action.workspaceUnknown"));
					const directory = workspaceMainDirectory(this.options.getWorkspaceRegistry?.(), ws);
					if (directory === void 0) return this.notify(c, t("panel.action.workspaceUnknown"));
					return this.put(c, action.messageId, mobileCard(t("card.workspace.remove"), "orange", [{
						tag: "markdown",
						content: t("command.confirm.remove-workspace.message", {
							name: ws.title || basename(directory),
							path: directory
						})
					}, {
						tag: "action",
						actions: [mobileButton(t("card.workspace.remove"), "workspace-remove-confirm", {}, "danger"), mobileButton(t("mobile.input.cancel"), "m-workspace-edit")]
					}]), {
						...meta,
						confirmRemove: true
					});
				}
				case "workspace-remove-confirm": {
					if (!meta.confirmRemove) return this.notify(c, t("mobile.error.stale"));
					const registry = this.options.getWorkspaceRegistry?.(), ws = registry?.get?.(id);
					if (!ws) return this.notify(c, t("panel.action.workspaceUnknown"));
					if (this.isRunning(c)) return this.notify(c, t("command.error.turnRunning"));
					const directory = workspaceMainDirectory(registry, ws);
					if (!await registry.delete(id)) return this.notify(c, t("panel.action.workspaceUnknown"));
					if (samePath(this.map.cwdFor(c), directory)) {
						await this.map.clearCwd(c);
						this.selected.delete(String(c));
						await this.saveSelected();
						this.bridge.resetChatState(c);
					}
					return this.notify(c, t("panel.action.workspaceRemoved", { name: ws.title || basename(directory) }));
				}
				case "session-browser": return this.sessions(c);
				case "session-scope": return this.sessions(c, meta.scope ?? "all");
				case "session-search": return this.ask(action, meta, "session-search", t("mobile.sessions.ask"));
				case "session-page": return this.sessions(c, meta.scope, meta.query ?? "", page);
				case "session-open": return this.detail(c, pick ?? id);
				case "session-history":
				case "history-browse":
				case "history-page": return this.history(c, id, page, meta.target);
				case "history-latest": return this.history(c, await this.rowFor(c, this.map.get(c)) ? this.map.get(c) : (await this.load(c)).find((r) => r.current || r.live)?.sessionId, 0);
				case "history-search": return this.ask(action, meta, "history-search", t("mobile.history.choose"));
				case "history-pick": return pick ? this.history(c, pick, 0) : this.notify(c, t("mobile.sessionRequired"));
				case "history-retry": return meta.retry ? this.history(c, id, page) : this.notify(c, t("mobile.error.stale"));
				case "session-switch": return this.subscribe(c, pick ?? id, meta.target);
				case "history-continue": return this.subscribe(c, id, meta.target);
				case "mobile-new": return this.newConversation(c);
				case "mobile-input-cancel":
					this.inputs.delete(String(c));
					return this.home(c);
				case "mobile-live":
					this.publish(c, 0, true);
					return this.showLive(c);
				case "mobile-live-progress": return meta.live ? this.showLive(c, meta.target, true) : this.notify(c, t("mobile.error.stale"));
				case "mobile-live-stop": return this.stopTurn(c, id);
				default: return this.notify(c, t("mobile.error.navigation"));
			}
		} catch (e) {
			this.logger.warn(`mobile action ${kind}: ${String(e)}`);
			const message = t("mobile.error.mutation");
			return this.notify(c, message);
		}
	}
	async home(chatId, status = "") {
		const current = this.map.get(chatId), cwd = this.map.cwdFor(chatId), row = (await this.load(chatId, "chat")).find((r) => r.sessionId === current), live = this.isLive(current);
		const card = mobileCard(t("mobile.home.title"), live ? "wathet" : "blue", []);
		const elements = [
			...status ? [{
				tag: "markdown",
				content: status
			}] : [],
			{
				tag: "markdown",
				content: (live ? "▶ " + t("mobile.status.running") : t("mobile.status.ready")) + " · " + (cwd ? "`" + cwd + "`" : t("mobile.home.noWorkspace")) + "\n" + (row ? plain(row.title || current, 100) : t("mobile.home.sessionNote"))
			},
			{
				tag: "action",
				actions: [
					mobileButton(t("mobile.action.workspaces"), "workspace-browser", {}, "primary"),
					mobileButton(t("mobile.action.sessions"), "session-browser"),
					mobileButton(t("mobile.action.history"), "history-latest")
				]
			},
			{
				tag: "action",
				actions: [...live ? [mobileButton(t("mobile.live.title"), "mobile-live")] : [], mobileButton(t("mobile.action.new"), "mobile-new")]
			}
		];
		const workspaces = (await this.allWorkspaces().catch(() => [])).slice(0, 50);
		if (workspaces.length) elements.push({
			tag: "action",
			actions: [{
				tag: "select_static",
				placeholder: {
					tag: "plain_text",
					content: t("mobile.home.chooseWorkspace")
				},
				options: workspaces.map((w) => ({
					text: {
						tag: "plain_text",
						content: plain((samePath(w.path, cwd) ? "● " : "") + w.name, 80)
					},
					value: JSON.stringify({
						path: w.path,
						id: w.id ?? ""
					})
				})),
				value: {
					kind: "workspace-enter",
					snapshot: { workspace: workspaces[0].path }
				}
			}]
		});
		card.elements = elements;
		return this.put(chatId, void 0, card, {});
	}
	async newConversation(chatId) {
		if (this.isRunning(chatId)) return this.notify(chatId, t("command.error.turnRunning"));
		if (!this.map.cwdFor(chatId)) return this.workspaces(chatId);
		if (this.options.agentStore.get(this.map.get(chatId))?.status === "running") return this.notify(chatId, t("command.error.turnRunning"));
		await this.map.remint(chatId, { defer: true });
		this.selected.delete(String(chatId));
		await this.saveSelected();
		this.bridge.resetChatState(chatId);
		return this.home(chatId, t("mobile.new.ready"));
	}
	async showLive(chatId, edit, immediate = false) {
		const id = this.map.get(chatId), agent = id ? this.options.agentStore.get(id) : void 0;
		if (!agent || agent.status !== "running") return this.notify(chatId, t("mobile.live.stopped"));
		this.stopWatching(chatId, edit);
		const snap = this.bridge.streaming.state?.(chatId) ?? {
			rows: [],
			content: ""
		}, stamp = this.lived.get(chatId), since = stamp?.id === id ? stamp.at : Date.now();
		this.lived.set(chatId, {
			id,
			at: since,
			chatId,
			messageId: edit ?? stamp?.messageId
		});
		const p = liveProgress({
			...snap,
			startedAt: since
		}, Date.now());
		const liveText = snap.content ? String(snap.content).slice(-1200) : "";
		const content = [{
			tag: "markdown",
			content: `**${p.label}** · ${p.elapsed}` + (p.completed ? ` · ${t("mobile.live.completed", { count: p.completed })}` : "")
		}];
		if (liveText) content.push({
			tag: "markdown",
			content: t("mobile.live.transcript") + "\n\n" + liveText
		});
		const controls = [mobileButton(t("mobile.live.stop"), "mobile-live-stop", {}, "danger"), mobileButton(t("mobile.live.refresh"), "mobile-live-progress")];
		controls.push(mobileButton(t("mobile.action.sessionHome"), "mobile-open"));
		content.push({
			tag: "action",
			actions: controls
		}, {
			tag: "note",
			elements: [{
				tag: "plain_text",
				content: t("mobile.live.unfollow")
			}]
		});
		const view = {
			config: { wide_screen_mode: true },
			header: {
				title: {
					tag: "plain_text",
					content: t("mobile.live.title")
				},
				template: "wathet"
			},
			elements: content
		};
		const target = edit ?? this.lived.get(chatId)?.messageId;
		const saved = await this.put(chatId, target, view, {
			id,
			live: true,
			page: edit ? this.lived.get(chatId)?.page : void 0
		});
		if (saved) this.lived.set(chatId, {
			id,
			at: since,
			chatId,
			messageId: saved,
			page: target ? edit ? this.lived.get(chatId)?.page ?? 0 : 0 : 0
		});
		return saved;
	}
	async stopTurn(chatId, id) {
		if (this.isRunning(chatId)) return this.notify(chatId, t("command.error.turnRunning"));
		const agent = id ? this.options.agentStore.get(id) : void 0;
		if (this.map.get(chatId) !== id || agent?.status !== "running") return this.notify(chatId, t("mobile.live.stopped"));
		try {
			await agent.cancel({ kind: "user" }, { keepInbox: true });
			this.bridge.schedulePanelRefresh(chatId);
		} catch (e) {
			return this.notify(chatId, t("mobile.live.failed", { message: String(e) }));
		}
	}
	/** Native streaming stays authoritative; mobile patches only its own progress card. */
	publish(chatId, delay = 0, immediate = false) {
		const next = (this.syncing.get(chatId) ?? Promise.resolve()).catch(() => {}).then(async () => {
			if (delay > 0 && !immediate) await new Promise((resolve) => {
				setTimeout(resolve, delay).unref?.();
			});
			const stamp = this.lived.get(chatId), state = this.bridge.streaming.state?.(chatId);
			if (!stamp || stamp.closed || !state || this.map.get(chatId) !== stamp.id) return;
			const actual = this.options.agentStore.get(stamp.id);
			if (actual && state.status === "working" && actual.status !== "running") return;
			if (state.status === "working") return this.showLive(chatId, stamp.messageId);
			if (stamp.ended) return;
			stamp.ended = true;
			const tone = state.status === "done" ? "green" : state.status === "stopped" ? "grey" : "red";
			const finalCard = mobileCard(t("mobile.live.finished"), tone, [{
				tag: "markdown",
				content: state.content ? String(state.content).slice(-1400) : t("mobile.live.noText")
			}, {
				tag: "action",
				actions: [mobileButton(t("mobile.action.history"), "history-latest"), mobileButton(t("mobile.action.sessionHome"), "mobile-open")]
			}]);
			await this.put(chatId, stamp.messageId, finalCard, { finished: true });
		});
		this.syncing.set(chatId, next);
		next.catch((error) => this.logger.warn(`mobile progress sync: ${String(error)}`));
		return next;
	}
};
function selectionWorkspace(option, known) {
	if (typeof option !== "string") return {};
	if (!option.startsWith("{")) return { path: option };
	try {
		const p = JSON.parse(option);
		return typeof p.path === "string" ? p : { path: known };
	} catch {
		return { path: known };
	}
}
const historyViewSpan = (text, max = 5800) => {
	const input = stripAngleBrackets(String(text ?? ""));
	if (input.length <= max) return input;
	const head = Math.floor(max * .77);
	return input.slice(0, head) + "\n…\n" + input.slice(input.length - (max - head - 1));
};
const splitMessages = (messages, page, size) => {
	const total = messages.length, count = Math.max(1, Math.ceil(total / size)), current = Math.min(Math.max(Number.isInteger(page) && page >= 0 ? page : 0, 0), count - 1), end = total - current * size;
	return {
		total,
		page: current,
		pageCount: count,
		messages: messages.slice(Math.max(0, end - size), end)
	};
};
// src/cards/streaming.js
/**
* Streaming card pipeline: one card per turn, patched live.
*
* The mechanism (verified against botmux): POST one interactive card when a
* turn starts, then repeatedly `im.v1.message.patch` the same message as
* output arrives. Patching is silent — no unread notification — which is
* exactly right for intermediate progress; the card is finalized in place
* when the turn settles — no second bubble.
*
* Updates are rate-limited and coalesced: at most one patch in flight per
* card, the newest snapshot always wins, and the next attempt waits until the
* throttle interval since the previous attempt (including time spent in the
* request). A failed patch keeps the newest snapshot and retries with
* exponential backoff instead of silently dropping the terminal state.
*
* @module @dsh-feishu/dsh-feishu/cards/streaming
*/
/** Default attempts after a failed patch before the snapshot is given up. */
const DEFAULT_MAX_RETRIES = 4;
/** Retry backoff never exceeds this. */
const DEFAULT_MAX_RETRY_DELAY_MS = 5e3;
/** Global update budget across chats (Feishu's update channels share one quota). */
const DEFAULT_GLOBAL_INTERVAL_MS = 200;
const sleep$1 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
* Manages one active streaming card per chat.
*/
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
		this.logger = options.logger ?? {
			warn: () => {},
			debug: () => {}
		};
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
		const card = buildCard({
			title,
			content: "",
			rows: [],
			status: "working"
		});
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
		if (!card.flushing) this.flush(card);
	}
	/**
	* Mark the card terminal: apply the pending terminal snapshot, wait for an
	* in-flight flush to finish, then retire the active entry.
	* @param chatId - the chat whose card to finalize.
	* @param status - terminal status (`done`, `error`, or `stopped`).
	*/
	async finalize(chatId, status) {
		const card = this.active.get(chatId);
		if (card === void 0 || card.closed) return;
		card.closed = true;
		this.logger.debug(`streaming finalize ${chatId}: card ${card.messageId} -> ${status}`);
		if (card.pending !== null) card.pending = {
			...card.pending,
			status
		};
		if (card.flushing && card.flushPromise !== null) await card.flushPromise;
		else if (card.pending !== null) await this.flush(card);
		this.active.delete(chatId);
	}
	/** Discard the active card without further patching. */
	close(chatId) {
		const card = this.active.get(chatId);
		if (card === void 0) return;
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
		if (card.flushing) return card.flushPromise;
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
				await sleep$1(waitMs);
				continue;
			}
			if (card.pending === null) break;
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
					if (card.pending === null) break;
					continue;
				}
				if (card.pending === null) card.pending = snapshot;
				const delay = Math.min(this.maxRetryDelayMs, Math.max(this.throttleMs, 100) * 2 ** (card.failures - 1));
				card.nextAttemptAt = Date.now() + delay;
				this.logger.warn(`streaming card patch failed (retry ${card.failures}/${this.maxRetries} in ${delay}ms, continuing): ${String(error)}`);
			}
		}
	}
};
/** Best-effort JSON for a non-string log arg (never throws; Error → message). */
function safeStringify(value) {
	if (value instanceof Error) return value.stack ?? value.message;
	try {
		const json = JSON.stringify(value);
		return json === void 0 ? String(value) : json;
	} catch {
		return String(value);
	}
}
/**
* Format one structured message as a console line prefix.
* @param message - the structured log record (fields used for the prefix).
* @returns an ISO-timestamped `[time] name [type]` prefix.
*/
function formatMessage(message) {
	return `[${new Date(message.ts).toISOString()}] ${message.name} [${message.type}]`;
}
/**
* Build a console exporter: every Feishu diagnostic goes to stderr,
* `debug` printed ONLY when `FEISHU_DEBUG` is set (the test bot runs with
* it; production stays quiet).
*
* When `logFile` is given, every exported record is ALSO appended to that
* file (so the dsh-feishu log survives the terminal and can be shipped by the
* `/log` command / error-card "Export log" button). `debug` stays gated by
* `FEISHU_DEBUG` in both sinks to keep the file bounded.
* @param logFile - optional absolute path to append the dsh-feishu log to.
* @param options - Feishu logger name and bounded diagnostic-file retention.
* @returns a cordis logger exporter.
*/
function consoleExporter(logFile, options = {}) {
	const debugEnabled = process.env.FEISHU_DEBUG === "1";
	const loggerName = options.loggerName ?? "feishu";
	const maxBytes = options.maxBytes ?? 5242880;
	const maxFiles = options.maxFiles ?? 3;
	const ownsRecord = (message) => message.name === loggerName || message.name.startsWith(`${loggerName}.`) || message.name.startsWith(`${loggerName}:`) || message.name.startsWith(`${loggerName}/`);
	const rotateIfNeeded = (incomingBytes) => {
		if (logFile === void 0 || !existsSync(logFile)) return;
		if (statSync(logFile).size + incomingBytes <= maxBytes) return;
		for (let index = maxFiles; index >= 1; index -= 1) {
			const target = `${logFile}.${index}`;
			if (index === maxFiles && existsSync(target)) rmSync(target, { force: true });
			const source = index === 1 ? logFile : `${logFile}.${index - 1}`;
			if (existsSync(source)) renameSync(source, target);
		}
	};
	return {
		levels: { default: 3 },
		export(message) {
			if (!ownsRecord(message)) return;
			if (message.type === "debug" && !debugEnabled) return;
			const line = formatMessage(message);
			if (logFile !== void 0) try {
				mkdirSync(dirname(logFile), { recursive: true });
				const record = `${line} ${message.args.map((arg) => typeof arg === "string" ? arg : safeStringify(arg)).join(" ")}\n`;
				rotateIfNeeded(Buffer.byteLength(record));
				appendFileSync(logFile, record);
			} catch {}
			console.error(line, ...message.args);
		}
	};
}
// src/locale.js
/** Resolve the surface UI locale: config first, environment second, Chinese by default. */
function resolveLocale(config) {
	if (config.locale !== void 0) return config.locale;
	const env = process.env.FEISHU_LOCALE;
	if (isLocale(env)) return env;
	return "zh-CN";
}
// src/memory-transport.js
/**
* File-channel in-memory Feishu transport — the integration-test seam.
*
* The surface normally talks to Feishu over the lark-oapi long connection.
* For integration tests (and debugging without a Feishu app), the plugin
* honors `FEISHU_TRANSPORT=memory`: this transport swaps the wire for two
* directories under `FEISHU_MEMORY_DIR` (or the surface data dir):
*
* - `inbox/` — drop `<messageId>.json` files here; each is delivered to the
*   bridge as one {@link FeishuMessage} (file removed after delivery).
* - `actions/` — drop `<actionId>.json` files here; each is delivered to the
*   bridge as one {@link CardAction} (file removed after delivery). This
*   lets an integration test drive card buttons (toggle, details, stop)
*   against the real spawned process, not just same-process.
* - `outbox/` — every send/update is recorded as `<seq>.json` in
*   {@link MemoryOutboxRecord} shape, oldest first.
*
* This keeps the whole real composition (dsh profile → agent loop →
* session/event → cards) testable end to end with only the two external
* services mocked: Feishu here, and the LLM API by a mock server.
*
* @module @dsh-feishu/dsh-feishu/memory-transport
*/
/**
* The file-channel in-memory transport.
*/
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
		this.inboxDir = join(options.dir, "inbox");
		this.actionsDir = join(options.dir, "actions");
		this.outboxDir = join(options.dir, "outbox");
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
	async createGroup(name, _memberOpenIds) {
		return { chatId: `oc_group_${name.replace(/[^a-z0-9_-]/gi, "")}` };
	}
	/** Create the directories and begin polling the inbox and actions. */
	async start() {
		mkdirSync(this.inboxDir, { recursive: true });
		mkdirSync(this.actionsDir, { recursive: true });
		mkdirSync(this.outboxDir, { recursive: true });
		for (const file of readdirSync(this.outboxDir)) {
			if (!file.endsWith(".json")) continue;
			try {
				const record = JSON.parse(readFileSync(join(this.outboxDir, file), "utf8"));
				if (Number.isSafeInteger(record?.seq) && record.seq > this.seq) this.seq = record.seq;
			} catch {}
		}
		this.timer = setInterval(() => {
			this.drainInbox();
			this.drainActions();
		}, this.pollIntervalMs);
	}
	/** Stop polling the inbox. */
	async stop() {
		if (this.timer !== null) clearInterval(this.timer);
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
		if (target === void 0) this.replyTargets.delete(chatId);
		else this.replyTargets.set(chatId, target);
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
		this.record({
			kind: "text",
			chatId,
			text
		});
	}
	/** Record a file send in the outbox (the integration-test /export seam).
	*  `content` is the raw bytes (binary-safe). */
	async sendFile(chatId, fileName, content) {
		this.record({
			kind: "file",
			chatId,
			fileName,
			content: [...content]
		});
	}
	/** Test-only path upload seam mirroring the real streaming transport. */
	async sendFilePath(chatId, fileName, path) {
		await this.sendFile(chatId, fileName, new Uint8Array(readFileSync(path)));
	}
	/** Record an image send in the outbox (the send_file tool's image path). */
	async sendImage(chatId, fileName, bytes) {
		this.record({
			kind: "image",
			chatId,
			fileName,
			content: [...bytes]
		});
	}
	/** Test-only image path upload seam. */
	async sendImagePath(chatId, fileName, path) {
		await this.sendImage(chatId, fileName, new Uint8Array(readFileSync(path)));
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
		this.record({
			kind: "reaction",
			messageId,
			action: "remove",
			reactionId
		});
	}
	/** Record a card send; the created message id is the outbox seq. */
	async sendCard(chatId, card) {
		const messageId = `mem-${++this.seq}`;
		this.record({
			kind: "card",
			chatId,
			messageId,
			card
		});
		return { messageId };
	}
	/** Record a card update in the outbox. */
	async updateCard(messageId, card) {
		this.record({
			kind: "patch",
			messageId,
			card
		});
	}
	/** Record a message recall in the outbox. */
	async deleteMessage(messageId) {
		this.record({
			kind: "delete",
			messageId
		});
	}
	/** Resolve an inbound image's bytes from the seeded attachment map. */
	async downloadImage(_messageId, key) {
		const seeded = this.seededAttachments.get(key);
		if (seeded === void 0) throw new Error(`memory transport: no seeded image for key ${key}`);
		return {
			data: seeded.data,
			mediaType: seeded.mediaType ?? "image/png"
		};
	}
	/** Stream an inbound file from the seeded attachment map. The head (first
	*  16 bytes, or the whole file when smaller) is returned separately and
	*  re-pushed into the stream, mirroring the Lark transport's shape. */
	async downloadFile(_messageId, key) {
		const seeded = this.seededAttachments.get(key);
		if (seeded === void 0) throw new Error(`memory transport: no seeded file for key ${key}`);
		const data = Buffer.from(seeded.data);
		const head = new Uint8Array(data.subarray(0, 16));
		const stream = new Readable({ read() {} });
		stream.push(head);
		stream.push(data.subarray(head.length));
		stream.push(null);
		return {
			stream,
			head
		};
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
				return JSON.parse(readFileSync(join(this.outboxDir, file), "utf8"));
			} catch {
				return;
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
			const path = join(this.inboxDir, file);
			let message;
			try {
				message = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				if (!this.shouldDropMalformed(path, this.malformedInbox)) continue;
				rmSync(path, { force: true });
				continue;
			}
			this.malformedInbox.delete(path);
			try {
				this.handler?.(message);
			} catch {} finally {
				rmSync(path, { force: true });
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
			const path = join(this.actionsDir, file);
			let action;
			try {
				action = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				if (!this.shouldDropMalformed(path, this.malformedActions)) continue;
				rmSync(path, { force: true });
				continue;
			}
			this.malformedActions.delete(path);
			try {
				this.actionHandler?.(action);
			} catch {} finally {
				rmSync(path, { force: true });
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
		if (now - firstSeen < this.malformedInputGraceMs) return false;
		seen.delete(path);
		return true;
	}
	record(record) {
		this.seq += 1;
		const target = "chatId" in record ? this.replyTargets.get(record.chatId) : void 0;
		const full = {
			...record,
			...target === void 0 ? {} : { replyTarget: target },
			seq: this.seq,
			at: Date.now()
		};
		writeFileSync(join(this.outboxDir, `${String(this.seq).padStart(6, "0")}.json`), JSON.stringify(full), "utf8");
	}
};
/** Create a file-channel memory transport. */
function createMemoryTransport(options) {
	return new MemoryTransport(options);
}
// src/proxy.js
const require = createRequire(import.meta.url);
const INVALID_PROXY_MESSAGE = "Invalid Feishu proxy URL configuration.";
const INITIALIZATION_ERROR_MESSAGE = "Feishu proxy networking initialization failed.";
/** A safe, redacted proxy validation or initialization failure. */
var ProxyConfigurationError = class extends Error {
	constructor(message = INVALID_PROXY_MESSAGE) {
		super(message);
		this.name = "ProxyConfigurationError";
	}
};
function validateProxyUrl(candidate) {
	if (typeof candidate !== "string" || candidate.trim() === "") throw new ProxyConfigurationError();
	const proxyUrl = candidate.trim();
	const schemeSeparator = proxyUrl.indexOf("://");
	const authority = schemeSeparator === -1 ? "" : proxyUrl.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
	if (authority === "" || authority.includes("@") || proxyUrl.includes("#")) throw new ProxyConfigurationError();
	let parsed;
	try {
		parsed = new URL(proxyUrl);
	} catch {
		throw new ProxyConfigurationError();
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || parsed.hostname === "" || parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") throw new ProxyConfigurationError();
	return proxyUrl;
}
/** Resolve and validate the Feishu proxy URL without exposing its contents in errors. */
function resolveFeishuProxyUrl(config = {}) {
	const candidate = config.proxyUrl ?? process.env.FEISHU_PROXY_URL ?? "";
	if (candidate === void 0 || candidate === null || String(candidate).trim() === "") return "";
	return validateProxyUrl(String(candidate));
}
function loadAxios() {
	const loaded = require("axios");
	return loaded.default ?? loaded;
}
function loadHttpsProxyAgent() {
	const loaded = require("https-proxy-agent");
	return loaded.HttpsProxyAgent ?? loaded.default ?? loaded;
}
function loadUndici() {
	return require("undici");
}
/** Create a proxy-backed fetch implementation with explicit dispatcher cleanup. */
function createDisposableProxyFetch(proxyUrl, deps = {}) {
	if (proxyUrl === void 0 || proxyUrl === null || String(proxyUrl).trim() === "") {
		const fetchImpl = deps.fetch ?? globalThis.fetch;
		if (typeof fetchImpl !== "function") throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
		return {
			fetch: (input, init) => fetchImpl(input, init),
			dispose: async () => {}
		};
	}
	const validatedProxyUrl = validateProxyUrl(proxyUrl);
	try {
		const loaded = deps.ProxyAgent === void 0 || deps.fetch === void 0 ? loadUndici() : void 0;
		const ProxyAgent = deps.ProxyAgent ?? loaded?.ProxyAgent;
		const fetchImpl = deps.fetch ?? loaded?.fetch;
		if (typeof ProxyAgent !== "function" || typeof fetchImpl !== "function") throw new TypeError("invalid Undici proxy dependency");
		const dispatcher = new ProxyAgent(validatedProxyUrl);
		let disposalPromise;
		return {
			fetch: (input, init) => fetchImpl(input, {
				...init,
				dispatcher
			}),
			dispose: () => {
				disposalPromise ??= closeProxyDispatcher(dispatcher);
				return disposalPromise;
			}
		};
	} catch {
		throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
	}
}
/** Close a proxy dispatcher gracefully, falling back to destroy when needed. */
async function closeProxyDispatcher(dispatcher) {
	if (typeof dispatcher?.close === "function") await dispatcher.close();
	else if (typeof dispatcher?.destroy === "function") await dispatcher.destroy();
}
/**
* Build the only HTTP path used for Feishu REST and WebSocket discovery.
* Initialization is fail-closed: dependency, agent, Axios, or interceptor
* failures throw a redacted error rather than returning a direct client.
*/
function createProxyNetwork(proxyUrl, deps = {}) {
	const direct = proxyUrl === void 0 || proxyUrl === null || String(proxyUrl).trim() === "";
	const validatedProxyUrl = direct ? "" : validateProxyUrl(proxyUrl);
	try {
		const axios = deps.axios ?? loadAxios();
		const HttpsProxyAgent = direct ? void 0 : deps.HttpsProxyAgent ?? loadHttpsProxyAgent();
		if (typeof axios?.create !== "function" || !direct && typeof HttpsProxyAgent !== "function") throw new TypeError("invalid proxy networking dependency");
		const agent = direct ? void 0 : new HttpsProxyAgent(validatedProxyUrl);
		const httpInstance = axios.create(direct ? { proxy: false } : {
			proxy: false,
			httpAgent: agent,
			httpsAgent: agent
		});
		httpInstance.interceptors.request.use((request) => {
			if (request.headers && !request.headers["User-Agent"]) request.headers["User-Agent"] = "dsh-feishu";
			return request;
		}, void 0, { synchronous: true });
		httpInstance.interceptors.response.use((response) => {
			if (response.config.$return_headers) return {
				data: response.data,
				headers: response.headers
			};
			return response.data;
		});
		return {
			httpInstance,
			agent
		};
	} catch {
		throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
	}
}
// src/session-map.js
/**
* Durable chat ↔ session mapping.
*
* One Feishu chat maps to one dsh session ("a chat is a session"). The map
* persists as a small JSON file through the shared atomic-write utility so a
* daemon restart can resume every chat's session, including after transient
* Windows replacement interference. Reverse lookup routes
* agent-side events (approvals, questions, streaming) back to the chat.
*
* @module @dsh-feishu/dsh-feishu/session-map
*/
/**
* @param file - path of the durable JSON mapping file.
* @param mint - session-id minter; defaults to `feishu-<random UUID>`.
* @param logger - optional logger for binding changes (debug tracing; printed
*   only when FEISHU_DEBUG=1).
*/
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
	constructor(file, mint = () => `feishu-${randomUUID()}`, logger) {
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
		if (this.loaded) return;
		this.loaded = true;
		try {
			const raw = readFileSync(this.file, "utf8");
			const parsed = JSON.parse(raw);
			if (parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3 || parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) throw new Error("unsupported or malformed session map document");
			const byChat = /* @__PURE__ */ new Map();
			const bySession = /* @__PURE__ */ new Map();
			const cwds = /* @__PURE__ */ new Map();
			const agentPresets = /* @__PURE__ */ new Map();
			const sessionHistory = /* @__PURE__ */ new Map();
			let recentWorkspacePaths = [];
			const favoriteWorkspacePaths = [];
			const pathKey = (path) => process.platform === "win32" ? path.toLowerCase() : path;
			const addRecentWorkspace = (path) => {
				const key = pathKey(path);
				recentWorkspacePaths = [path, ...recentWorkspacePaths.filter((entry) => pathKey(entry) !== key)].slice(0, 20);
			};
			for (const [chatId, sessionId] of Object.entries(parsed.entries)) {
				if (chatId === "" || typeof sessionId !== "string" || sessionId === "") throw new Error(`invalid session id for chat ${chatId}`);
				const priorChat = bySession.get(sessionId);
				if (priorChat !== void 0 && priorChat !== chatId) throw new Error(`session ${sessionId} is assigned to multiple chats`);
				byChat.set(chatId, sessionId);
				bySession.set(sessionId, chatId);
				sessionHistory.set(chatId, [sessionId]);
			}
			if (parsed.version >= 2 && parsed.cwds !== void 0) {
				for (const [chatId, cwd] of Object.entries(parsed.cwds)) if (typeof cwd === "string" && cwd !== "") cwds.set(chatId, cwd);
			}
			if (parsed.version >= 3 && parsed.sessionHistory !== void 0) for (const [chatId, sessionIds] of Object.entries(parsed.sessionHistory)) {
				if (!Array.isArray(sessionIds)) continue;
				const history = [];
				for (const sessionId of sessionIds) if (typeof sessionId === "string" && sessionId !== "" && !history.includes(sessionId)) history.push(sessionId);
				const current = byChat.get(chatId);
				if (current !== void 0 && !history.includes(current)) history.push(current);
				sessionHistory.set(chatId, history);
			}
			if (parsed.version >= 3 && parsed.agentPresets !== void 0) {
				for (const [chatId, preset] of Object.entries(parsed.agentPresets)) if (typeof preset === "string" && preset !== "") agentPresets.set(chatId, preset);
			}
			if (parsed.version >= 3 && Array.isArray(parsed.recentWorkspaces)) {
				for (const path of [...parsed.recentWorkspaces].reverse()) if (typeof path === "string" && path !== "") addRecentWorkspace(path);
			}
			if (parsed.version >= 3 && Array.isArray(parsed.favoriteWorkspaces)) {
				for (const path of parsed.favoriteWorkspaces) if (typeof path === "string" && path !== "" && !favoriteWorkspacePaths.some((entry) => pathKey(entry) === pathKey(path))) favoriteWorkspacePaths.push(path);
			}
			for (const cwd of [...cwds.values()].reverse()) if (!recentWorkspacePaths.some((entry) => pathKey(entry) === pathKey(cwd))) addRecentWorkspace(cwd);
			this.byChat = byChat;
			this.bySession = bySession;
			this.cwds = cwds;
			this.agentPresets = agentPresets;
			this.sessionHistory = sessionHistory;
			this.recentWorkspacePaths = recentWorkspacePaths;
			this.favoriteWorkspacePaths = favoriteWorkspacePaths;
			if (parsed.version < 3) {
				try {
					writeFileSync(`${this.file}.v${parsed.version}.backup`, raw, {
						encoding: "utf8",
						flag: "wx"
					});
				} catch (error) {
					if (error?.code !== "EEXIST") this.logger?.warn(`session map: legacy backup failed: ${String(error)}`);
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
		if (existing !== void 0) return existing;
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
	async setCwd(chatId, cwd, options) {
		const previous = this.cwds.get(chatId);
		if (previous !== cwd) this.logger?.debug(`session map: chat ${chatId} cwd ${previous ?? "(none)"} -> ${cwd}`);
		this.cwds.set(chatId, cwd);
		this.addRecentWorkspace(cwd);
		if (!options?.defer) await this.persist();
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
		if (this.cwds.delete(chatId)) await this.persist();
	}
	/** Persist the Agent preset used for the chat's next newly-created session. */
	async setAgentPreset(chatId, preset) {
		if (preset === "") return;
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
		if (previous !== void 0 && previous !== sessionId) this.bySession.delete(previous);
		const priorChat = this.bySession.get(sessionId);
		if (priorChat !== void 0 && priorChat !== chatId) this.byChat.delete(priorChat);
		if (previous !== sessionId) this.logger?.debug(`session map: chat ${chatId} ${previous === void 0 ? "" : `was ${previous}, `}now ${sessionId}`);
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
		if (!history.includes(sessionId)) history.push(sessionId);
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
	async remint(chatId, options) {
		const sessionId = this.mint();
		this.logger?.debug(`session map: remint chat ${chatId} -> fresh session ${sessionId}`);
		this.set(chatId, sessionId);
		if (!options?.defer) await this.persist();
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
		this.persistenceTail = write.catch(() => {});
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
/** Upper bound on cached title entries (a long-lived bot sees many sessions). */
const SESSION_TITLE_CACHE_LIMIT = 4096;
/**
* Run one query service call with a real AbortSignal and a hard timeout.
* @param run - receives the AbortSignal.
* @param ms - timeout in milliseconds; 0 disables the timeout.
* @param label - text used in the timeout error.
*/
async function withQueryTimeout(run, ms, label) {
	if (!(ms > 0)) return run(void 0);
	const controller = new AbortController();
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			const error = /* @__PURE__ */ new Error(`${label} timed out after ${ms}ms`);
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
/** Per-context cache state. WeakMap so a disposed context can be collected. */
const sessionCaches = /* @__PURE__ */ new WeakMap();
/** @param {Map<string, {title: string | undefined, at: number}>} titles */
function rememberTitle(titles, sessionId, title) {
	titles.set(sessionId, {
		title,
		at: Date.now()
	});
	while (titles.size > SESSION_TITLE_CACHE_LIMIT) {
		const oldest = titles.keys().next().value;
		if (oldest === void 0) break;
		titles.delete(oldest);
	}
}
function cacheFor(ctx) {
	let state = sessionCaches.get(ctx);
	if (state !== void 0) return state;
	state = {
		records: void 0,
		recordsAt: 0,
		recordsInflight: null,
		titles: /* @__PURE__ */ new Map(),
		titleInflight: null
	};
	sessionCaches.set(ctx, state);
	try {
		ctx.on("session/event", (session, event) => {
			if (event?.type !== "session/title") return;
			const sessionId = session?.id === void 0 ? "" : String(session.id);
			if (sessionId === "") return;
			if (typeof event.data?.title === "string" && event.data.title !== "") rememberTitle(state.titles, sessionId, event.data.title);
			else state.titles.delete(sessionId);
		});
	} catch {}
	return state;
}
/**
* Read a title from the zero-I/O Session projection cache when this host has
* one. Returns an object because "cache says there is no title" is a hit too.
* @param ctx - plugin context.
* @param record - the SessionRecord whose header is the identity witness.
* @returns `{ known: true, title }` on a projection hit, otherwise `undefined`.
*/
function readProjectedMeta(ctx, record) {
	const projections = ctx.get("sessionProjections");
	if (projections === void 0 || typeof projections.getProjectionsFromCache !== "function") return void 0;
	try {
		const snapshot = projections.getProjectionsFromCache(record.header, ["title", "sessionListMetadata"]);
		if (snapshot === void 0 || snapshot.values === void 0) return void 0;
		const values = snapshot.values;
		const hasTitle = Object.prototype.hasOwnProperty.call(values, "title");
		const value = values.title;
		const meta = values.sessionListMetadata;
		const lastPromptAt = typeof meta?.lastPromptAt === "number" && meta.lastPromptAt > 0 ? meta.lastPromptAt : void 0;
		if (!hasTitle && lastPromptAt === void 0) return void 0;
		return {
			known: hasTitle,
			title: hasTitle && typeof value === "string" ? value : void 0,
			...lastPromptAt !== void 0 ? { lastActivityAt: lastPromptAt } : {}
		};
	} catch {
		return;
	}
}
async function listRawRecords(ctx, state, timeoutMs) {
	const sessionQuery = ctx.get("sessionQuery");
	if (sessionQuery === void 0) return void 0;
	const now = Date.now();
	if (state.records !== void 0 && now - state.recordsAt < 1500) return state.records;
	if (state.recordsInflight !== null) return state.recordsInflight;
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
/**
* List lightweight sessions and read titles only for the requested visible scope.
* @param ctx - plugin context carrying the optional sessionQuery service.
* @param options - visibility bounds and whether folded titles are required.
* @returns scoped rows, or undefined when the query service is unavailable.
*/
async function listSessions(ctx, options = {}) {
	const sessionQuery = ctx.get("sessionQuery");
	if (sessionQuery === void 0) {
		ctx.logger.warn("[feishu] sessionQuery service unavailable; /sessions is degraded");
		return;
	}
	const state = cacheFor(ctx);
	const timeoutMs = options.timeoutMs ?? 1e4;
	const records = await listRawRecords(ctx, state, timeoutMs);
	if (records === void 0) return void 0;
	const rows = records.map((record) => ({
		sessionId: String(record.header.id),
		title: void 0,
		cwd: record.header.cwd,
		createdAt: record.header.createdAt,
		lastActivityAt: record.header.createdAt,
		live: record.live,
		persisted: record.persisted,
		...record.header.origin === void 0 ? {} : { origin: record.header.origin }
	}));
	const scoped = options.scope === void 0 ? rows : filterSessionRowsByScope(rows, options.scope, {
		chatSessionIds: options.chatSessionIds ?? [],
		currentCwd: options.currentCwd
	});
	if (scoped.length === 0) return scoped;
	if (options.includeTitles === false) {
		if (options.includeCachedTitles === true) {
			const byId = new Map(records.map((record) => [String(record.header.id), record]));
			const now = Date.now();
			for (const row of scoped) {
				const record = byId.get(row.sessionId);
				const projected = record === void 0 ? void 0 : readProjectedMeta(ctx, record);
				if (projected?.lastActivityAt !== void 0) row.lastActivityAt = projected.lastActivityAt;
				const cached = state.titles.get(row.sessionId);
				if (cached !== void 0 && now - cached.at < 6e4) {
					if (cached.title !== void 0) row.title = cached.title;
					continue;
				}
				if (projected?.known === true) {
					row.title = projected.title;
					rememberTitle(state.titles, row.sessionId, projected.title);
				}
			}
		}
		return scoped;
	}
	const byId = new Map(records.map((record) => [String(record.header.id), record]));
	const now = Date.now();
	const titles = /* @__PURE__ */ new Map();
	const unresolved = [];
	for (const row of scoped) {
		const record = byId.get(row.sessionId);
		const projected = record === void 0 ? void 0 : readProjectedMeta(ctx, record);
		if (projected?.lastActivityAt !== void 0) row.lastActivityAt = projected.lastActivityAt;
		const cached = state.titles.get(row.sessionId);
		if (cached !== void 0 && now - cached.at < 6e4) {
			if (cached.title !== void 0) titles.set(row.sessionId, cached.title);
			continue;
		}
		if (projected?.known === true) {
			if (projected.title !== void 0) titles.set(row.sessionId, projected.title);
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
			if (!Array.isArray(observations)) observations = [];
			for (const observation of observations) {
				if (observation.status !== "fulfilled") continue;
				const title = observation.value?.title?.title;
				if (typeof title === "string" && title !== "") {
					titles.set(String(observation.sessionId), title);
					rememberTitle(state.titles, String(observation.sessionId), title);
				}
			}
			for (const sessionId of unresolved) if (!titles.has(sessionId) && !state.titles.has(sessionId)) rememberTitle(state.titles, sessionId, void 0);
		})();
		try {
			await state.titleInflight;
		} finally {
			state.titleInflight = null;
		}
	}
	let result = scoped.map((row) => ({
		...row,
		title: titles.get(row.sessionId)
	}));
	const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
	if (query !== "") result = result.filter((row) => row.sessionId.toLowerCase().includes(query) || (row.title ?? "").toLowerCase().includes(query) || (row.cwd ?? "").toLowerCase().includes(query));
	result.sort((left, right) => (right.lastActivityAt ?? right.createdAt ?? 0) - (left.lastActivityAt ?? left.createdAt ?? 0));
	return result;
}
// src/surface-state.js
/** Atomic durable state for Feishu-only queues and delivery bookkeeping. */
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
			const parsed = JSON.parse(readFileSync(this.file, "utf8"));
			if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) throw new Error("unsupported or malformed state document");
			return parsed;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return void 0;
			this.writable = false;
			this.logger?.error(`surface state load failed; preserving ${this.file} without overwriting it: ${String(error)}`);
			return;
		}
	}
	/**
	* Queue one complete state snapshot for atomic replacement.
	* @returns a promise settled after the write or its logged failure.
	*/
	persist(state) {
		if (!this.writable) return Promise.resolve();
		const content = JSON.stringify({
			version: 1,
			...state
		}, null, 2);
		const reported = this.persistenceTail.then(() => writeFileAtomic(this.file, content, {
			mode: 384,
			dirMode: 448
		})).catch((error) => {
			this.logger?.error(`surface state persist failed: ${String(error)}`);
		});
		this.persistenceTail = reported;
		return reported;
	}
};
// src/rich-text.js
/**
* Feishu rich-text (`post`) message serialization.
*
* A Feishu `post` message's `content` is a 2-D JSON array of inline element
* groups: each outer element is a paragraph, the inner elements are ordered
* and may mix text and attachments (`img` / `media` / `file`). The ORDER is
* information — "look at the picture, then read this" differs from the
* reverse — so the surface must not flatten it into text + a loose
* attachment list.
*
* This module serializes the element array into a linearized markdown-ish
* string with inline `<image N>` / `<video N>` / `<file N>` placeholders,
* plus an ordered attachment list whose indexes match the placeholders. The
* official client-authored `md` field is preferred when present (it already
* carries formatting and `![img](image_key)` tokens); the element array is
* the fallback.
*
* @module @dsh-feishu/dsh-feishu/rich-text
*/
/** Map an element's text styles to markdown-ish markers. */
function styledText(text, style) {
	let out = text;
	if (style?.includes("bold")) out = `**${out}**`;
	if (style?.includes("italic")) out = `*${out}*`;
	if (style?.includes("lineThrough")) out = `~~${out}~~`;
	if (style?.includes("underline")) out = `<u>${out}</u>`;
	return out;
}
/** Serialize one inline element to its text fragment; `img`/`media`/`file`
*  become placeholders and push an attachment. Returns the fragment, or ''
*  when the element is skipped (unknown tag — forward-compat). */
function serializeElement(element, attachments) {
	if (element === null || typeof element !== "object") return "";
	switch (element.tag) {
		case "text": return styledText(element.text ?? "", element.style);
		case "a": {
			const label = element.text ?? element.href ?? "";
			return element.href === void 0 || element.href === "" ? label : `[${label}](${element.href})`;
		}
		case "at": {
			const name = element.user_name ?? element.user_id ?? "";
			return name === "" ? "@" : `@${name}`;
		}
		case "code_block": return `\`\`\`${element.language ?? ""}\n${element.text ?? ""}\n\`\`\``;
		case "hr": return "---";
		case "emotion": return element.emoji_type ?? "";
		case "img": {
			const key = element.image_key;
			if (typeof key !== "string" || key === "") return "";
			attachments.push({
				kind: "image",
				key
			});
			return `<image ${attachments.length}>`;
		}
		case "media": {
			const key = element.file_key;
			if (typeof key !== "string" || key === "") return "";
			const name = element.file_name;
			attachments.push({
				kind: "file",
				key,
				...typeof name === "string" && name !== "" ? { name } : {}
			});
			return `<video ${attachments.length}>`;
		}
		case "file": {
			const key = element.file_key;
			if (typeof key !== "string" || key === "") return "";
			const name = element.file_name;
			attachments.push({
				kind: "file",
				key,
				...typeof name === "string" && name !== "" ? { name } : {}
			});
			return `<file ${attachments.length}>`;
		}
		default: return "";
	}
}
/** Rewrite markdown image tokens in the client-authored `md` source to
*  `<image N>` / `<video N>` placeholders (the `md` field references
*  `image_key` values; the placeholder numbering must match the attachment
*  list built from those same keys). Returns the rewritten text and the
*  ordered attachment list. */
function serializeMarkdown(md, keys) {
	const attachments = [];
	const byKey = new Map(keys.map((entry, index) => [entry.key, index]));
	return {
		text: md.replace(/!\[(img|video|file)\]\(([^)]+)\)/g, (match, kind, rawKey) => {
			const key = String(rawKey).trim();
			const index = byKey.get(key);
			if (index === void 0) return match;
			const entry = keys[index];
			if (entry === void 0) return match;
			if (attachments.length === 0) for (const k of keys) if (k.kind === "image") attachments.push({
				kind: "image",
				key: k.key
			});
			else attachments.push({
				kind: "file",
				key: k.key
			});
			return `<${entry.placeholder} ${index + 1}>`;
		}),
		attachments
	};
}
/** Feishu may wrap a post body in a locale key (`zh_cn`, `en_us`, ...).
*  Accept both the direct event shape and the localized shape used by some
*  clients, choosing the first usable localized body deterministically. */
function postBody(parsed) {
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return void 0;
	if (Array.isArray(parsed.content) || typeof parsed.md === "string") return parsed;
	const usable = (candidate) => candidate !== null && typeof candidate === "object" && !Array.isArray(candidate) && (Array.isArray(candidate.content) || typeof candidate.md === "string" || typeof candidate.title === "string");
	for (const locale of [
		"zh_cn",
		"en_us",
		"ja_jp"
	]) {
		const candidate = parsed[locale];
		if (usable(candidate)) return candidate;
	}
	for (const candidate of Object.values(parsed)) if (usable(candidate)) return candidate;
}
/** Preserve a rich post's title as agent-visible text. */
function withTitle(text, title) {
	const heading = typeof title === "string" ? title.trim() : "";
	if (heading === "") return text;
	return text.trim() === "" ? heading : `${heading}\n${text}`;
}
/**
* Serialize a Feishu `post` message's content into ordered rich text +
* attachments. The `md` field (client-authored markdown) is preferred when
* present; otherwise the element array is serialized with the same
* placeholder mapping. The returned text is never empty when usable content
* exists.
* @param content - the raw `post` message content JSON string.
* @returns the serialized text + ordered attachments, or `undefined` when
*   the content is not parseable or carries no usable content.
*/
function serializePost(content) {
	let raw;
	try {
		raw = JSON.parse(content);
	} catch {
		return;
	}
	const parsed = postBody(raw);
	if (parsed === void 0) return void 0;
	const md = parsed.md;
	if (typeof md === "string" && md.trim() !== "") {
		const keys = [];
		for (const group of Array.isArray(parsed.content) ? parsed.content : []) {
			if (!Array.isArray(group)) continue;
			for (const element of group) if (element.tag === "img" && typeof element.image_key === "string" && element.image_key !== "") keys.push({
				key: element.image_key,
				kind: "image",
				placeholder: "image"
			});
			else if ((element.tag === "media" || element.tag === "file") && typeof element.file_key === "string" && element.file_key !== "") keys.push({
				key: element.file_key,
				kind: "file",
				placeholder: element.tag === "media" ? "video" : "file"
			});
		}
		if (keys.length > 0) {
			const { text, attachments } = serializeMarkdown(md, keys);
			if (attachments.length > 0) return {
				text: withTitle(text, parsed.title),
				attachments
			};
		}
		return {
			text: withTitle(md, parsed.title),
			attachments: []
		};
	}
	const attachments = [];
	const text = withTitle((Array.isArray(parsed.content) ? parsed.content : []).filter((group) => Array.isArray(group)).map((group) => group.map((element) => serializeElement(element, attachments)).join("")).join("\n").trim(), parsed.title);
	if (text === "" && attachments.length === 0) return void 0;
	return {
		text,
		attachments
	};
}
// src/transport.js
/**
* Feishu (Lark) transport over the official `@larksuiteoapi/node-sdk`.
*
* Two connections share the app credentials:
* - a `WSClient` long connection (outbound only — no public endpoint, no
*   public IP needed on the host) that delivers `im.message.receive_v1`
*   events and, later, card action callbacks; and
* - a `Client` used for outbound API calls (`message.create` /
*   `message.patch`).
*
* The SDK resolves `{code, msg, data}` responses without throwing on
* business errors, so every call asserts `code === 0` and throws a
* {@link FeishuApiError} otherwise.
*
* @module @dsh-feishu/dsh-feishu/transport
*/
/** A failed Feishu API call (non-zero `code`). */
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
/** Strip `<at …>name</at>` mention placeholders from Feishu text content. */
const MENTION_PATTERN = /<at[^>]*>.*?<\/at>/g;
/** Message types the surface understands; everything else is ignored.
*  Feishu uses `media` for video messages. `video` is retained as a
*  compatibility alias for older/test transports. */
const SUPPORTED_MESSAGE_TYPES = /* @__PURE__ */ new Set([
	"text",
	"image",
	"file",
	"post",
	"media",
	"video",
	"audio"
]);
/**
* Feishu `message_type` values the platform defines but this surface does
* NOT handle. Instead of silently dropping them (a user sending a folder or
* sticker would get zero feedback), they normalize into a message carrying
* `unsupportedType` so the bridge can reply with a loud notice. Unknown
* types (not in this set either) stay ignored — no invented feedback.
*/
const KNOWN_UNSUPPORTED_MESSAGE_TYPES = /* @__PURE__ */ new Set([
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
/** Parse an image/file message's content JSON into its attachment, or
*  `undefined` when the content is malformed. */
function parseAttachment(content, messageType) {
	try {
		const parsed = JSON.parse(content);
		if (messageType === "image") {
			const key = parsed.image_key;
			if (typeof key === "string" && key !== "") return {
				kind: "image",
				key
			};
			return;
		}
		const key = parsed.file_key;
		if (typeof key === "string" && key !== "") {
			const name = parsed.file_name;
			return {
				kind: "file",
				key,
				...typeof name === "string" && name !== "" ? { name } : {}
			};
		}
		return;
	} catch {
		return;
	}
}
/**
* Normalize a raw Feishu `im.message.receive_v1` payload into a surface
* message, or `undefined` when the message is not a supported type.
* Pure function — unit-testable without any SDK connection.
* @param data - the raw event payload.
* @returns the normalized message, or `undefined` to ignore.
*/
function normalizeMessageEvent(data) {
	const message = data.message;
	if (!SUPPORTED_MESSAGE_TYPES.has(message.message_type)) {
		if (KNOWN_UNSUPPORTED_MESSAGE_TYPES.has(message.message_type)) return {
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
		return;
	}
	const senderOpenId = data.sender?.sender_id?.open_id ?? "";
	let text = "";
	let attachments = [];
	if (message.message_type === "text") {
		try {
			text = JSON.parse(message.content).text ?? "";
		} catch {
			return;
		}
		text = text.replace(MENTION_PATTERN, " ").replace(/\s+/g, " ").trim();
	} else if (message.message_type === "post") {
		const serialized = serializePost(message.content);
		if (serialized === void 0) return;
		text = serialized.text;
		attachments = [...serialized.attachments];
	} else {
		const attachment = parseAttachment(message.content, message.message_type);
		if (attachment === void 0) return void 0;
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
			if (typeof key !== "string" || key === "") return [];
			const openId = mention.id?.open_id;
			const name = mention.name;
			return [{
				key,
				...typeof openId === "string" && openId !== "" ? { openId } : {},
				...typeof name === "string" && name !== "" ? { name } : {}
			}];
		}),
		...message.root_id === void 0 ? {} : { rootId: message.root_id },
		...message.thread_id === void 0 ? {} : { threadId: message.thread_id },
		...message.parent_id === void 0 ? {} : { replyToMessageId: message.parent_id },
		createdAt: Number(message.create_time) || Date.now()
	};
}
/**
* Parse the bot's own open id out of a `bot/v3/info` response. The current
* API nests it under `bot.open_id`; the legacy shape put it under
* `data.open_id`. Reading only one of the two silently disables the group
* mention gate (every @-mention looks like a plain message). Pure function —
* unit-testable without any SDK connection.
* @param response - the parsed `bot/v3/info` body (code must already be 0).
* @returns the bot's open id, or `undefined` when the body carries none.
*/
function parseBotOpenId(response) {
	const body = response;
	const openId = body.bot?.open_id ?? body.data?.open_id;
	return openId !== void 0 && openId !== "" ? openId : void 0;
}
/**
* Normalize a raw `card.action.trigger` payload into a surface action, or
* `undefined` when no actionable payload is present. Message/chat ids may be
* nested under `context` (current v2 shape) or at the root (fallback).
* Pure function — unit-testable without any SDK connection.
* @param data - the raw card callback payload.
* @returns the normalized action, or `undefined` to ignore.
*/
function normalizeCardAction(data) {
	const messageId = data.context?.open_message_id ?? data.open_message_id;
	const chatId = data.context?.open_chat_id ?? data.open_chat_id;
	const operatorOpenId = data.operator?.open_id ?? "";
	const value = data.action?.value;
	if (messageId === void 0 || chatId === void 0 || typeof value !== "object" || value === null) return;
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
/**
* The Feishu transport: long-connection receive + API send/update.
*/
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
		this.client = new Client({
			appId,
			appSecret,
			httpInstance
		});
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
		if (this.running) return;
		this.running = true;
		const generation = ++this.lifecycleGeneration;
		if (!this.dispatcherRegistered) {
			this.dispatcher.register({
				"im.message.receive_v1": (data) => {
					const message = normalizeMessageEvent(data);
					if (message !== void 0) this.handler?.(message);
				},
				"card.action.trigger": (data) => {
					const action = normalizeCardAction(data);
					if (action !== void 0) this.actionHandler?.(action);
					return {};
				}
			});
			this.dispatcherRegistered = true;
		}
		await this.resolveBotOpenId().catch((error) => {
			this.logger?.warn(`bot open id resolution failed: ${String(error)}`);
		});
		if (!this.running || generation !== this.lifecycleGeneration) return;
		await this.ws.start({ eventDispatcher: this.dispatcher });
		if (!this.running || generation !== this.lifecycleGeneration) this.ws.close({ force: true });
	}
	/**
	* Create a group chat via `im.v1.chat.create`; the given members are
	* invited at creation time and the FIRST member (the requesting user from
	* `/group`) becomes the group owner, so the bot is not the owner.
	* @param name - the group name.
	* @param memberOpenIds - members to invite (open ids).
	* @returns the new chat id.
	*/
	async createGroup(name, memberOpenIds) {
		const response = await this.client.im.v1.chat.create({
			data: {
				name,
				user_id_list: [...memberOpenIds],
				...memberOpenIds.length > 0 ? { owner_id: memberOpenIds[0] } : {}
			},
			params: { user_id_type: "open_id" }
		});
		this.assertOk(response, "im.v1.chat.create");
		const chatId = response.data?.chat_id;
		if (chatId === void 0) throw new FeishuApiError("im.v1.chat.create", -1, "response carried no chat_id");
		return { chatId };
	}
	/** Fetch and cache the bot's own open id (`bot/v3/info`). */
	async resolveBotOpenId() {
		const response = await this.client.request({
			method: "GET",
			url: "/open-apis/bot/v3/info"
		});
		const code = response?.code ?? -1;
		if (code !== 0) throw new FeishuApiError("bot.v3.info", code, response?.msg ?? "unknown error");
		const openId = parseBotOpenId(response);
		if (openId !== void 0) {
			this.botOpenIdValue = openId;
			this.logger?.debug(`bot open id resolved: ${openId}`);
		} else this.logger?.warn("bot/v3/info succeeded but carried no bot open id — group mention detection is disabled");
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
		if (cached !== void 0 && Date.now() - cached.at < 3e5) return cached.stats;
		try {
			const response = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
			if ((response.code ?? -1) !== 0) return void 0;
			const userCount = Number(response.data?.user_count);
			const botCount = Number(response.data?.bot_count);
			if (!Number.isFinite(userCount) || !Number.isFinite(botCount)) return void 0;
			const stats = {
				userCount,
				botCount
			};
			this.statsCache.set(chatId, {
				stats,
				at: Date.now()
			});
			return stats;
		} catch {
			return;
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
		if (wasRunning) this.ws.close({ force: true });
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
		if (target === void 0) this.replyTargets.delete(chatId);
		else this.replyTargets.set(chatId, target);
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
		const uploaded = await this.client.im.v1.file.create({ data: {
			file_type: "stream",
			file_name: fileName,
			file
		} });
		const fileKey = uploaded === null ? void 0 : uploaded.file_key;
		if (fileKey === void 0) throw new FeishuApiError("im.v1.file.create", -1, "response carried no file_key");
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
		const uploaded = await this.client.im.v1.image.create({ data: {
			image_type: "message",
			image
		} });
		const imageKey = uploaded === null ? void 0 : uploaded.image_key;
		if (imageKey === void 0) throw new FeishuApiError("im.v1.image.create", -1, "response carried no image_key");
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
		const response = await this.client.im.v1.messageReaction.delete({ path: {
			message_id: messageId,
			reaction_id: reactionId
		} });
		this.assertOk(response, "im.v1.message.reaction.delete");
	}
	/** Send an interactive card; resolves with the created message id. */
	async sendCard(chatId, card) {
		const messageId = (await this.createMessage(chatId, "interactive", JSON.stringify(card))).data?.message_id;
		if (messageId === void 0) throw new FeishuApiError("im.v1.message.create", -1, "response carried no message_id");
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
		return {
			data: await this.downloadMessageResource(messageId, key),
			mediaType: "image/png"
		};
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
		if (stream === void 0) throw new FeishuApiError("im.v1.messageResource.get (file)", -1, "response carried no resource bytes");
		if ((response?.headers?.["content-type"] ?? "").includes("application/json")) {
			const text = await collectStream(stream);
			const envelope = JSON.parse(text);
			const code = envelope?.code ?? -1;
			if (code !== 0) throw new FeishuApiError("im.v1.messageResource.get (file)", code, envelope?.msg ?? "unknown error");
		}
		const { stream: relay, head } = await relayHead(stream, 16);
		return {
			stream: relay,
			head
		};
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
		if (bytes === void 0 || bytes.byteLength === 0) throw new FeishuApiError("im.v1.messageResource.get (image)", -1, "response carried no resource bytes");
		if ((response?.headers?.["content-type"] ?? "").includes("application/json")) {
			const envelope = JSON.parse(new TextDecoder().decode(bytes));
			const code = envelope?.code ?? -1;
			if (code !== 0) throw new FeishuApiError("im.v1.messageResource.get (image)", code, envelope?.msg ?? "unknown error");
		}
		return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	}
	/** Create a message in a chat; assert the API succeeded. */
	async createMessage(chatId, msgType, content) {
		const replyTarget = this.replyTargets.get(chatId);
		if (replyTarget !== void 0) {
			const response = await this.client.im.v1.message.reply({
				data: {
					msg_type: msgType,
					content,
					reply_in_thread: replyTarget.replyInThread
				},
				path: { message_id: replyTarget.messageId }
			});
			this.assertOk(response, "im.v1.message.reply");
			return response;
		}
		const response = await this.client.im.v1.message.create({
			data: {
				receive_id: chatId,
				msg_type: msgType,
				content
			},
			params: { receive_id_type: "chat_id" }
		});
		this.assertOk(response, "im.v1.message.create");
		return response;
	}
	assertOk(response, operation) {
		const code = response.code ?? -1;
		if (code !== 0) throw new FeishuApiError(operation, code, response.msg ?? "unknown error");
	}
};
/** Create a transport for the given credentials and resolved proxy URL. */
function createLarkTransport(credentials, logger, proxyUrl) {
	return new LarkTransport({
		credentials,
		...logger === void 0 ? {} : { logger },
		proxyUrl
	});
}
/**
* Peek the first `size` bytes of a stream and relay the FULL body through a
* `PassThrough`, so the caller can sniff the head and still consume every
* byte downstream.
*
* Why not unshift? A source that ends right after one chunk (`Readable.from`
* with a single element, as tests seed) becomes `readableEnded` once drained,
* and `unshift` on an ended stream silently drops the data. A relay keeps the
* head as a copy while the pass-through delivers the body independently of
* the source's lifecycle.
*
* Resolves with fewer than `size` head bytes if the source ends first.
*/
async function relayHead(stream, size) {
	const relay = new PassThrough();
	const headChunks = [];
	let headTotal = 0;
	let resolveHead;
	const headReady = new Promise((resolve) => {
		resolveHead = resolve;
	});
	stream.on("data", (chunk) => {
		if (headTotal < size) {
			const want = size - headTotal;
			headChunks.push(chunk.length > want ? chunk.subarray(0, want) : chunk);
			headTotal += Math.min(chunk.length, want);
			if (headTotal >= size) resolveHead();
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
	if (size <= 0) resolveHead();
	await headReady;
	return {
		stream: relay,
		head: new Uint8Array(Buffer.concat(headChunks))
	};
}
/** Concatenate byte chunks into one Uint8Array. */
function concatBytes(chunks) {
	let length = 0;
	for (const chunk of chunks) length += chunk.length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}
/** Collect an entire stream's bytes as a UTF-8 string (error envelopes only). */
async function collectStream(stream) {
	const chunks = [];
	for await (const chunk of stream) chunks.push(chunk);
	return new TextDecoder().decode(concatBytes(chunks));
}
// src/plugin.js
/**
* @module @deepseek-ai/dsh-feishu-surface/plugin
*
* Feishu (Lark) as a native DeepSeek Harness (dsh) surface: a Feishu chat
* maps to a dsh session, the chat bot is the agent's avatar, with streaming
* cards and slash commands.
*
* Core identity: DSH-native — born for dsh, not bridged to it. The surface
* drives the dsh agent/session layer in-process; the agent never does
* anything to be seen.
*
* Iteration 1: the private-chat loop — inbound messages create a per-chat
* session, stream back as one live card per turn, and deliver the final
* answer as a fresh message. Slash commands, group-chat mention routing,
* approvals, and questions land in later iterations.
*/
/** Stable cordis plugin name (also the bundle row id in cordis.patch.yml). */
const name$1 = "feishu";
/** Validated plugin configuration (schemastery schema). */
const Config$1 = z.object({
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
	groupMentionMode: z.union([
		z.const("always"),
		z.const("never"),
		z.const("ambient"),
		z.const("topic")
	]).required(false),
	allowedChats: z.array(z.string()).required(false),
	allowedUsers: z.array(z.string()).required(false),
	allowAll: z.boolean().required(false),
	allowLogExport: z.boolean().required(false),
	logMaxBytes: z.natural().min(1024).required(false),
	logMaxFiles: z.natural().min(1).required(false),
	maxQueuedTurns: z.natural().min(1).required(false),
	maxPendingAttachments: z.natural().min(1).required(false),
	unknownCommand: z.union([z.const("error"), z.const("passthrough")]).required(false),
	repoRoots: z.array(z.string()).required(false),
	requireWorkingDir: z.boolean().required(false),
	sessionVisibility: z.union([
		z.const("all"),
		z.const("workspace"),
		z.const("chat")
	]).required(false),
	locale: z.union([z.const("en-US"), z.const("zh-CN")]).required(false),
	reactions: z.object({
		received: z.string().required(false),
		done: z.string().required(false),
		error: z.string().required(false),
		stopped: z.string().required(false)
	}).required(false)
});
/**
* Resolve credentials from config first, then the environment.
* @param config - validated plugin config.
* @returns resolved credentials, or `undefined` when either value is absent.
*/
function resolveCredentials(config) {
	const appId = config.appId ?? process.env.FEISHU_APP_ID;
	const appSecret = config.appSecret ?? process.env.FEISHU_APP_SECRET;
	if (appId === void 0 || appSecret === void 0) return void 0;
	return {
		appId,
		appSecret
	};
}
/** The dsh home directory (`$DSH_HOME` or `~/.dsh`). */
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}
/** Default directory for durable surface state. */
function defaultDataDir() {
	return join(dshHome(), "feishu");
}
/** Resolve the user allowlist: config first, then the `FEISHU_ALLOWED_USERS`
* environment variable (comma-separated open ids). An empty result means no
* user allowlist; with no chat allowlist either, inbound access is denied by
* default (see resolveAllowAll). */
function resolveAllowedUsers(config) {
	if (config.allowedUsers !== void 0 && config.allowedUsers.length > 0) return config.allowedUsers;
	const env = process.env.FEISHU_ALLOWED_USERS;
	if (env === void 0 || env.trim() === "") return void 0;
	return env.split(",").map((id) => id.trim()).filter((id) => id !== "");
}
/** Resolve the chat allowlist: config first, then `FEISHU_ALLOWED_CHATS`
* (comma-separated chat ids). Empty means no chat allowlist; with no user
* allowlist either, inbound access is denied by default. */
function resolveAllowedChats(config) {
	if (config.allowedChats !== void 0 && config.allowedChats.length > 0) return config.allowedChats;
	const env = process.env.FEISHU_ALLOWED_CHATS;
	if (env === void 0 || env.trim() === "") return void 0;
	return env.split(",").map((id) => id.trim()).filter((id) => id !== "");
}
/** Resolve the explicit all-access opt-in: config first, then the
*  `FEISHU_ALLOW_ALL` environment variable (1/true). Default false: with no
*  allowlist configured, all inbound messages and card actions are denied. */
function resolveAllowAll(config) {
	if (config.allowAll === true) return true;
	const env = process.env.FEISHU_ALLOW_ALL;
	if (env === void 0) return false;
	const value = env.trim().toLowerCase();
	return value === "1" || value === "true";
}
/** Resolve the group mention mode: config first, then
*  `FEISHU_GROUP_MENTION_MODE` (always | never | ambient | topic). */
function resolveGroupMentionMode(config) {
	if (config.groupMentionMode !== void 0) return config.groupMentionMode;
	const env = process.env.FEISHU_GROUP_MENTION_MODE;
	if (env === "always" || env === "never" || env === "ambient" || env === "topic") return env;
}
/** Resolve the unknown-slash policy: config first, then
*  `FEISHU_UNKNOWN_COMMAND` (error | passthrough). */
function resolveUnknownCommand(config) {
	if (config.unknownCommand !== void 0) return config.unknownCommand;
	const env = process.env.FEISHU_UNKNOWN_COMMAND;
	if (env === "error" || env === "passthrough") return env;
}
/** The default transport factory picks this up; see below. */
function defaultTransportFactory(dataDir) {
	if (process.env.FEISHU_TRANSPORT === "memory") {
		const dir = process.env.FEISHU_MEMORY_DIR ?? join(dataDir, "memory");
		const mockStats = parseMockChatStats();
		return (_credentials, _logger) => createMemoryTransport({
			dir,
			...process.env.FEISHU_MOCK_BOT_OPEN_ID !== void 0 ? { botOpenId: process.env.FEISHU_MOCK_BOT_OPEN_ID } : {},
			...mockStats !== void 0 ? { chatStats: mockStats } : {},
			...process.env.FEISHU_MEMORY_ATTACHMENTS !== void 0 ? { attachments: loadMemoryAttachments(process.env.FEISHU_MEMORY_ATTACHMENTS) } : {}
		});
	}
	return (credentials, logger, proxyUrl) => createLarkTransport(credentials, logger, proxyUrl);
}
/** Load seeded inbound-attachment bytes from a directory (`<key>.bin` +
*  optional `<key>.mediaType`). The test-only seam that lets the memory
*  transport serve `downloadImage`/`downloadFile` without Feishu. */
function loadMemoryAttachments(dir) {
	const map = /* @__PURE__ */ new Map();
	let files;
	try {
		files = readdirSync(dir);
	} catch {
		return map;
	}
	for (const file of files) {
		if (!file.endsWith(".bin")) continue;
		const key = file.slice(0, -4);
		const data = new Uint8Array(readFileSync(join(dir, file)));
		let mediaType;
		try {
			mediaType = readFileSync(join(dir, `${key}.mediaType`), "utf8").trim();
		} catch {}
		map.set(key, mediaType === void 0 ? { data } : {
			data,
			mediaType
		});
	}
	return map;
}
/** Parse `FEISHU_MOCK_CHAT_STATS` ('<users>u,<bots>b' — a test-only seam) into
*  the member counts the memory transport serves for every chat. `undefined`
*  when the variable is absent or malformed (no relaxation applied). */
function parseMockChatStats() {
	const env = process.env.FEISHU_MOCK_CHAT_STATS;
	if (env === void 0) return void 0;
	const users = /(\d+)u/.exec(env)?.[1];
	const bots = /(\d+)b/.exec(env)?.[1];
	if (users === void 0 || bots === void 0) return void 0;
	return {
		userCount: Number(users),
		botCount: Number(bots)
	};
}
/**
* Mount the Feishu surface; an unconfigured installation retains a locale-bound setup diagnostic.
* @param ctx - plugin context carrying optional DSH services and launcher readiness.
* @param config - validated plugin config.
* @param deps - injectable dependencies (tests swap the transport).
* @returns a promise settled after durable state is loaded; setup hints follow launcher readiness when supplied.
*/
async function apply$1(ctx, config, deps = {}) {
	ctx.logger.exporter(consoleExporter(logFilePath(config.dataDir ?? defaultDataDir()), {
		loggerName: name$1,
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
		const logSetupHint = () => logger.debug("[feishu] starting in not-configured mode: set FEISHU_APP_ID / FEISHU_APP_SECRET or the appId/appSecret config keys");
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
	const sessionMap = new SessionMap(join(dataDir, "session-map.json"), void 0, logger);
	await sessionMap.load();
	const surfaceState = new SurfaceStateStore(join(dataDir, "surface-state.json"), logger);
	logger.debug(`[feishu] dataDir=${dataDir}`);
	const allowedUsers = resolveAllowedUsers(config);
	const allowedChats = resolveAllowedChats(config);
	const allowAll = resolveAllowAll(config);
	const groupMentionMode = resolveGroupMentionMode(config);
	const unknownCommand = resolveUnknownCommand(config);
	const hasAllowlist = (allowedUsers?.length ?? 0) > 0 || (allowedChats?.length ?? 0) > 0;
	if (allowAll) logger.warn("[feishu] allowAll=true: any Feishu user/chat that can reach this bot may drive this DSH host; configure allowedUsers/allowedChats instead when possible");
	else if (!hasAllowlist) logger.warn("[feishu] default deny: no allowedUsers/allowedChats configured; every inbound message and card action is ignored until an allowlist is set or allowAll: true");
	logger.debug(`[feishu] access: allowAll=${allowAll} allowedChats=${allowedChats !== void 0 && allowedChats.length > 0 ? allowedChats.join(",") : "(none)"} allowedUsers=${allowedUsers !== void 0 && allowedUsers.length > 0 ? allowedUsers.length : "(none)"} groupMentionMode=${groupMentionMode ?? "always"} unknownCommand=${unknownCommand ?? "reply"}`);
	const transport = (deps.createTransport ?? defaultTransportFactory(dataDir))(credentials, logger, proxyUrl);
	const bridge = new Bridge({
		transport,
		sessionMap,
		agentStore: {
			get: (sessionId) => ctx.get("agents")?.get(sessionId),
			presetFor: (sessionId) => storedAgentPreset(ctx, sessionId, logger),
			resume: async (sessionId) => {
				const agents = ctx.get("agents");
				if (agents === void 0) throw new Error("agents service unavailable; cannot resume a session");
				const resolved = resolveAgentOptions(ctx, config);
				const composition = await resolveAgentComposition(ctx, await storedAgentPreset(ctx, sessionId, logger) ?? config.agentPreset);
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
				if (agents === void 0) throw new Error("agents service unavailable; cannot create a session");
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
				if (registry !== void 0) try {
					await (await registry.create(cwd, basename(cwd))).attachSession(sessionId);
				} catch (error) {
					logger.warn(`[feishu] attach session ${String(sessionId)} to workspace failed: ${String(error)}`);
				}
				return agent;
			}
		},
		onSessionEvent: (listener) => ctx.on("session/event", (session, event) => {
			listener(session.id, event);
		}),
		onAssistantStream: (listener) => ctx.on("agent/assistant-stream", (payload) => {
			listener(payload.agent.session.id, payload.frame);
		}),
		cards: new StreamingCardManager(transport, {
			throttleMs: config.cardThrottleMs ?? 400,
			logger
		}),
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
		...allowAll ? { allowAll: true } : {},
		...unknownCommand !== void 0 ? { unknownCommand } : {},
		...config.repoRoots !== void 0 ? { repoRoots: config.repoRoots } : {},
		...config.requireWorkingDir !== void 0 ? { requireWorkingDir: config.requireWorkingDir } : {},
		...config.sessionVisibility !== void 0 ? { sessionVisibility: config.sessionVisibility } : {},
		...config.reactions !== void 0 ? { reactions: config.reactions } : {},
		...config.interactionTimeoutMs !== void 0 ? { interactionTimeoutMs: config.interactionTimeoutMs } : {},
		...config.maxQueuedTurns !== void 0 ? { maxQueuedTurns: config.maxQueuedTurns } : {},
		...config.maxPendingAttachments !== void 0 ? { maxPendingAttachments: config.maxPendingAttachments } : {},
		logExportEnabled: config.allowLogExport === true || allowAll || allowedChats !== void 0 && allowedChats.length > 0 || allowedUsers !== void 0 && allowedUsers.length > 0,
		executeCommand: (agent, line) => executeDshCommand(ctx, agent, line),
		listSessions: (options) => listSessions(ctx, options),
		listSessionsForPicker: (options) => listSessions(ctx, {
			...options,
			includeTitles: false,
			includeCachedTitles: true
		}),
		listSchedules: async (sessionId) => {
			const schedule = ctx.get("schedule");
			if (schedule === void 0) throw new Error("schedule service unavailable");
			return schedule.list({ sessionId });
		},
		selectModel: async (sessionId, selection) => {
			const controller = ctx.get("sessionController");
			if (controller === void 0 || typeof controller.selectModel !== "function") throw new Error("sessionController service unavailable");
			return (await controller.selectModel({
				sessionId,
				...selection
			})).selected;
		},
		readSession: (sessionId) => {
			const sessionQuery = ctx.get("sessionQuery");
			if (sessionQuery === void 0) throw new Error("sessionQuery service unavailable");
			return sessionQuery.readSession(sessionId);
		},
		forkSession: async (sessionId) => {
			const controller = ctx.get("sessionController");
			if (controller === void 0 || typeof controller.fork !== "function") throw new Error("sessionController service unavailable");
			const result = await controller.fork({ sessionId });
			return String(result.sessionId);
		},
		getSessionTitle: () => ctx.get("sessionTitle"),
		getWorkspaceRegistry: () => {
			const registry = ctx.get("workspaceRegistry");
			return registry === void 0 ? void 0 : registry;
		},
		saveInboundFile: async ({ chatId, appId, attachment, stream, extension }) => {
			const cwd = sessionMap.cwdFor(chatId) ?? config.defaultCwd ?? process.cwd();
			const safeAppId = appId.replace(/[^a-zA-Z0-9_-]/g, "_");
			const safeChatId = chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
			const dir = join(cwd, ".dsh_feishu", "attachments", safeAppId, safeChatId);
			mkdirSync(dir, { recursive: true });
			const { fileName, path } = reserveAttachmentFile(dir, attachment.name, attachment.key, extension);
			try {
				await pipeline(stream, createWriteStream(path, { flags: "w" }));
			} catch (error) {
				rmSync(path, { force: true });
				throw error;
			}
			let fileAttachment;
			if (attachment.kind !== "image") {
				const attachments = ctx.get("attachments");
				if (attachments !== void 0) try {
					fileAttachment = await attachments.saveFileStream({
						data: createReadStream(path),
						name: fileName
					});
				} catch (error) {
					logger.warn(`[feishu] native file admission failed for ${path}, keeping workspace fallback: ${String(error)}`);
				}
			}
			return {
				path,
				...fileAttachment === void 0 ? {} : { fileAttachment }
			};
		},
		saveInboundImage: async (input) => {
			const attachments = ctx.get("attachments");
			if (attachments === void 0) throw new Error("attachments service unavailable");
			return attachments.saveImage(input);
		},
		getPermissionPresets: () => ctx.get("permissionPresets"),
		getPlanMode: () => ctx.get("planMode"),
		getAgentDefaultModel: () => ctx.get("agentDefaultModel"),
		getLlm: () => ctx.get("llm"),
		getAgentPresets: () => ctx.get("agentPresets")
	});
	registerMobileSurface(bridge, transport);
	logger.debug(`[feishu] host services: sessionTitle=${ctx.get("sessionTitle") !== void 0} workspaceRegistry=${ctx.get("workspaceRegistry") !== void 0} permissionPresets=${ctx.get("permissionPresets") !== void 0} planMode=${ctx.get("planMode") !== void 0} agentDefaultModel=${ctx.get("agentDefaultModel") !== void 0} llm=${ctx.get("llm") !== void 0} agentPresets=${ctx.get("agentPresets") !== void 0} attachments=${ctx.get("attachments") !== void 0}`);
	ctx.on("approval/request", (request, next) => {
		if (feishuChatForRequest(sessionMap, request) === void 0) return next();
		return bridge.handleApprovalRequest(request);
	}, { prepend: true });
	ctx.on("user-questions/request", (request, next) => {
		if (feishuChatForRequest(sessionMap, request) === void 0) return next();
		return bridge.askQuestions(request);
	}, { prepend: true });
	let disposed = false;
	ctx.effect(() => async () => {
		disposed = true;
		await bridge.dispose();
		await Promise.all([sessionMap.persist(), transport.stop().catch((error) => {
			ctx.logger.warn(`[feishu] bridge stop failed: ${String(error)}`);
		})]);
	});
	ctx.inject(["tools"], (child) => {
		const disposeSendFile = registerSendFileTool(child, {
			transport,
			sessionMap,
			appId: credentials.appId,
			logger,
			recentChatIds: () => [...bridge.chatActivity.keys()].reverse()
		});
		if (disposeSendFile !== void 0) child.effect(() => () => disposeSendFile());
		const disposeSendMessage = registerFeishuMessageTool(child, {
			transport,
			sessionMap,
			logger,
			recentChatIds: () => [...bridge.chatActivity.keys()].reverse()
		});
		if (disposeSendMessage !== void 0) child.effect(() => () => disposeSendMessage());
	});
	promoteAmbientApiKey(ctx, config);
	transport.start().then(async () => {
		if (disposed) {
			await transport.stop();
			return;
		}
		await bridge.recoverPendingState();
		ctx.logger.info("[feishu] bridge ready");
	}).catch((error) => ctx.logger.error(`[feishu] bridge start failed: ${String(error)}`));
}
/**
* Promote the ambient model API key into the dsh credentials seam.
*
* The llm adapter resolves the key through `ctx.credentials` when the
* service exists (dsh-base mounts it) and only falls back to the launch
* environment when it does not — so an env-exported key is invisible to the
* agent on a base profile unless it is stored in the seam. The web surface
* writes the key from its Models page; this surface does the same at boot
* from the configured environment variable, without overwriting an existing
* stored value.
* @param ctx - plugin context.
* @param config - validated plugin config.
*/
function promoteAmbientApiKey(ctx, config) {
	const envName = config.apiKeyEnv ?? "DEEPSEEK_API_KEY";
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
		ctx.logger.warn(`[feishu] apiKeyEnv ${JSON.stringify(envName)} is not a valid credential reference`);
		return;
	}
	const ambient = process.env[envName];
	const credentials = ctx.get("credentials");
	if (ambient === void 0 || ambient === "" || credentials === void 0) return;
	(async () => {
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
/**
* Resolve the agent's provider/model: config overrides win, otherwise the
* deployment's default selection (`agentDefaultModel`). Agents reject
* requests without both, so the resolved options carry whichever of the two
* is known (a partial config with no default service fails loud at turn
* time).
*
* MUST be called lazily at each agent create/resume, never once at plugin
* activation: the caller's activation may run before the
* `agentDefaultModel` settings user layer is wired (mount-order race), so an
* early snapshot captures the composition entry instead of the saved
* selection — the first turn of every fresh session runs the wrong model
* (#62). Lazy resolution also means a later `/model` `saveSelection` reaches
* agents created afterwards without a restart.
* @param ctx - plugin context.
* @param config - validated plugin config.
* @returns agent options to pass on create/resume, or `undefined` when
*   neither provider nor model could be resolved.
*/
function resolveAgentOptions(ctx, config) {
	const selection = ctx.get("agentDefaultModel")?.currentSelection();
	const provider = config.provider ?? selection?.provider;
	const model = config.model ?? selection?.model;
	if (provider === void 0 && model === void 0) return void 0;
	return {
		...provider !== void 0 ? { provider } : {},
		...model !== void 0 ? { model } : {}
	};
}
/**
* Execute a slash line through the dsh command registry, if present. Maps
* the harness result kind to the surface CommandResult (error kinds surface
* as ⚠️ via the caller); `undefined` when the registry is absent, the
* command does not resolve, or the handler throws.
* @param ctx - plugin context (unit tests inject a fake `commands` service).
* @param agent - the agent to execute against.
* @param line - the complete slash-command line.
* @returns the mapped result, or `undefined`.
*/
async function executeDshCommand(ctx, agent, line) {
	const commands = ctx.get("commands");
	if (commands === void 0) return void 0;
	try {
		const execution = await commands.execute(agent, line, [], new AbortController().signal);
		if (execution === void 0) return void 0;
		return execution.result.kind === "success" ? {
			kind: "success",
			text: execution.result.text ?? ""
		} : {
			kind: "error",
			text: execution.result.text
		};
	} catch (error) {
		ctx.logger.warn(`[feishu] dsh command ${line} failed: ${String(error)}`);
		return;
	}
}
/** Register the `feishu-status` diagnostic command when the registry exists. */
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
/** Typed source adapter for the imported JavaScript Feishu runtime. */
/** Runtime configuration schema implemented by the imported Feishu surface. */
const runtimeConfigSchema = Config$1;
/** Runtime mount function implemented by the imported Feishu surface. */
const mountRuntimeSurface = apply$1;
// src/setup/cookies.js
/**
* RFC 6265 cookie jar for the Feishu Open Platform Web session. The console
* automation authenticates by QR login and then drives the console's internal
* `/developers/v1/*` APIs with the resulting cookies, so the jar must follow
* redirects manually (Node `fetch` `redirect: 'manual'`) and persist the
* `Set-Cookie` responses along the way.
*
* The flow mirrors botmux's open-platform automation
* (`_tmp/botmux/src/setup/open-platform-automation.ts`); the cookie semantics
* here are standard RFC 6265 behavior, reimplemented compactly.
*/
/** Split a raw `Set-Cookie` header into individual cookie headers. */
function splitSetCookieHeader(header) {
	if (!header) return [];
	const parts = [];
	let start = 0;
	let inExpires = false;
	for (let i = 0; i < header.length; i += 1) {
		if (header.slice(Math.max(0, i - 8), i + 1).toLowerCase().endsWith("expires=")) inExpires = true;
		if (inExpires && header[i] === ";") inExpires = false;
		if (!inExpires && header[i] === ",") {
			parts.push(header.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(header.slice(start).trim());
	return parts.filter(Boolean);
}
/** Parse one `Set-Cookie` header value into a stored cookie. */
function parseSetCookie(responseUrl, header) {
	const url = new URL(responseUrl);
	const parts = header.split(";").map((part) => part.trim()).filter(Boolean);
	const first = parts.shift();
	if (!first) return null;
	const eq = first.indexOf("=");
	if (eq <= 0) return null;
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
		} else if (key === "path" && value) cookie.path = value;
		else if (key === "secure") cookie.secure = true;
		else if (key === "httponly") cookie.httpOnly = true;
		else if (key === "expires" && value) {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) cookie.expiresAt = parsed;
		} else if (key === "max-age" && value) {
			const seconds = Number(value);
			if (Number.isFinite(seconds)) cookie.expiresAt = Date.now() + seconds * 1e3;
		} else if (key === "samesite" && value) cookie.sameSite = value;
	}
	return cookie;
}
/** Drop expired cookies; session cookies (no expiry) survive. */
function pruneExpiredCookies(cookies) {
	const now = Date.now();
	return cookies.filter((cookie) => cookie.expiresAt === void 0 || cookie.expiresAt > now);
}
function domainMatches(hostname, cookie) {
	const host = hostname.toLowerCase();
	const domain = cookie.domain.replace(/^\./, "").toLowerCase();
	if (cookie.hostOnly) return host === domain;
	return host === domain || host.endsWith(`.${domain}`);
}
function pathMatches(requestPath, cookiePath) {
	if (requestPath === cookiePath) return true;
	if (!requestPath.startsWith(cookiePath)) return false;
	return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}
/** Build the `Cookie` header for a request URL from the jar. */
function getCookieHeader(cookies, requestUrl) {
	const url = new URL(requestUrl);
	return pruneExpiredCookies(cookies).filter((cookie) => {
		if (cookie.secure && url.protocol !== "https:") return false;
		if (!domainMatches(url.hostname, cookie)) return false;
		return pathMatches(url.pathname || "/", cookie.path || "/");
	}).sort((a, b) => b.path.length - a.path.length).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}
const DEFAULT_BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
/**
* A cookie jar that follows redirects manually so every `Set-Cookie` on the
* way is captured, and sends the accumulated cookies on each hop.
*/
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
		return await (await this.fetchRaw(fetcher, url, { method: "GET" })).response.text();
	}
	/** GET a URL and return its final text plus the final URL (post-redirects). */
	async fetchTextWithUrl(fetcher, url) {
		const result = await this.fetchRaw(fetcher, url, { method: "GET" });
		return {
			text: await result.response.text(),
			finalUrl: result.finalUrl
		};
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
			if (cookieHeader) headers.set("cookie", cookieHeader);
			headers.set("user-agent", headers.get("user-agent") ?? DEFAULT_BROWSER_USER_AGENT);
			if (referer && !headers.has("referer")) headers.set("referer", referer);
			const response = await fetcher(current, {
				...init,
				headers,
				redirect: "manual"
			});
			this.loadFromResponse(current, response.headers);
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("location");
				if (!location) return {
					response,
					finalUrl: current
				};
				referer = current;
				current = new URL(location, current).toString();
				continue;
			}
			return {
				response,
				finalUrl: current
			};
		}
		throw new Error("Too many redirects while accessing the Feishu Open Platform");
	}
	loadFromResponse(responseUrl, headers) {
		const rawSetCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : splitSetCookieHeader(headers.get("set-cookie"));
		for (const raw of rawSetCookies) {
			const cookie = parseSetCookie(responseUrl, raw);
			if (!cookie) continue;
			const idx = this.cookies.findIndex((item) => item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path);
			if (cookie.expiresAt !== void 0 && cookie.expiresAt <= Date.now()) {
				if (idx >= 0) this.cookies.splice(idx, 1);
				continue;
			}
			if (idx >= 0) this.cookies[idx] = cookie;
			else this.cookies.push(cookie);
		}
		this.cookies = pruneExpiredCookies(this.cookies);
	}
};
// src/setup/session.js
/**
* Feishu Open Platform Web-session persistence: read/write the cookie jar to
* a machine-level file (`~/.dsh-feishu/feishu-session.json`, overridable via
* `DSH_FEISHU_SESSION`) and extract the console page's `window.csrfToken` /
* `window.user` identity. Reusing a cached session means a later run needs no
* new QR scan.
*/
/** Default location of the reusable Feishu Web session file. */
function feishuSessionFilePath(env = process.env) {
	const override = env.DSH_FEISHU_SESSION;
	if (override && override !== "") return override;
	return join(homedir(), ".dsh-feishu", "feishu-session.json");
}
/** Read stored cookies from the session file; `null` when absent or corrupt. */
function readStoredCookiesFromSessionFile(filePath) {
	if (!existsSync(filePath)) return null;
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const cookies = parsed.cookies;
	if (!Array.isArray(cookies)) return null;
	return pruneExpiredCookies(cookies.filter(isStoredCookieRecord).map((cookie) => ({ ...cookie })));
}
/** Persist cookies atomically (temp file + rename) with 0600 permissions. */
function writeStoredCookiesToSessionFile(filePath, cookies) {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	try {
		chmodSync(dir, 448);
	} catch {}
	const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
	try {
		writeFileSync(tmpPath, JSON.stringify({ cookies: pruneExpiredCookies(cookies) }, null, 2), {
			encoding: "utf8",
			mode: 384
		});
		renameSync(tmpPath, filePath);
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {}
	}
	try {
		chmodSync(filePath, 384);
	} catch {}
}
/** Extract `window.csrfToken` from an Open Platform console page. */
function extractOpenPlatformCsrfToken(html) {
	return (html.match(/\bwindow\.csrfToken\s*=\s*(['"])([^'"]+)\1/) ?? html.match(/\bcsrfToken\s*:\s*(['"])([^'"]+)\1/))?.[2] ?? null;
}
function extractBalancedJsonObject(input, start) {
	if (input[start] !== "{") return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < input.length; i += 1) {
		const char = input[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") {
			inString = true;
			continue;
		}
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return input.slice(start, i + 1);
		}
	}
	return null;
}
function asRecord$2(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString$2(record, keys) {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
}
/**
* Extract the console's `window.user` identity. Only stable display fields
* are kept; used to show who is logged in and to supply the creator user id
* for the first version's visibility.
*/
function extractOpenPlatformSessionIdentity(html) {
	const match = /\bwindow\.user\s*=\s*/g.exec(html);
	if (!match) return null;
	const json = extractBalancedJsonObject(html, match.index + match[0].length);
	if (!json) return null;
	let user;
	try {
		user = asRecord$2(JSON.parse(json));
	} catch {
		return null;
	}
	const userId = pickString$2(user, [
		"id",
		"userId",
		"user_id"
	]);
	const userName = pickString$2(user, [
		"name",
		"userName",
		"user_name"
	]) ?? pickString$2(asRecord$2(user.displayName), ["value"]);
	const tenantId = pickString$2(user, ["tenantId", "tenant_id"]);
	const tenantName = pickString$2(asRecord$2(user.tenantDisplayName), ["value"]) ?? pickString$2(user, ["tenantName", "tenant_name"]);
	if (!userId || !userName || !tenantId || !tenantName) return null;
	const email = pickString$2(user, ["email"]);
	return {
		userId,
		userName,
		...email ? { email } : {},
		tenantId,
		tenantName
	};
}
function isStoredCookieRecord(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const cookie = value;
	return typeof cookie.name === "string" && typeof cookie.value === "string" && typeof cookie.domain === "string" && typeof cookie.path === "string" && typeof cookie.secure === "boolean" && typeof cookie.httpOnly === "boolean" && typeof cookie.hostOnly === "boolean";
}
// src/setup/client.js
/**
* Feishu Open Platform console API client: loads a console page with the
* session cookies, extracts `window.csrfToken` and the final origin (some
* tenants redirect the console to open.larkoffice.com), then issues
* `POST /developers/v1/*` calls the same way the console frontend does.
* Mirrors botmux's `createOpenPlatformApiClient`
* (`_tmp/botmux/src/setup/open-platform-automation.ts`).
*/
/** Error carrying the console API payload for diagnostics. */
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
	if (!payload || typeof payload !== "object") return String(payload);
	const record = payload;
	const summary = {};
	for (const key of [
		"code",
		"msg",
		"message",
		"error",
		"error_msg"
	]) if (record[key] !== void 0) summary[key] = record[key];
	return JSON.stringify(summary).slice(0, 500);
}
/** Create a console client for the given session cookies. */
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
			message: `Failed to load the Open Platform page: ${safeErrorMessage$2(error)}`
		};
	}
	if (!csrfToken) return {
		ok: false,
		reason: "missing_csrf",
		message: "The Open Platform page did not return window.csrfToken; the Web session may be expired or not fully logged in"
	};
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
		if (!response.ok) throw new OpenPlatformApiError(`HTTP ${response.status} ${path}: ${summarizeOpenPlatformPayload(data)}`, data, response.status);
		if (data && typeof data === "object" && typeof data.code === "number" && data.code !== 0) throw new OpenPlatformApiError(`code=${data.code} msg=${data.msg ?? data.message ?? ""}`, data, response.status);
		return data;
	};
	const postJson = async (path, body) => request(path, body === void 0 ? void 0 : JSON.stringify(body), body === void 0 ? void 0 : "application/json");
	const postForm = async (path, body) => request(path, body);
	return {
		ok: true,
		client: {
			apiOrigin,
			postJson,
			postForm
		},
		...identity !== void 0 ? { identity } : {}
	};
}
/** True when the console denied access to the app (not an automation bug). */
function openPlatformOwnerAccessDenied(error) {
	if (!(error instanceof OpenPlatformApiError)) return false;
	const payload = error.payload;
	return error.status === 403 && payload?.code === 10003;
}
function safeErrorMessage$2(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/[A-Za-z0-9_=-]{24,}/g, "***");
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
/**
* The Feishu app surface manifest — the single source of truth for what the
* surface needs from the Open Platform. The quick-setup automation
* (`src/setup/*`), its manual fallback, and `docs/feishu-setup.md` all derive
* from `feishu-manifest.json`.
*
* ⚠️ KEEP IN SYNC: any feature that needs a new Feishu scope, event, or card
* callback must update `feishu-manifest.json` in the SAME change (see
* AGENTS.md → "Feishu permissions manifest"). The setup tool grants exactly
* what this file lists — an unlisted scope is a bot that cannot do the
* feature.
*/
/** Feishu console receive-mode value for the WebSocket long connection. */
const LONG_CONNECTION_EVENT_MODE = feishu_manifest_default.longConnectionMode;
/** Event (not callback) types the surface consumes via `im.message.receive_v1`. */
const APP_EVENTS = feishu_manifest_default.appEvents;
/**
* Card callback types the surface consumes. The Open Platform treats card
* button presses as callbacks configured separately from events; missing
* `card.action.trigger` makes every button dead ("该应用尚未配置卡片回调").
*/
const CARD_CALLBACKS = feishu_manifest_default.cardCallbacks;
/** Permission scopes the surface needs (console: 权限管理). */
const SCOPES = feishu_manifest_default.scopes;
/** Default name for an app created by the setup tool. */
const DEFAULT_APP_NAME = feishu_manifest_default.defaultAppName;
// src/setup/payloads.js
/**
* Payload builders and response extractors for the Open Platform console's
* `/developers/v1/*` internal APIs, mirroring the console frontend and
* botmux's open-platform automation. Each builder/extractor is pure and unit
* tested; the automation flows in `configure.ts` / `create-app.ts` call them.
*/
/** Console app-catalog template id for the "one-click agent" launcher. */
const ONECLICK_APP_MANIFEST_TEMPLATE_ID = "developer_console";
/** Build the scope-update payload (console `updateScope`). */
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
/** Build the safe-settings payload (empty redirect whitelist = unrestricted). */
function buildSafeSettingPayload(appId) {
	return {
		clientId: appId,
		redirectURL: []
	};
}
/** Build the incremental event-subscription payload (console `updateEvent`). */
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
/** Build the incremental callback-subscription payload (console `updateCallback`). */
function buildCallbackSubscriptionPayload(appId, callbackMode, callbacks) {
	return {
		clientId: appId,
		operation: "add",
		callbacks,
		callbackMode
	};
}
/** Build the manifest-template create payload (console "one-click" launcher). */
function buildManifestTemplateCreatePayload(name, description, avatar, cid) {
	return {
		appManifestTemplateID: ONECLICK_APP_MANIFEST_TEMPLATE_ID,
		createAppUserCustomField: {
			i18n: { zh_cn: {
				name,
				description
			} },
			avatar,
			primaryLang: "zh_cn"
		},
		cid,
		HTTPHead: {}
	};
}
/**
* Build the app-version create payload. `visibleSuggest` is FULL-OVERWRITE:
* for an existing app the caller must read the online visibility
* (`/developers/v1/visible/online`) and pass it through; for a brand-new app
* pass the creator's member id so the version auto-enables on publish.
*/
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
function asRecord$1(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString$1(record, keys) {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
}
function uniqueStrings(values) {
	return [...new Set(values.filter((value) => typeof value === "string" && value !== ""))];
}
function asVisibilityGroup(value) {
	const record = asRecord$1(value);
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
/**
* Parse the online-visibility payload. Fails loud (throws) when the shape is
* unexpected: the caller must never publish a version that silently resets
* the visibility of an existing app.
*/
function parseOnlineVisibility(payload) {
	const data = asRecord$1(asRecord$1(payload).data);
	const visible = asVisibilityGroup(data.visibleSuggest ?? data.visible_suggest);
	const black = asVisibilityGroup(data.blackVisibleSuggest ?? data.black_visible_suggest);
	if (visible.departments.length === 0 && visible.members.length === 0 && visible.groups.length === 0 && !Object.hasOwn(data, "visibleSuggest") && !Object.hasOwn(data, "visible_suggest")) throw new Error("visibility payload missing visibleSuggest");
	return {
		visibleSuggest: visible,
		blackVisibleSuggest: black
	};
}
function extractEventIds(value) {
	if (!Array.isArray(value)) return [];
	return uniqueStrings(value.map((item) => typeof item === "string" ? item : pickString$1(asRecord$1(item), ["id"])).filter((item) => item !== void 0));
}
function extractEventIdsFromDetails(value) {
	if (!Array.isArray(value)) return [];
	return uniqueStrings(value.flatMap((group) => extractEventIds(asRecord$1(group).items)));
}
/** Parse the event-state payload (console `getEvent`). */
function extractOpenPlatformEventState(payload) {
	const root = asRecord$1(payload);
	const wrapped = asRecord$1(root.data);
	const data = Object.keys(wrapped).length > 0 ? wrapped : root;
	const appEvents = uniqueStrings([...extractEventIds(data.appEvents), ...extractEventIdsFromDetails(data.appEventDetails)]);
	const userEvents = uniqueStrings([...extractEventIds(data.userEvents), ...extractEventIdsFromDetails(data.userEventDetails)]);
	const genericEvents = uniqueStrings([...extractEventIds(data.events), ...extractEventIdsFromDetails(data.eventDetails)]);
	const eventMode = typeof data.eventMode === "number" && Number.isFinite(data.eventMode) ? data.eventMode : void 0;
	return {
		...eventMode !== void 0 ? { eventMode } : {},
		events: uniqueStrings([
			...genericEvents,
			...appEvents,
			...userEvents
		]),
		appEvents,
		userEvents
	};
}
/** Parse the callback-state payload (console `getCallback`). */
function extractOpenPlatformCallbackState(payload) {
	const root = asRecord$1(payload);
	const wrapped = asRecord$1(root.data);
	const data = Object.keys(wrapped).length > 0 ? wrapped : root;
	const callbackMode = typeof data.callbackMode === "number" && Number.isFinite(data.callbackMode) ? data.callbackMode : void 0;
	return {
		...callbackMode !== void 0 ? { callbackMode } : {},
		callbacks: extractEventIds(data.callbacks)
	};
}
function collectScopeEntries(value, bucket, out) {
	if (Array.isArray(value)) {
		for (const item of value) collectScopeEntries(item, bucket, out);
		return;
	}
	if (!value || typeof value !== "object") return;
	const record = value;
	const name = pickString$1(record, [
		"scope_name",
		"scopeName",
		"name",
		"key",
		"scopeKey"
	]);
	const id = pickString$1(record, [
		"id",
		"scope_id",
		"scopeId",
		"scopeID"
	]);
	if (name !== void 0 && id !== void 0) out.push({
		id,
		...name !== void 0 ? { name } : {},
		...bucket ? { bucket } : {}
	});
	for (const [key, child] of Object.entries(record)) {
		const nextBucket = /user/i.test(key) ? "user" : /app|client|tenant/i.test(key) ? "tenant" : bucket;
		if (child && typeof child === "object") collectScopeEntries(child, nextBucket, out);
	}
}
/** Extract the deduplicated scope catalog from `/developers/v1/scope/all/:appId`. */
function extractOpenPlatformScopeEntries(payload) {
	const out = [];
	collectScopeEntries(payload, void 0, out);
	const seen = /* @__PURE__ */ new Set();
	return out.filter((entry) => {
		const key = `${entry.bucket ?? "any"}:${entry.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
/** Map manifest scope names to catalog ids; names absent from the catalog are reported. */
function mapManifestScopesToOpenPlatformIds(scopes, catalog) {
	const tenant = scopes.filter((scope) => scope.startsWith("im:"));
	const user = scopes.filter((scope) => !scope.startsWith("im:"));
	const idsFor = (names, bucket) => names.map((name) => {
		return (catalog.find((e) => e.name === name && e.bucket === bucket) ?? catalog.find((e) => e.name === name && e.bucket === void 0) ?? catalog.find((e) => e.name === name))?.id;
	}).filter((id) => id !== void 0);
	const tenantIds = idsFor(tenant, "tenant");
	const userIds = idsFor(user, "user");
	const resolved = /* @__PURE__ */ new Set([...tenant.filter((_, i) => tenantIds[i] !== void 0), ...user.filter((_, i) => userIds[i] !== void 0)]);
	return {
		tenantScopeIds: tenantIds,
		userScopeIds: userIds,
		missing: scopes.filter((scope) => !resolved.has(scope))
	};
}
/** Compute the next patch version (max existing triple + 1); includes drafts. */
function nextAppVersion(payload) {
	const data = asRecord$1(asRecord$1(payload).data);
	const triples = (Array.isArray(data.versions) ? data.versions : []).map((item) => pickString$1(asRecord$1(item), ["appVersion"])).filter((version) => version !== void 0).map((version) => version.split(".").map((part) => Number.parseInt(part, 10))).filter((parts) => parts.length === 3 && parts.every((part) => Number.isFinite(part)));
	if (triples.length === 0) return "0.0.1";
	const max = triples.reduce((a, b) => {
		for (let i = 0; i < 3; i += 1) {
			const aPart = a[i] ?? 0;
			const bPart = b[i] ?? 0;
			if (bPart !== aPart) return bPart > aPart ? b : a;
		}
		return a;
	});
	return [
		max[0] ?? 0,
		max[1] ?? 0,
		(max[2] ?? 0) + 1
	].join(".");
}
/** Extract the version id from `app_version/create` (several response shapes). */
function extractVersionId(payload) {
	const direct = pickString$1(asRecord$1(payload), [
		"versionId",
		"version_id",
		"id"
	]);
	if (direct) return direct;
	const data = asRecord$1(asRecord$1(payload).data);
	return pickString$1(data, [
		"versionId",
		"version_id",
		"id"
	]) ?? pickString$1(asRecord$1(data.appVersion), [
		"versionId",
		"version_id",
		"id"
	]);
}
/** List apps visible to the current session (console `getAppList`). */
async function listOpenPlatformApps(client, options = {}) {
	const pageSize = options.pageSize ?? 100;
	const maxApps = options.maxApps ?? 500;
	const out = [];
	for (let cursor = 0; cursor < maxApps; cursor += pageSize) {
		const record = asRecord$1(await client.postJson("/developers/v1/app/list", {
			Count: pageSize,
			Cursor: cursor,
			QueryFilter: {}
		}));
		const data = asRecord$1(record.data);
		const apps = Array.isArray(data.apps) ? data.apps : Array.isArray(record.apps) ? record.apps : [];
		for (const item of apps) {
			const rec = asRecord$1(item);
			const clientId = pickString$1(rec, [
				"clientId",
				"client_id",
				"appId",
				"app_id",
				"appID"
			]);
			if (!clientId?.startsWith("cli_")) continue;
			const name = pickString$1(rec, [
				"name",
				"appName",
				"app_name"
			]) ?? clientId;
			const description = pickString$1(rec, [
				"description",
				"desc",
				"appDesc",
				"app_desc"
			]);
			out.push({
				clientId,
				name,
				...description ? { description } : {}
			});
		}
		const totalCount = typeof data.totalCount === "number" ? data.totalCount : typeof record.totalCount === "number" ? record.totalCount : void 0;
		if (apps.length < pageSize) break;
		if (totalCount !== void 0 && cursor + pageSize >= totalCount) break;
	}
	return out;
}
/** Read an app's secret (read-only; never hits the reset endpoints). */
async function fetchOpenPlatformAppSecret(client, clientId) {
	const record = asRecord$1(await client.postJson(`/developers/v1/secret/${clientId}`, {}));
	const secret = pickString$1(asRecord$1(record.data), ["secret"]) ?? pickString$1(record, ["secret"]);
	if (!secret) throw new Error("The Open Platform did not return a secret field");
	return secret;
}
/** The surface's required subscriptions; used by the fail-closed check. */
const REQUIRED_EVENTS = APP_EVENTS;
const REQUIRED_CALLBACKS = CARD_CALLBACKS;
// src/setup/configure.js
/**
* The Open Platform configuration flow for a Feishu app: bot capability,
* long-connection event + card-callback subscriptions, scopes, safe settings,
* and a version publish. Read-back verification is fail-closed on the two
* critical subscriptions (`im.message.receive_v1` event and
* `card.action.trigger` callback, both in long-connection mode) — a bot that
* cannot receive messages or card clicks must never be reported as
* configured. Mirrors botmux's `automateOpenPlatformSetup`
* (`_tmp/botmux/src/setup/open-platform-automation.ts`).
*/
function safeErrorMessage$1(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/[A-Za-z0-9_=-]{24,}/g, "***");
}
/**
* Configure an existing Feishu app end to end.
* @param client - authenticated console client.
* @param appId - `cli_...` app id.
* @param options - when `publish` is false the version steps are skipped.
*/
async function configureFeishuApp(client, appId, options = {}) {
	const postJson = client.postJson;
	const warnings = [];
	let scopeCount = 0;
	try {
		const catalog = extractOpenPlatformScopeEntries(await postJson(`/developers/v1/scope/all/${appId}`));
		const mapped = mapManifestScopesToOpenPlatformIds(SCOPES, catalog);
		if (mapped.missing.length > 0) {
			warnings.push(`scopes not in the catalog (skipped): ${mapped.missing.join(", ")}`);
			const samples = catalog.slice(0, 8).map((entry) => `${entry.name ?? "(no name)"}->${entry.id}`).join(", ");
			warnings.push(`scope catalog sample: ${samples || "(empty catalog)"}`);
		}
		if (mapped.tenantScopeIds.length + mapped.userScopeIds.length > 0) try {
			await postJson(`/developers/v1/scope/update/${appId}`, buildScopeUpdatePayload(appId, mapped));
			scopeCount = mapped.tenantScopeIds.length + mapped.userScopeIds.length;
		} catch (error) {
			warnings.push(`granting scopes failed: ${safeErrorMessage$1(error)}`);
		}
	} catch (error) {
		if (openPlatformOwnerAccessDenied(error)) return {
			ok: false,
			reason: "owner_session_mismatch",
			message: `The session cannot manage app ${appId} (not the owner?)`
		};
		warnings.push(`reading the scope catalog failed: ${safeErrorMessage$1(error)}`);
	}
	try {
		await postJson(`/developers/v1/robot/switch/${appId}`, {
			clientId: appId,
			enable: true
		});
		await postJson(`/developers/v1/event/switch/${appId}`, {
			clientId: appId,
			eventMode: LONG_CONNECTION_EVENT_MODE
		});
	} catch (error) {
		return {
			ok: false,
			reason: "api_error",
			message: `Enabling the bot or long-connection events failed: ${safeErrorMessage$1(error)}`,
			...warnings.length > 0 ? { warning: warnings.join("; ") } : {}
		};
	}
	let eventState;
	try {
		eventState = extractOpenPlatformEventState(await postJson(`/developers/v1/event/${appId}`, { needEventDetail: true }));
	} catch (error) {
		warnings.push(`reading event subscriptions failed: ${safeErrorMessage$1(error)}`);
	}
	const hasEvent = (name) => Boolean(eventState?.events.includes(name));
	const missingAppEvents = REQUIRED_EVENTS.filter((name) => !hasEvent(name));
	if (missingAppEvents.length > 0) {
		const eventMode = eventState?.eventMode ?? LONG_CONNECTION_EVENT_MODE;
		try {
			await postJson(`/developers/v1/event/update/${appId}`, buildEventSubscriptionPayload(appId, eventMode, missingAppEvents));
		} catch {
			for (const name of missingAppEvents) try {
				await postJson(`/developers/v1/event/update/${appId}`, buildEventSubscriptionPayload(appId, eventMode, [name]));
			} catch (inner) {
				warnings.push(`subscribing event ${name} failed: ${safeErrorMessage$1(inner)}`);
			}
		}
		try {
			eventState = extractOpenPlatformEventState(await postJson(`/developers/v1/event/${appId}`, { needEventDetail: true }));
		} catch (error) {
			warnings.push(`re-reading event subscriptions failed: ${safeErrorMessage$1(error)}`);
		}
	}
	const missingBaselineEvents = REQUIRED_EVENTS.filter((name) => !hasEvent(name));
	if (missingBaselineEvents.length > 0) warnings.push(`events not confirmed: ${missingBaselineEvents.join(", ")}`);
	let callbackState;
	try {
		callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
	} catch (error) {
		warnings.push(`reading callback subscriptions failed: ${safeErrorMessage$1(error)}`);
	}
	if (callbackState && callbackState.callbackMode !== LONG_CONNECTION_EVENT_MODE) try {
		await postJson(`/developers/v1/callback/switch/${appId}`, {
			clientId: appId,
			callbackMode: LONG_CONNECTION_EVENT_MODE
		});
		callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
	} catch (error) {
		warnings.push(`switching callbacks to long connection failed: ${safeErrorMessage$1(error)}`);
	}
	let missingCallbacks = REQUIRED_CALLBACKS.filter((name) => !callbackState?.callbacks.includes(name));
	if (missingCallbacks.length > 0) {
		try {
			await postJson(`/developers/v1/callback/update/${appId}`, buildCallbackSubscriptionPayload(appId, callbackState?.callbackMode ?? LONG_CONNECTION_EVENT_MODE, missingCallbacks));
		} catch (error) {
			warnings.push(`subscribing card callbacks failed: ${safeErrorMessage$1(error)}`);
		}
		try {
			callbackState = extractOpenPlatformCallbackState(await postJson(`/developers/v1/callback/${appId}`, {}));
		} catch (error) {
			warnings.push(`re-reading callback subscriptions failed: ${safeErrorMessage$1(error)}`);
		}
		missingCallbacks = REQUIRED_CALLBACKS.filter((name) => !callbackState?.callbacks.includes(name));
	}
	const subscribedEventCount = REQUIRED_EVENTS.filter((name) => hasEvent(name)).length + REQUIRED_CALLBACKS.filter((name) => callbackState?.callbacks.includes(name)).length;
	const warning = warnings.length > 0 ? warnings.join("; ") : void 0;
	const criticalIssues = [...missingBaselineEvents, ...missingCallbacks];
	if (eventState?.eventMode !== LONG_CONNECTION_EVENT_MODE) criticalIssues.push(`event mode=${eventState?.eventMode ?? "unknown"} (need ${LONG_CONNECTION_EVENT_MODE})`);
	if (callbackState?.callbackMode !== LONG_CONNECTION_EVENT_MODE) criticalIssues.push(`callback mode=${callbackState?.callbackMode ?? "unknown"} (need ${LONG_CONNECTION_EVENT_MODE})`);
	if (criticalIssues.length > 0) return {
		ok: false,
		reason: "event_verification_failed",
		message: `Critical subscriptions did not take effect (${criticalIssues.join("; ")}); the bot would receive neither messages nor card clicks. Fix in the Open Platform console (Events & Callbacks → Long connection) and re-run.`,
		...warning !== void 0 ? { warning } : {},
		...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
	};
	if (options.publish === false) return {
		ok: true,
		scopeCount,
		...warning !== void 0 ? { warning } : {},
		...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
	};
	try {
		await postJson(`/developers/v1/safe_setting/update/${appId}`, buildSafeSettingPayload(appId));
		let visibility;
		try {
			visibility = parseOnlineVisibility(await postJson(`/developers/v1/visible/online/${appId}`, {}));
		} catch (error) {
			const publishNotice = `app visibility could not be read (${safeErrorMessage$1(error)}); the version was NOT published — publish it manually in the console for the newly granted scopes to take effect`;
			return {
				ok: true,
				scopeCount,
				...warning !== void 0 ? { warning: `${warning}; ${publishNotice}` } : { warning: publishNotice },
				...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
			};
		}
		const versionPayload = buildAppVersionCreatePayload(nextAppVersion(await postJson(`/developers/v1/app_version/list/${appId}`, {})), visibility.visibleSuggest);
		versionPayload.blackVisibleSuggest = visibility.blackVisibleSuggest;
		const versionId = extractVersionId(await postJson(`/developers/v1/app_version/create/${appId}`, versionPayload));
		if (!versionId) return {
			ok: false,
			reason: "api_error",
			message: "The Open Platform created a version draft but returned no version id; publish manually.",
			...warning !== void 0 ? { warning } : {},
			...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
		};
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
			message: `Open Platform configuration failed: ${safeErrorMessage$1(error)}`,
			...warning !== void 0 ? { warning } : {},
			...subscribedEventCount !== void 0 ? { subscribedEventCount } : {}
		};
	}
}
// src/setup/create-app.js
/**
* Create a Feishu self-built app from the console session and return its
* credentials. The preferred path uses the console launcher's manifest
* template (the app is born with bot capability, long connection, and base
* event subscriptions); a definite rejection falls back to the bare
* `app/create` endpoint. Configuration (scopes, events, callbacks) runs
* through the shared configure flow, then a single version is published with
* the creator's visibility so the app auto-enables. Mirrors botmux's
* `createOpenPlatformAppWithClient`
* (`_tmp/botmux/src/setup/open-platform-automation.ts`).
*/
function safeErrorMessage(error) {
	return (error instanceof Error ? error.message : String(error)).replace(/[A-Za-z0-9_=-]{24,}/g, "***");
}
function crc32(buffer) {
	let crc = 4294967295;
	for (const byte of buffer) {
		crc ^= byte;
		for (let i = 0; i < 8; i += 1) crc = crc >>> 1 ^ 3988292384 & -(crc & 1);
	}
	return (crc ^ 4294967295) >>> 0;
}
function pngChunk(type, data) {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length, 0);
	const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(typeAndData), 0);
	return Buffer.concat([
		length,
		typeAndData,
		crc
	]);
}
/** Build a solid-color RGBA PNG of the given size (used as the app icon). */
function makePlaceholderIconPng(size = 64, rgb = [
	22,
	119,
	255
]) {
	const signature = Buffer.from([
		137,
		80,
		78,
		71,
		13,
		10,
		26,
		10
	]);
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
/**
* The bundled default avatar (serif "dsh" wordmark on the Feishu blue
* gradient card). Resolved relative to the built lib/ so it works both from
* a checkout and from an installed npm package — the file is listed
* individually in the package `files` (NOT the whole `docs/` directory).
* If it is ever dropped from `files`, `resolveAvatarBuffer` silently falls
* back to the solid-color placeholder — the pack test in tests/setup.spec.ts
* guards this.
*/
const DEFAULT_AVATAR_PATH = fileURLToPath(new URL("../../docs/assets/default-avatar.png", import.meta.url));
/** Read a PNG's pixel dimensions from its IHDR chunk; `null` when not a PNG. */
function pngDimensions(buffer) {
	if (buffer.length < 24) return null;
	if (buffer.readUInt32BE(12) !== 1229472850) return null;
	return {
		width: buffer.readUInt32BE(16),
		height: buffer.readUInt32BE(20)
	};
}
/**
* Resolve the avatar to upload: an explicit file path when given and
* present, else the bundled default avatar, else the solid-color placeholder.
* @param avatarFilePath - optional user-provided avatar image (PNG).
*/
function resolveAvatarBuffer(avatarFilePath) {
	let buffer;
	let filename = "dsh-feishu.png";
	if (avatarFilePath !== void 0 && avatarFilePath !== "" && existsSync(avatarFilePath)) {
		buffer = readFileSync(avatarFilePath);
		filename = basename(avatarFilePath);
	} else if (existsSync(DEFAULT_AVATAR_PATH)) buffer = readFileSync(DEFAULT_AVATAR_PATH);
	if (buffer === void 0) buffer = makePlaceholderIconPng();
	const dims = pngDimensions(buffer);
	return {
		buffer,
		filename,
		width: dims?.width ?? 64,
		height: dims?.height ?? 64
	};
}
/** True when the template endpoint definitively rejected (safe to fall back). */
function isDefiniteTemplateRejection(error) {
	if (!(error instanceof OpenPlatformApiError)) return false;
	const payload = error.payload;
	if (typeof payload?.code === "number" && payload.code !== 0) return true;
	return /^HTTP 404\b/.test(error.message);
}
function pickPayloadString(payload, keys) {
	const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
	}
	const data = record.data;
	if (data && typeof data === "object" && !Array.isArray(data)) return pickPayloadString(data, keys);
}
/**
* Create an app end to end: upload an icon, create via the template (falling
* back to `app/create` on a definite rejection), configure through
* {@link configureFeishuApp}, publish the first version with the creator's
* visibility, and read back the secret.
*
* @param client - authenticated console client.
* @param options - name, description, and the creator's user id (the first
*   version must be visible to the creator or the app will not auto-enable).
*/
async function createFeishuOpenPlatformApp(client, options) {
	const name = options.name.trim();
	if (!name) return {
		ok: false,
		reason: "api_error",
		message: "The app name must not be empty"
	};
	if (!options.creatorUserId) return {
		ok: false,
		reason: "api_error",
		message: "Missing creator user id; cannot enable the app on publish"
	};
	const description = options.description?.trim() || "A dsh agent surface on Feishu.";
	let avatar;
	try {
		const avatarSrc = resolveAvatarBuffer(options.avatarFilePath);
		const form = new FormData();
		form.append("file", new Blob([avatarSrc.buffer], { type: "image/png" }), avatarSrc.filename);
		form.append("uploadType", "4");
		form.append("isIsv", "false");
		form.append("scale", JSON.stringify({
			width: avatarSrc.width,
			height: avatarSrc.height
		}));
		avatar = pickPayloadString(await client.postForm("/developers/v1/app/upload/image", form), ["url"]);
	} catch (error) {
		return {
			ok: false,
			reason: "api_error",
			message: `Uploading the app icon failed: ${safeErrorMessage(error)}`
		};
	}
	if (!avatar) return {
		ok: false,
		reason: "missing_avatar",
		message: "The Open Platform did not return an icon url"
	};
	let appId;
	try {
		const templateAppId = pickPayloadString(await client.postJson("/developers/v1/manifest/upsert_by_template", buildManifestTemplateCreatePayload(name, description, avatar, crypto.randomUUID())), [
			"ClientID",
			"clientID",
			"clientId",
			"appId"
		]);
		if (!templateAppId?.startsWith("cli_")) throw new Error("template creation returned success without a ClientID (result unknown)");
		appId = templateAppId;
	} catch (error) {
		if (!isDefiniteTemplateRejection(error)) return {
			ok: false,
			reason: "api_error",
			message: `Template app creation failed with an unknown result (${safeErrorMessage(error)}); check the console for a duplicate app before retrying.`
		};
		try {
			appId = pickPayloadString(await client.postJson("/developers/v1/app/create", {
				appSceneType: 0,
				name,
				desc: description,
				avatar,
				i18n: { zh_cn: {
					name,
					description
				} },
				primaryLang: "zh_cn"
			}), [
				"ClientID",
				"clientID",
				"clientId",
				"appId"
			]);
		} catch (fallbackError) {
			return {
				ok: false,
				reason: "api_error",
				message: `Creating the app failed: ${safeErrorMessage(fallbackError)}`
			};
		}
	}
	if (!appId?.startsWith("cli_")) return {
		ok: false,
		reason: "api_error",
		message: "The Open Platform did not return a ClientID"
	};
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
		if (!configured.ok) return {
			ok: false,
			reason: configured.reason === "event_verification_failed" ? "event_verification_failed" : "api_error",
			message: configured.message ?? "Configuration failed",
			appId
		};
		const warning = configured.warning;
		const versionId = extractVersionId(await client.postJson(`/developers/v1/app_version/create/${appId}`, buildAppVersionCreatePayload("1.0.0", {
			departments: [],
			members: [options.creatorUserId],
			groups: [],
			isAll: 0
		})));
		if (!versionId) return {
			ok: false,
			reason: "api_error",
			message: "The enable version was created without a version id (a draft may remain); check the console.",
			appId
		};
		await client.postJson(`/developers/v1/publish/commit/${appId}/${versionId}`, { clientId: appId });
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
			message: `Configuring the new app failed: ${safeErrorMessage(error)}`,
			appId
		};
	}
}
// src/setup/profile-writer.js
/**
* Write the Feishu credentials into a dsh profile's `cordis.patch.yml` so the
* surface boots configured. The patch file is a YAML list of rows
* (`- id: … / name: … / config: …`); the `feishu` row's `config.appId` /
* `config.appSecret` are updated idempotently, the row is created when
* missing, and the original file is backed up before any change.
*/
const INVALID_PROFILE_PATCH_ERROR = "Invalid profile patch YAML.";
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
	if (value === null) return "null";
	if (Array.isArray(value)) return "[]";
	if (typeof value === "object") return "{}";
	if (typeof value !== "string") return String(value);
	if (/^[A-Za-z_][A-Za-z0-9_@./:\\-]*$/.test(value) && !/^(?:true|false|null|~)$/i.test(value)) return value;
	return JSON.stringify(value);
}
function appendYamlValue(lines, value, indent) {
	if (Array.isArray(value)) {
		for (const item of value) if (isInlineYamlValue(item)) lines.push(`${" ".repeat(indent)}- ${formatInlineYamlValue(item)}`);
		else if (Array.isArray(item)) {
			lines.push(`${" ".repeat(indent)}-`);
			appendYamlValue(lines, item, indent + 2);
		} else appendYamlMapping(lines, item, indent, true);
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
		if (isInlineYamlValue(entryValue)) lines.push(`${" ".repeat(keyIndent)}${prefix}${renderedKey}: ${formatInlineYamlValue(entryValue)}`);
		else {
			lines.push(`${" ".repeat(keyIndent)}${prefix}${renderedKey}:`);
			appendYamlValue(lines, entryValue, keyIndent + prefix.length + 2);
		}
	}
}
function dumpPatchDocument(rows) {
	const serialized = dump(rows, { lineWidth: 100 });
	if (!/^\s*\[/.test(serialized)) return serialized;
	const lines = [];
	appendYamlValue(lines, rows, 0);
	return `${lines.join("\n")}\n`;
}
/**
* Update the `feishu` row of a patch row list with the given config values.
* `guided` (the wizard's prompted options) is merged on both create and
* update — a re-run of the wizard with fresh answers overrides those keys;
* everything else in the row is preserved.
* @returns a new array when changed, the same array when already present.
*/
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
		if (isDeepStrictEqual(config, updatedConfig)) return rows;
		return rows.map((row) => row.id === "feishu" ? {
			...row,
			config: updatedConfig
		} : row);
	}
	return [...rows, {
		id: "feishu",
		name: "@deepseek-ai/dsh-feishu-surface",
		config: {
			appId: credentials.appId,
			appSecret: credentials.appSecret,
			...guided ?? { repoRoots: [homedir()] }
		}
	}];
}
const PRIVATE_PROFILE_MODE = 384;
const PROFILE_PERMISSION_MASK = 511;
function replacementProfileMode(originalMode) {
	if (originalMode === void 0) return PRIVATE_PROFILE_MODE;
	const originalPermissions = originalMode & PROFILE_PERMISSION_MASK;
	return (originalPermissions & -385) === 0 ? originalPermissions : PRIVATE_PROFILE_MODE;
}
/**
* Transactionally write credentials into a profile's patch file. Existing
* bytes are retained at `.bak`; failures restore the original target and do
* not expose filesystem errors or credential-bearing data.
* @returns whether the file changed and the backup path (when one was made).
*/
function writeProfileCredentialsAtPath(filePath, credentials, guided = void 0, fs = {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
}) {
	const path = resolve(filePath);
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
				if (!Array.isArray(parsed)) throw new Error("profile patch must be a list of rows");
				rows = parsed;
			}
		}
		const updated = upsertFeishuConfig(rows, credentials, guided);
		if (updated === rows) return {
			changed: false,
			path
		};
		if (existed) originalMode = fs.statSync(path).mode & PROFILE_PERMISSION_MASK;
		const targetMode = replacementProfileMode(originalMode);
		const serialized = dumpPatchDocument(updated);
		fs.mkdirSync(dirname(path), { recursive: true });
		temporaryPath = `${path}.${randomUUID()}.tmp`;
		temporaryWriteAttempted = true;
		fs.writeFileSync(temporaryPath, serialized, {
			encoding: "utf8",
			flag: "wx",
			mode: PRIVATE_PROFILE_MODE
		});
		if (existed) {
			fs.renameSync(path, backupPath);
			backupCreated = true;
		}
		fs.renameSync(temporaryPath, path);
		temporaryWriteAttempted = false;
		replacementInstalled = true;
		fs.chmodSync(path, targetMode);
		return existed ? {
			changed: true,
			path,
			backupPath
		} : {
			changed: true,
			path
		};
	} catch {
		if (backupCreated) {
			if (replacementInstalled) try {
				fs.rmSync(path, { force: true });
				replacementInstalled = false;
			} catch {}
			try {
				fs.renameSync(backupPath, path);
				backupCreated = false;
			} catch {
				if (originalBytes !== void 0 && originalMode !== void 0) try {
					fs.writeFileSync(path, originalBytes, { mode: originalMode });
					fs.chmodSync(path, originalMode);
				} catch {}
			}
		} else if (replacementInstalled) try {
			fs.rmSync(path, { force: true });
		} catch {}
		if (temporaryWriteAttempted && temporaryPath !== void 0) try {
			fs.rmSync(temporaryPath, { force: true });
		} catch {}
		throw new Error("Profile update failed.");
	}
}
// src/setup/qr-login.js
/**
* Feishu Web QR login: initialize `/accounts/qrlogin/init`, render the QR in
* the terminal, poll `/accounts/qrlogin/polling` until the scan completes,
* follow the cross-login redirect, and return the resulting cookie jar.
* Mirrors botmux's `loginFeishuWebSession`
* (`_tmp/botmux/src/setup/open-platform-automation.ts`).
*/
const FEISHU_ACCOUNTS_ORIGIN = "https://accounts.feishu.cn";
const FEISHU_APP_ID = "12";
/** Headers the Feishu accounts API requires. `x-locale` and
*  `x-terminal-type` are mandatory — omitting them returns 4401
*  "请求无效" (validated live against accounts.feishu.cn). */
const FEISHU_COMMON_HEADERS = {
	"x-api-version": "1.0.28",
	"x-device-info": "device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false",
	"x-locale": "zh-CN",
	"x-terminal-type": "2"
};
/** Terminal QR input payload: the console renders `{qrlogin:{token}}`. */
function buildFeishuQrPayload(token) {
	return JSON.stringify({ qrlogin: { token } });
}
/** Human text for a QR polling status code. */
function mapFeishuQrPollingStatus(status) {
	if (status === 2) return "scanned — confirm on your phone";
	if (status === 5) return "QR code expired";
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
	const error = /* @__PURE__ */ new Error("Feishu QR login was cancelled");
	error.name = "AbortError";
	return error;
}
function throwIfAborted(signal) {
	if (signal?.aborted) throw abortError();
}
function sleep(ms, signal) {
	throwIfAborted(signal);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(abortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
	});
}
function asRecord(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString(record, keys) {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value) return value;
	}
}
function assertFeishuApiOk(payload, message) {
	const record = asRecord(payload);
	if (record.code === 0) return;
	throw new FeishuWebSessionError(`${message}: ${pickString(record, ["message", "msg"]) ?? "unknown error"}`, "login_failed");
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
		body: JSON.stringify({
			biz_type: null,
			redirect_uri: authorizeUrl
		})
	});
	const data = await response.json();
	assertFeishuApiOk(data, "Feishu QR init failed");
	const token = pickString(asRecord(asRecord(asRecord(data).data).step_info), ["token"]);
	const flowKey = response.headers.get("x-flow-key") ?? "";
	if (!flowKey || !token) throw new FeishuWebSessionError("Feishu QR init missing flow key or token", "login_failed");
	return {
		flowKey,
		token
	};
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
	const payload = asRecord(asRecord(data).data);
	const stepInfo = asRecord(payload.step_info);
	return {
		nextStep: pickString(payload, ["next_step"]) ?? null,
		status: typeof stepInfo.status === "number" ? stepInfo.status : null,
		crossLoginUri: pickString(stepInfo, ["cross_login_uri"]) ?? null
	};
}
/** Render a QR code as terminal text (small, compact). */
function renderTerminalQr(payload) {
	return new Promise((resolve) => qrcode.generate(payload, { small: true }, (qr) => resolve(qr)));
}
/** Validate a freshly obtained cookie jar against the Feishu web. */
async function validateFeishuWebSession(cookies, fetcher) {
	if (cookies.length === 0) return false;
	const session = new MutableCookieJar(cookies);
	try {
		const { response } = await session.fetchRaw(fetcher, "https://ask.feishu.cn/", { method: "GET" });
		return response.ok;
	} catch {
		return false;
	}
}
function defaultPrintFeishuQrCode(info) {
	process.stderr.write("\nScan with the Feishu app to log in to the Open Platform:\n\n");
	process.stderr.write(`${info.qrText}\n`);
	process.stderr.write("If this environment cannot display a QR code, re-run with --no-open-platform-auto to configure manually.\n\n");
}
/**
* Run the full QR login and return a validated cookie jar.
* @returns cookies on success.
* @throws {@link FeishuWebSessionError} with a classification reason.
*/
async function loginFeishuWebSession(options = {}) {
	throwIfAborted(options.signal);
	const fetcher = options.fetchImpl ?? fetch;
	const session = new MutableCookieJar();
	const redirectUrl = "https://ask.feishu.cn/";
	const qrInit = await initFeishuQrLogin(session, fetcher, redirectUrl);
	const qrPayload = buildFeishuQrPayload(qrInit.token);
	const qrText = await renderTerminalQr(qrPayload);
	await (options.onQrCode ?? defaultPrintFeishuQrCode)({
		qrText,
		qrPayload
	});
	const pollIntervalMs = options.pollIntervalMs ?? 1500;
	const maxWaitMs = options.maxWaitMs ?? 18e4;
	const start = Date.now();
	let lastStatusMessage = "";
	for (;;) {
		throwIfAborted(options.signal);
		if (Date.now() - start > maxWaitMs) throw new FeishuWebSessionError("Timed out waiting for the Feishu scan", "timeout");
		const poll = await pollFeishuQrLogin(session, fetcher, qrInit.flowKey);
		if (poll.nextStep === "enter_app") {
			if (poll.crossLoginUri) await session.fetchRaw(fetcher, poll.crossLoginUri, { method: "GET" });
			await session.fetchRaw(fetcher, redirectUrl, { method: "GET" });
			const cookies = session.toJSON();
			if (!await validateFeishuWebSession(cookies, fetcher)) throw new FeishuWebSessionError("Scan completed but no reusable Web session was obtained", "invalid_session");
			return cookies;
		}
		const statusMessage = mapFeishuQrPollingStatus(poll.status);
		if (options.onStatus && statusMessage !== lastStatusMessage) {
			lastStatusMessage = statusMessage;
			await options.onStatus(statusMessage);
		}
		if (poll.status === 5) throw new FeishuWebSessionError("QR code expired", "qr_expired");
		await sleep(pollIntervalMs, options.signal);
	}
}
/** Classify an unexpected login error into a failure reason. */
function classifyFeishuLoginError(err) {
	if (err instanceof FeishuWebSessionError) return err.reason;
	const message = err instanceof Error ? err.message : String(err);
	if (err instanceof Error && err.name === "AbortError") return "cancelled";
	if (/timeout|timed out|超时/i.test(message)) return "timeout";
	if (/expired|过期/i.test(message)) return "qr_expired";
	if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network/i.test(message)) return "network";
	return "login_failed";
}
// src/setup-admin.ts
const FEISHU_SETUP_API_PREFIX = "/feishu-setup-api";
const DEFAULT_DEPENDENCIES = {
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
		color: {
			dark: "#171A21",
			light: "#FFFFFFFF"
		}
	}),
	readCachedCookies: readStoredCookiesFromSessionFile,
	writeCachedCookies: writeStoredCookiesToSessionFile,
	writeProfile: writeProfileCredentialsAtPath
};
function appView(app) {
	return {
		appId: app.clientId,
		name: app.name
	};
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
function active(task) {
	return task !== void 0 && ![
		"succeeded",
		"failed",
		"cancelled"
	].includes(task.phase);
}
function loginFailure(error) {
	switch (classifyFeishuLoginError(error)) {
		case "cancelled": return "cancelled";
		case "network": return "network";
		case "timeout": return "login_timeout";
		case "qr_expired": return "login_expired";
		default: return "login_failed";
	}
}
/** Owns one automatic setup task and profile-safe manual writes. */
var FeishuSetupController = class {
	profile;
	config;
	deps;
	task;
	closed = false;
	constructor(profile, config, deps = DEFAULT_DEPENDENCIES) {
		this.profile = profile;
		this.config = config;
		this.deps = deps;
	}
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
		if (this.closed || active(this.task)) throw new FeishuSetupError("busy");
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
				if (!await this.validateCredentials({
					appId,
					appSecret
				}, network.fetch)) throw new FeishuSetupError("credentials_rejected");
			} catch (error) {
				if (error instanceof FeishuSetupError) throw error;
				throw new FeishuSetupError("network");
			} finally {
				await network.dispose().catch(() => void 0);
			}
		}
		try {
			this.deps.writeProfile(this.profile.patchPath, {
				appId,
				appSecret
			}, settings);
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
		if (this.closed || active(this.task)) throw new FeishuSetupError("busy");
		const settings = normalizeSettings(input);
		const task = {
			id: randomUUID(),
			mode: input.mode,
			phase: "starting",
			abort: new AbortController(),
			settings
		};
		this.task = task;
		this.runAutomatic(task, input).catch(() => {
			if (task.phase === "cancelled") return;
			task.phase = "failed";
			task.failure ??= "internal";
			this.releaseTaskResources(task);
		});
		return taskView(task);
	}
	/** Configure one app chosen from the current account's app list. */
	configureSelected(taskId, appId) {
		const task = this.task;
		if (task === void 0 || task.id !== taskId || task.phase !== "choosing" || task.client === void 0) throw new FeishuSetupError("invalid_request");
		if (!task.apps?.some((app) => app.appId === appId)) throw new FeishuSetupError("invalid_request");
		task.phase = "configuring";
		task.appId = appId;
		if (task.selectionTimer !== void 0) clearTimeout(task.selectionTimer);
		delete task.selectionTimer;
		this.configureExisting(task, task.client, appId).catch(() => {
			if (task.phase === "cancelled") return;
			task.phase = "failed";
			task.failure ??= "app_configuration_failed";
			this.releaseTaskResources(task);
		});
		return taskView(task);
	}
	/** Cancel the active task and release its proxy dispatcher. */
	async cancel(taskId) {
		const task = this.task;
		if (task === void 0 || task.id !== taskId) throw new FeishuSetupError("invalid_request");
		if (!active(task)) return taskView(task);
		task.phase = "cancelled";
		task.failure = "cancelled";
		task.abort.abort();
		await this.releaseTaskResources(task);
		return taskView(task);
	}
	/** Stop background work during plugin reload. */
	async dispose() {
		this.closed = true;
		if (this.task !== void 0 && active(this.task)) await this.cancel(this.task.id);
	}
	async validateCredentials(credentials, fetchImpl) {
		const response = await fetchImpl("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				app_id: credentials.appId,
				app_secret: credentials.appSecret
			})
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
			task.apps = (await this.deps.listApps(clientResult.client)).map(appView);
			task.phase = "choosing";
			task.selectionTimer = setTimeout(() => {
				if (task.phase !== "choosing") return;
				task.phase = "failed";
				task.failure = "login_timeout";
				this.releaseTaskResources(task);
			}, 6e5);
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
		await this.complete(task, {
			appId: created.appId,
			appSecret: created.appSecret
		});
	}
	async configureExisting(task, client, appId) {
		if (!(await this.deps.configureApp(client, appId, { publish: true })).ok) {
			task.failure = "app_configuration_failed";
			throw new Error("configure");
		}
		const appSecret = await this.deps.readAppSecret(client, appId);
		await this.complete(task, {
			appId,
			appSecret
		});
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
/** Typed business error mapped by the route layer. */
var FeishuSetupError = class extends Error {
	code;
	constructor(code) {
		super(code);
		this.code = code;
	}
};
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function optionalString(value) {
	return typeof value === "string" ? value : void 0;
}
function parseSettings(value) {
	const repoRoots = Array.isArray(value.repoRoots) && value.repoRoots.every((item) => typeof item === "string") ? value.repoRoots : void 0;
	const groupMentionMode = [
		"always",
		"never",
		"ambient",
		"topic"
	].includes(String(value.groupMentionMode)) ? value.groupMentionMode : void 0;
	const locale = value.locale === "en-US" || value.locale === "zh-CN" ? value.locale : void 0;
	const sessionVisibility = [
		"all",
		"workspace",
		"chat"
	].includes(String(value.sessionVisibility)) ? value.sessionVisibility : void 0;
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
		if (length > 65536) throw new FeishuSetupError("invalid_request");
		chunks.push(Buffer.from(buffer));
	}
	if (chunks.length === 0) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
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
/** Register the same-origin settings routes and return their disposer. */
function registerFeishuSetupRoutes(webServer, controller) {
	return webServer.register({
		kind: "prefix",
		path: FEISHU_SETUP_API_PREFIX,
		handler: async (request, response) => {
			const method = request.method ?? "GET";
			const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname.slice(17) || "/status";
			try {
				if (method === "GET" && (path === "/status" || path === "/task")) {
					send(response, 200, {
						ok: true,
						...controller.status()
					});
					return;
				}
				if (method !== "POST") {
					send(response, 405, {
						ok: false,
						code: "invalid_request"
					});
					return;
				}
				if ((request.headers["content-type"] ?? "").split(";", 1)[0]?.trim() !== "application/json") {
					send(response, 415, {
						ok: false,
						code: "invalid_request"
					});
					return;
				}
				const body = await readBody(request);
				if (!isRecord(body)) throw new FeishuSetupError("invalid_request");
				if (path === "/manual") {
					const appId = optionalString(body.appId);
					if (appId === void 0) throw new FeishuSetupError("invalid_request");
					const appSecret = optionalString(body.appSecret);
					send(response, 200, {
						ok: true,
						config: await controller.saveManual({
							...parseSettings(body),
							appId,
							...appSecret === void 0 ? {} : { appSecret }
						})
					});
					return;
				}
				if (path === "/automatic/start") {
					const mode = body.mode === "new" || body.mode === "select" ? body.mode : void 0;
					if (mode === void 0) throw new FeishuSetupError("invalid_request");
					const appName = optionalString(body.appName);
					const description = optionalString(body.description);
					send(response, 202, {
						ok: true,
						task: controller.startAutomatic({
							...parseSettings(body),
							mode,
							...appName === void 0 ? {} : { appName },
							...description === void 0 ? {} : { description }
						})
					});
					return;
				}
				if (path === "/automatic/configure") {
					const taskId = optionalString(body.taskId);
					const appId = optionalString(body.appId);
					if (taskId === void 0 || appId === void 0) throw new FeishuSetupError("invalid_request");
					send(response, 202, {
						ok: true,
						task: controller.configureSelected(taskId, appId)
					});
					return;
				}
				if (path === "/automatic/cancel") {
					const taskId = optionalString(body.taskId);
					if (taskId === void 0) throw new FeishuSetupError("invalid_request");
					send(response, 200, {
						ok: true,
						task: await controller.cancel(taskId)
					});
					return;
				}
				throw new FeishuSetupError("invalid_request");
			} catch (error) {
				const code = error instanceof FeishuSetupError ? error.code : "internal";
				send(response, code === "busy" ? 409 : 400, {
					ok: false,
					code
				});
			}
		}
	});
}
// src/index.ts
const name = "feishu";
const inject = [];
const Config = runtimeConfigSchema;
/**
* Mount the Feishu client for one Loader entry.
* @param ctx - Plugin context that supplies DSH services as they become available.
* @param config - Validated Feishu application and behavior settings.
* @returns A promise settled after durable state is loaded and the runtime surface is mounted.
*/
async function apply(ctx, config) {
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
export { Config, apply, inject, name };
