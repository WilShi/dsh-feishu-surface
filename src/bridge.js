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
import { Readable } from 'node:stream';
import { createSurfaceUserMessage } from './user-message.js';
import { InteractionCardController, } from './cards/InteractionCardController.js';
import { buildInboundFileCard, buildPanelCard, buildQueueItemCard, buildResultCard, } from './cards/render.js';
import { StreamingCardController, } from './cards/StreamingCardController.js';
import { registerSurfaceCommands } from './commands/surface.js';
import { CommandRegistry, parseQuickAction, parseSlash } from './commands.js';
import { resolveDirectory } from './directory.js';
import { readLogFile } from './log-file.js';
import { MessageDeduplicator } from './message-dedup.js';
import { parseModelArg } from './model-args.js';
import { applySessionModelSwitch, sessionSelection } from './model-switch.js';
import { buildPanelActionRegistry } from './panel/actions/registry.js';
import { PanelController } from './panel/PanelController.js';
import { buildPanelViewRegistry } from './panel/views/registry.js';
import { scanMultipleProjects } from './projects.js';
import { buildSessionExport } from './session-export.js';
import { sessionHistoryMessages } from './session-history.js';
import { effectiveSessionScope, filterArchivedSessionRows, filterSessionRowsByScope } from './session-visibility.js';
import { accessDeniedBy, cardActionDeniedBy } from './interaction-routing.js';
import { listRegisteredWorkspaces, listWorkspaceDirectories } from './workspaces.js';
export { isPanelInputCommand, PANEL_CONFIRM_SPEC, PANEL_INPUT_SPEC, panelConfirmCopy, panelInputCopy, } from './panel/types.js';
import { turnTitle } from './cards/StreamingCardController.js';
import { permissionPresetLabel, t } from './i18n/index.js';
export { turnTitle } from './cards/StreamingCardController.js';
/** Sniff a file extension (no dot) from leading bytes, for inbound files —
 *  Feishu file events carry no original name, so the surface derives a
 *  usable extension from the content. Unknown content → `bin`. */
export function sniffExtension(data) {
    const head = data.slice(0, 8);
    const startsWith = (bytes) => bytes.every((b, i) => head[i] === b);
    const text = new TextDecoder().decode(head);
    if (startsWith([0x25, 0x50, 0x44, 0x46]))
        return 'pdf'; // %PDF
    if (startsWith([0x50, 0x4b, 0x03, 0x04]) || startsWith([0x50, 0x4b, 0x05, 0x06]))
        return 'zip';
    if (startsWith([0x89, 0x50, 0x4e, 0x47]))
        return 'png';
    if (startsWith([0xff, 0xd8, 0xff]))
        return 'jpg';
    if (text.startsWith('GIF8'))
        return 'gif';
    if (startsWith([0x52, 0x49, 0x46, 0x46]) &&
        String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === 'WEBP')
        return 'webp';
    if (startsWith([0x52, 0x49, 0x46, 0x46]) &&
        String.fromCharCode(data[8] ?? 0, data[9] ?? 0, data[10] ?? 0, data[11] ?? 0) === 'AVI ')
        return 'avi';
    // MP4/MOV (ISO BMFF): the `ftyp` box starts at offset 4.
    if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70)
        return 'mp4';
    // WebM/MKV (EBML): 1A 45 DF A3.
    if (startsWith([0x1a, 0x45, 0xdf, 0xa3]))
        return 'webm';
    if (text.startsWith('{"') || text.startsWith('[{'))
        return 'json';
    if (text.startsWith('<?xml'))
        return 'xml';
    // Plain text (no control bytes in the head) → txt.
    const printable = [...head].every((b) => b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e));
    if (printable)
        return 'txt';
    return 'bin';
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
    if (!text.includes('@') || botOpenId === undefined)
        return text;
    const tokens = (message.mentionTokens ?? [])
        .filter((mention) => mention.openId === botOpenId)
        .map((mention) => mention.key)
        .filter((key) => key !== '')
        .sort((left, right) => right.length - left.length);
    if (tokens.length === 0)
        return text;
    let cleaned = text;
    for (const token of new Set(tokens))
        cleaned = cleaned.split(token).join(' ');
    return cleaned.replace(/\s+/g, ' ').trim();
}
/**
 * The user-visible text of one queued message (message-queue): the joined
 * `text` blocks of its content, used for the queue-card row preview and the
 * edit default. Empty when a message carries only non-text blocks.
 */
function queueMessageText(message) {
    return message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
}
/** Map the byte-sniffed image extension to DSH's accepted media types. */
function imageMediaType(extension) {
    switch (extension) {
        case 'png':
            return 'image/png';
        case 'jpg':
            return 'image/jpeg';
        case 'webp':
            return 'image/webp';
        case 'gif':
            return 'image/gif';
        default:
            return undefined;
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
export class Bridge {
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
    panelRefreshTimers = new Map();
    /** Approval/question card flows (one resolve path per pending interaction). */
    interactions;
    /** Last user whose accepted message started a turn, per chat (proactive
     *  @-mention target for error/approval/question posts in groups). */
    requesterOpenIds = new Map();
    /** Chat type of the last accepted message per chat (`p2p` needs no @). */
    chatTypes = new Map();
    /** Last accepted message/card interaction per chat (LRU order). */
    chatActivity = new Map();
    /** Group topic roots/thread ids that were started by this bot. */
    ownedThreads = new Map();
    /**
     * Pending inbound attachments per chat (inbound-wait-instruction): bare
     * attachment messages (file/image/video — no text) register here instead
     * of starting a turn. The next text message in the chat drains the list
     * into its turn, in order. Persisted across restarts.
     */
    pendingInbound = new Map();
    /**
     * The per-item queue card registry (message-queue). One dedicated card per
     * queued message, one lifecycle state per card — NO shared "N queued" card
     * and NO recall/re-post single-card invariant. `Map<chatId, Map<itemId,
     * entry>>`; the entry carries the owning card's message id (for in-place
     * `updateCard`), the item's lifecycle state, and its text (needed to render
     * the retained marker card after the item leaves the inbox).
     */
    queueCards = new Map();
    /**
     * The surface-owned, in-memory queue of a chat's pending non-steer messages
     * (message-queue). Unlike `inbox.nextTurn` — which the agent loop auto-claims
     * at its own step boundary and would bypass `deliverTurn` — these items are
     * never handed to the inbox: after the current turn ends the surface delivers
     * them ITSELF via `deliverQueuedTurn`, which opens each streaming card.
     * Persisted across restarts.
     */
    queued = new Map();
    /** Per-chat promise tails. Feishu invokes event handlers without awaiting
     *  them, so every state-mutating entry point must join the same queue. */
    chatTasks = new Map();
    /**
     * The user to proactively @ for a chat: the last accepted sender, only in
     * groups (a p2p chat is single-user; an @ there is noise). Returns the
     * card-markdown mention prefix, or '' when none applies.
     * @param chatId - the chat.
     * @returns `<at id="…"></at> ` or ''.
     */
    cardMentionFor(chatId) {
        if (this.chatTypes.get(chatId) !== 'group')
            return '';
        const requester = this.requesterOpenIds.get(chatId);
        return requester === undefined ? '' : `<at id="${requester}"></at> `;
    }
    /**
     * The text-message mention prefix for proactive notices (same rules as
     * {@link cardMentionFor}, but the text-channel `<at user_id="…">` form).
     * @param chatId - the chat.
     * @returns `<at user_id="…"></at> ` or ''.
     */
    textMentionFor(chatId) {
        if (this.chatTypes.get(chatId) !== 'group')
            return '';
        const requester = this.requesterOpenIds.get(chatId);
        return requester === undefined ? '' : `<at user_id="${requester}"></at> `;
    }
    /** The live agent for a chat, or `undefined` (no session or not attached). */
    liveAgent(chatId) {
        const sessionId = this.options.sessionMap.get(chatId);
        return sessionId === undefined ? undefined : this.options.agentStore.get(sessionId);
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
        this.mobileRuntime = undefined;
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
        // Live model output arrives on its own channel since dsh 0.1.5: the
        // `assistant/chunk` session event is gone, and the in-flight stream is
        // published as agent-scoped frames instead.
        this.disposeStream = options.onAssistantStream((sessionId, frame) => {
            if (this.disposed)
                return;
            try {
                this.streaming.handleAssistantStream(sessionId, frame);
            }
            catch (error) {
                options.logger.error(`assistant stream handling failed: ${String(error)}`);
            }
        });
        registerSurfaceCommands(this.commands, this.commandHost());
    }
    /** Restore bounded Feishu-only state without touching DSH session logs. */
    restoreSurfaceState() {
        const state = this.options.surfaceState?.load();
        if (state === undefined)
            return;
        if (Array.isArray(state.dedupIds))
            this.dedup.restore(state.dedupIds);
        for (const [chatId, files] of Object.entries(state.pendingInbound ?? {})) {
            if (Array.isArray(files)) {
                const valid = files.filter((entry) => entry !== null && typeof entry === 'object');
                const restored = valid.slice(0, this.options.maxPendingAttachments ?? Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS);
                if (restored.length < valid.length)
                    this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess pending attachment(s) for chat ${chatId}`);
                if (restored.length > 0)
                    this.pendingInbound.set(chatId, restored);
            }
        }
        for (const [chatId, items] of Object.entries(state.queued ?? {})) {
            if (!Array.isArray(items))
                continue;
            const valid = items
                .filter((entry) => entry !== null && typeof entry === 'object' &&
                typeof entry.message?.id === 'string' && entry.feishu?.chatId === chatId)
                .map((entry) => ({ ...entry, status: 'queued' }));
            const restored = valid.slice(0, this.options.maxQueuedTurns ?? Bridge.DEFAULT_MAX_QUEUED_TURNS);
            if (restored.length < valid.length)
                this.options.logger.warn(`surface state: dropped ${valid.length - restored.length} excess queued turn(s) for chat ${chatId}`);
            if (restored.length === 0)
                continue;
            this.queued.set(chatId, restored);
            this.queueCards.set(chatId, new Map(restored.map((entry) => [entry.message.id, entry])));
        }
        for (const [chatId, ids] of Object.entries(state.ownedThreads ?? {})) {
            if (Array.isArray(ids))
                this.ownedThreads.set(chatId, new Set(ids
                    .filter((id) => typeof id === 'string' && id !== '')
                    .slice(-Bridge.THREAD_IDS_PER_CHAT_LIMIT)));
        }
        for (const [chatId, openId] of Object.entries(state.requesterOpenIds ?? {})) {
            if (typeof openId === 'string' && openId !== '')
                this.requesterOpenIds.set(chatId, openId);
        }
        for (const [chatId, type] of Object.entries(state.chatTypes ?? {})) {
            if (type === 'p2p' || type === 'group')
                this.chatTypes.set(chatId, type);
        }
        const chatIds = new Set([
            ...this.pendingInbound.keys(),
            ...this.queued.keys(),
            ...this.ownedThreads.keys(),
            ...this.requesterOpenIds.keys(),
            ...this.chatTypes.keys(),
            ...Object.keys(state.chatActivity ?? {}),
        ]);
        const restoredAt = Date.now();
        const activity = [...chatIds].map((chatId) => {
            const value = state.chatActivity?.[chatId];
            return [chatId, typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : restoredAt];
        });
        activity.sort((left, right) => left[1] - right[1]);
        for (const [chatId, at] of activity)
            this.chatActivity.set(chatId, at);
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
            ...(this.options.surfaceState?.load?.()?.kept !== undefined ? {kept:this.options.surfaceState.load().kept}:{}),
            ...(this.mobileRuntime?.snapshotPreferences?.() ?? {}),
        };
    }
    /** Atomically persist dedup, pending files, queued turns and topic ownership. */
    async persistSurfaceState() {
        this.pruneInactiveChatState();
        const snapshot=this.snapshotSurfaceState();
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
        return this.streaming?.isWorking(chatId) === true ||
            this.chatTasks.has(chatId) ||
            (this.pendingInbound.get(chatId)?.length ?? 0) > 0 ||
            (this.queued.get(chatId)?.length ?? 0) > 0;
    }
    /** Reclaim stale presentation/mention metadata without touching DSH
     *  sessions or recoverable surface work. */
    pruneInactiveChatState() {
        if (this.chatActivity.size <= Bridge.CHAT_STATE_LIMIT)
            return;
        for (const chatId of [...this.chatActivity.keys()]) {
            if (this.chatActivity.size <= Bridge.CHAT_STATE_LIMIT)
                break;
            if (this.chatStateProtected(chatId))
                continue;
            this.chatActivity.delete(chatId);
            this.requesterOpenIds.delete(chatId);
            this.chatTypes.delete(chatId);
            this.ownedThreads.delete(chatId);
            this.queueCards.delete(chatId);
            if (this.options.transport.releaseChatState !== undefined)
                this.options.transport.releaseChatState(chatId);
            else
                this.options.transport.setReplyTarget?.(chatId, undefined);
            const refreshTimer = this.panelRefreshTimers.get(chatId);
            if (refreshTimer !== undefined) {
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
        queued = previous
            .catch(() => { })
            .then(() => this.disposed ? undefined : task())
            .finally(() => {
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
            syncCard: (chatId) => this.streaming.syncCard(chatId),
        };
    }
    /** The StreamingCardHost the streaming controller delegates to: Bridge
     *  owns agent resolution and proactive mentions; the controller owns the
     *  card state machine. */
    streamingHost() {
        const host=this;
        return {
            get mobileRuntime() { return host.mobileRuntime; },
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
            sendLogFile: (chatId) => this.sendLogFile(chatId).then(() => { }),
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
            text: (chatId, text) => this.options.transport.sendText(chatId, text),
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
            sessionVisibility: this.options.sessionVisibility ?? 'all',
            sessionDetail: (chatId, sessionId) => this.sessionDetailView(chatId, sessionId),
            listProjects: (roots) => listProjects(roots),
            repoRoots: this.options.repoRoots ?? [],
            listWorkspaces: async (roots) => {
                const registry = this.options.getWorkspaceRegistry?.();
                if (registry !== undefined && typeof registry.list === 'function') {
                    return listRegisteredWorkspaces(registry);
                }
                this.options.logger.warn('[feishu] workspace registry unavailable; workspace picker degraded to directory discovery');
                return listWorkspaceDirectories(roots, {
                    extraPaths: [
                        ...this.options.sessionMap.favoriteWorkspaces(),
                        ...this.options.sessionMap.recentWorkspaces(12),
                    ],
                });
            },
            workspaceDetail: async (workspaceId) => {
                const registry = this.options.getWorkspaceRegistry?.();
                const workspace = registry?.get?.(workspaceId);
                if (workspace === undefined)
                    return undefined;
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
            canMutateSessions: this.sessionTitleService() !== undefined || this.options.getWorkspaceRegistry?.() !== undefined,
            canForkSessions: this.options.forkSession !== undefined,
        };
    }
    /** The seam every panel action runs against: navigation (the panel
     *  controller), the working-state gate, the command registry, and the
     *  Bridge's business helpers. Actions depend on this interface, never on
     *  Bridge internals (see `panel/actions/PanelAction.ts`). The context is
     *  bound to ONE panel card (`messageId`) — every navigation updates that
     *  card, so tapping an old card updates itself, never a different one. */
    panelContext(messageId) {
        const host=this;
        return {
            services: {
                get mobileRuntime() { return host.mobileRuntime; },
                transport: this.options.transport,
                sessionMap: this.options.sessionMap,
                agentStore: this.options.agentStore,
                logger: this.options.logger,
                defaultCwd: this.options.defaultCwd,
                requireWorkingDir: this.options.requireWorkingDir,
                repoRoots: this.options.repoRoots,
                sessionVisibility: this.options.sessionVisibility ?? 'all',
                sessionTitle: this.sessionTitleService(),
                forkSession: this.options.forkSession,
                getWorkspaceRegistry: this.options.getWorkspaceRegistry,
                permissionPresets: this.permissionPresetsService(),
                planMode: this.planModeService(),
                agentDefaultModel: this.agentDefaultModelService(),
                llm: this.llmService(),
                agentPresets: this.agentPresetsService(),
                listSessions: this.options.listSessions,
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
            parseModelArg: (raw) => parseModelArg(raw),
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
        }
        catch (error) {
            this.dedup.release(message.messageId);
            throw error;
        }
    }
    /** Handle one uniquely claimed message; failures release the claim. */
    async handleClaimedMessage(message) {
        if (!(await this.shouldRespond(message)))
            return;
        this.touchChatState(message.chatId);
        this.configureReplyTarget(message);
        // A known-but-unhandled Feishu message type (folder, sticker, …) gets a
        // loud notice instead of vanishing — the user must learn the bot cannot
        // process it (misconfiguration fails loud). No turn, no pending.
        if (message.unsupportedType !== undefined) {
            this.options.logger.info(`message ${message.messageId}: unsupported type ${message.unsupportedType} (chat ${message.chatId})`);
            await this.options.transport.sendText(message.chatId, t('inbound.unsupportedType', { type: message.unsupportedType }) +
                (message.unsupportedType === 'folder' ? t('inbound.folderNote') : ''));
            return;
        }
        this.lastInboundAtValue = Date.now();
        this.options.logger.info(`inbound message ${message.messageId} in ${message.chatId} (${message.chatType}): ${message.text.slice(0, 80)}`);
        // Feishu renders inline @-mentions as `@<label>` tokens. Strip them
        // before dispatch so "@bot /help" (or a mention mid-text) parses as the
        // slash command instead of falling into the working-directory gate as a
        // plain message. The agent also sees the cleaned text.
        const text = stripBotMention(message.text, message, this.options.transport.getBotOpenId?.());
        const slash = parseSlash(text) ?? parseQuickAction(text);
        if (slash !== undefined) {
            this.options.logger.debug(`message ${message.messageId} -> slash command /${slash.name} (chat ${message.chatId})`);
            await this.handleCommand(message, slash);
            this.schedulePanelRefresh(message.chatId);
            return;
        }
        // Inbound-wait-instruction: a bare attachment message (no text) is
        // registered as pending — every attachment (file OR image, both treated
        // as plain files) lands on disk and a receipt card posts, but NO turn
        // starts. The user's follow-up text message drains the pending list into
        // its turn (the agent then works on the files). Attachment messages
        // cannot carry a mention (Feishu sends them without an input box), so
        // this is also where the mention gate is bypassed for groups — handled
        // in shouldRespond.
        if (text === '' && (message.attachments?.length ?? 0) > 0) {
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
        if (command !== undefined) {
            // The state-machine matrix rule: mutating commands are refused while a
            // turn is running (read-only commands — help/status/sessions — and
            // cancel/group stay available).
            if (this.refuseWhileWorking(message.chatId) &&
                !Bridge.ALLOWED_WHILE_WORKING.has(slash.name)) {
                this.options.logger.debug(`command /${slash.name} refused: a turn is running (chat ${message.chatId})`);
                await this.replyCommandResult(message.chatId, {
                    kind: 'error',
                    text: t('command.error.turnRunning'),
                });
                return;
            }
            const result = await command.handler({
                chatId: message.chatId,
                senderOpenId: message.senderOpenId,
                rawInput: slash.rawInput,
            });
            this.options.logger.debug(`command /${slash.name} (chat ${message.chatId}) -> ${result.kind}`);
            await this.replyCommandResult(message.chatId, result);
            return;
        }
        const line = `/${slash.name}${slash.rawInput}`;
        const sessionId = this.options.sessionMap.get(message.chatId);
        let agent = sessionId === undefined ? undefined : this.options.agentStore.get(sessionId);
        // Plugin-owned DSH commands (for example `/oc`) must work immediately
        // after a workspace/session is selected, even when the Agent has not
        // yet been restored into process memory. Resume/create it lazily just
        // like the built-in command wrappers do.
        if (this.options.executeCommand !== undefined && sessionId !== undefined) {
            if (this.refuseWhileWorking(message.chatId)) {
                await this.replyCommandResult(message.chatId, {
                    kind: 'error',
                    text: t('command.error.turnRunning'),
                });
                return;
            }
            agent ??= await this.ensureAgent(message.chatId);
            const result = await this.options.executeCommand(agent, line);
            if (result !== undefined) {
                this.options.logger.debug(`command ${line} -> dsh passthrough (chat ${message.chatId}) -> ${result.kind}`);
                await this.replyCommandResult(message.chatId, result);
                return;
            }
        }
        if (this.options.unknownCommand === 'passthrough') {
            this.options.logger.debug(`unknown command ${line}: passthrough as a turn`);
            await this.deliverTurn(message);
            return;
        }
        this.options.logger.debug(`unknown command ${line}: replying with help hint`);
        await this.options.transport.sendText(message.chatId, t('command.unknown', { line }));
    }
    /** Send a command result as a text message (empty text posts no message). */
    async replyCommandResult(chatId, result) {
        const text = result.kind === 'error' ? `⚠️ ${result.text}` : result.text;
        if (text !== '')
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
        const text = result.kind === 'error' ? `⚠️ ${result.text}` : result.text;
        if (text === '')
            return;
        const title = result.kind === 'error' ? t('result.failedTitle') : t('card.status.note.done');
        await this.options.transport
            .sendCard(chatId, buildResultCard(title, text, result.kind === 'error'))
            .catch(async (error) => {
            this.options.logger.warn(`result card send failed: ${String(error)}`);
            await this.options.transport.sendText(chatId, text).catch(() => { });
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
    static ALLOWED_WHILE_WORKING = new Set([
        'help',
        'status',
        'feishu-status',
        'schedule',
        'sessions',
        'find-session',
        'cancel',
        'group',
        'model',
        'panel',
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
        if (sessionId === '')
            return false;
        const visibility = this.options.sessionVisibility ?? 'all';
        if (visibility === 'all')
            return true;
        const chatSessionIds = this.options.sessionMap.sessionsFor(chatId);
        if (visibility === 'chat')
            return chatSessionIds.includes(sessionId);
        const currentCwd = this.options.sessionMap.cwdFor(chatId);
        if (currentCwd === undefined || this.options.listSessions === undefined)
            return chatSessionIds.includes(sessionId);
        try {
            const rows = await this.options.listSessions({ includeTitles: false });
            if (rows === undefined)
                return false;
            return filterSessionRowsByScope(rows, 'workspace', {
                chatSessionIds,
                currentCwd,
            }).some((row) => row.sessionId === sessionId);
        }
        catch (error) {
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
            return { kind: 'error', text: t('command.error.turnRunning') };
        }
        if (this.options.sessionMap.get(chatId) === sessionId) {
            return { kind: 'error', text: t('resume.error.sessionBusy', { sessionId }) };
        }
        if (!(await this.canAccessSession(chatId, sessionId))) {
            return { kind: 'error', text: t('resume.error.sessionUnavailable') };
        }
        const agent = this.options.agentStore.get(sessionId);
        if (agent !== undefined && agent.status === 'running') {
            return {
                kind: 'error',
                text: t('resume.error.sessionTurnRunning', { sessionId }),
            };
        }
        let resumedAgent = agent;
        if (resumedAgent === undefined) {
            try { resumedAgent = await this.options.agentStore.resume(sessionId); }
            catch (error) {
                this.options.logger.warn(`resume of session ${sessionId} failed: ${String(error)}`);
                return {kind:'error',text:t('resume.error.failed',{sessionId,detail:String(error)})};
            }
        }
        let adopted = cwd;
        if (adopted === undefined && this.options.listSessions !== undefined) {
            try {
                const rows = await this.options.listSessions({includeTitles:false});
                adopted = rows?.find(row => row.sessionId === sessionId)?.cwd;
            } catch (error) { this.options.logger.warn(`resume cwd lookup failed: ${String(error)}`); }
        }
        try {
            if (adopted !== undefined) await this.options.sessionMap.setCwd(chatId,adopted,{defer:true});
            this.options.sessionMap.set(chatId,sessionId);
            const resumedPreset = this.agentPresetsService()?.composedPreset?.(resumedAgent.ctx);
            if (resumedPreset !== undefined && resumedPreset !== '') this.options.sessionMap.agentPresets.set(chatId,resumedPreset);
            await this.options.sessionMap.persist();
        } catch(error) {
            return {kind:'error',text:`${t('mobile.live.switchFailed')}: ${String(error)}`};
        }
        this.resetChatState(chatId);
        const hint=this.options.sessionMap.cwdFor(chatId)===undefined?t('resume.noCwdHint'):'';
        return {kind:'success',text:t('resume.success',{sessionId})+hint};
    }
    async forkSession(chatId, sessionId, cwd) {
        if (this.refuseWhileWorking(chatId)) {
            return { kind: 'error', text: t('command.error.turnRunning') };
        }
        if (!(await this.canAccessSession(chatId, sessionId))) {
            return { kind: 'error', text: t('resume.error.sessionUnavailable') };
        }
        if (this.options.forkSession === undefined) {
            return { kind: 'error', text: t('panel.action.sessionForkUnavailable') };
        }
        try {
            const childId = await this.options.forkSession(sessionId);
            // The new child did not exist when visibility was checked. Record
            // the relationship before routing it through the shared resume
            // path so chat-scoped deployments can adopt their own fork.
            this.options.sessionMap.rememberSession(chatId, childId);
            const resumed = await this.resumeSession(chatId, childId, cwd);
            if (resumed.kind === 'error')
                return resumed;
            return { kind: 'success', text: t('panel.action.sessionForked', { sessionId: childId }) };
        }
        catch (error) {
            this.options.logger.warn(`session fork failed for ${sessionId}: ${String(error)}`);
            return {
                kind: 'error',
                text: t('panel.action.sessionForkFailed', {
                    message: error instanceof Error ? error.message : String(error),
                }),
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
    async loadSessions(chatId, archived = false, scope = this.options.sessionVisibility ?? 'all', query, listSessions = this.options.listSessions) {
        const configuredVisibility = this.options.sessionVisibility ?? 'all';
        const effectiveScope = effectiveSessionScope(configuredVisibility, scope);
        const scopeOptions = {
            chatSessionIds: this.options.sessionMap.sessionsFor(chatId),
            currentCwd: this.options.sessionMap.cwdFor(chatId),
        };
        let rows;
        let listed;
        if (this.options.listSessions !== undefined) {
            try {
                listed = await listSessions({
                    scope: effectiveScope,
                    ...scopeOptions,
                    ...(typeof query === 'string' && query.trim() !== '' ? { query: query.trim() } : {}),
                });
            }
            catch (error) {
                this.options.logger.warn(`[feishu] session list query failed; falling back to bound sessions: ${String(error)}`);
            }
        }
        if (listed === undefined) {
            this.options.logger.warn('[feishu] listSessions unavailable; /sessions degraded to bound sessions');
            rows = this.boundSessionRows(chatId);
        }
        else {
            const current = this.options.sessionMap.get(chatId);
            rows = listed.map((row) => ({
                ...row,
                current: row.sessionId === current,
            }));
        }
        rows = filterSessionRowsByScope(rows, effectiveScope, scopeOptions);
        // Archive filtering needs the host archive set; without the seam every
        // session is active.
        const archivedIds = await this.loadArchivedSessionIds();
        rows = filterArchivedSessionRows(rows, archivedIds, archived);
        const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
        if (needle !== '') {
            rows = rows.filter((row) => row.sessionId.toLowerCase().includes(needle) ||
                (row.title ?? '').toLowerCase().includes(needle) ||
                (row.cwd ?? '').toLowerCase().includes(needle));
        }
        return rows;
    }
    /** Fallback rows derived only from chat->session bindings (query unavailable/failed). */
    boundSessionRows(chatId) {
        const current = this.options.sessionMap.get(chatId);
        const seen = new Set();
        const bound = [];
        for (const chat of this.options.sessionMap.chats()) {
            const sessionId = this.options.sessionMap.get(chat);
            if (sessionId === undefined || seen.has(sessionId))
                continue;
            seen.add(sessionId);
            bound.push({
                sessionId,
                title: chat === chatId
                    ? t('sessions.degraded.thisChat')
                    : t('sessions.degraded.chat', { chat }),
                cwd: this.options.sessionMap.cwdFor(chat),
                createdAt: 0,
                lastActivityAt: 0,
                live: this.options.agentStore.get(sessionId) !== undefined,
                persisted: false,
                current: sessionId === current,
            });
        }
        return bound;
    }
    /** The host's archived session id set, or empty when the seam is absent. */
    async loadArchivedSessionIds() {
        try {
            const workspace = this.options.getWorkspaceRegistry?.();
            if (workspace === undefined)
                return new Set();
            return new Set(workspace.archivedSessionIds);
        }
        catch (error) {
            this.options.logger.warn(`archived session list failed: ${String(error)}`);
            return new Set();
        }
    }
    /** Build one session's detail view for the panel detail sub-view. */
    async sessionDetailView(chatId, sessionId) {
        // Detail cards can be opened from either the active or archived list.
        // Looking only at the default active view made every archived row turn
        // into an "unknown session" as soon as it was selected.
        const activeRows = await this.loadSessions(chatId, false);
        let row = activeRows?.find((entry) => entry.sessionId === sessionId);
        if (row === undefined) {
            const archivedRows = await this.loadSessions(chatId, true);
            row = archivedRows?.find((entry) => entry.sessionId === sessionId);
        }
        let messageCount = 0;
        let lastSummary;
        let messages = [];
        if (this.options.readSession !== undefined) {
            try {
                const log = await this.options.readSession(sessionId);
                messages = sessionHistoryMessages(log?.events);
                messageCount = messages.length;
                for (let index = messages.length - 1; index >= 0; index -= 1) {
                    const message = messages[index];
                    if (message.role !== 'assistant')
                        continue;
                    if (message.text !== '') {
                        lastSummary = message.text;
                        break;
                    }
                }
            }
            catch (error) {
                this.options.logger.warn(`session detail read failed: ${String(error)}`);
            }
        }
        if (row === undefined)
            return undefined;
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
            archived: archivedIds.has(sessionId),
        };
    }
    /** Export ANY session's log as a file message (session detail action). */
    async exportSessionLog(chatId, sessionId) {
        if (!(await this.canAccessSession(chatId, sessionId))) {
            return { kind: 'error', text: t('resume.error.sessionUnavailable') };
        }
        if (this.options.readSession === undefined) {
            return {
                kind: 'error',
                text: t('command.error.exportUnavailable'),
            };
        }
        try {
            const log = await this.options.readSession(sessionId);
            const transcript = buildSessionExport(log.events);
            const fileName = `session-${sessionId}.md`;
            await this.options.transport.sendFile(chatId, fileName, new TextEncoder().encode(transcript));
            return {
                kind: 'success',
                text: t('command.info.exportedEvents', { count: log.events.length, file: fileName }),
            };
        }
        catch (error) {
            this.options.logger.warn(`session export failed: ${String(error)}`);
            const detail = String(error);
            const scopeHint = detail.includes('im:resource') ? t('inbound.unavailableUploadScope') : '';
            return { kind: 'error', text: t('command.error.exportFailed', { detail }) + scopeHint };
        }
    }
    /** The panel command palette: every surface command as a button, grouped
     *  by category (session → chat → system) so the palette reads as sections
     *  regardless of registration order. */
    panelCommands() {
        // Split the oversized System block into focused groups so no page goes
        // over the 8-button budget (the old page 2 had ten system buttons).
        const categoryOrder = ['session', 'chat', 'config', 'diagnostics', 'system'];
        const configNames = new Set(['model', 'mode', 'permission', 'plan', 'schedule']);
        const diagnosticNames = new Set(['status', 'feishu-status', 'log', 'export']);
        const categoryFor = (command) => {
            if (command.category !== 'system')
                return command.category;
            if (configNames.has(command.name))
                return 'config';
            if (diagnosticNames.has(command.name))
                return 'diagnostics';
            return 'system';
        };
        return [...this.commands.list()]
            .filter((command) => command.hiddenFromPanel !== true)
            .map((command) => ({
            name: command.name,
            buttonLabel: command.buttonLabel ?? command.name,
            category: categoryFor(command),
        }))
            .sort((a, b) => categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category));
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
        if (this.disposed || this.panel.latestPanelCardId(chatId) === undefined)
            return;
        if (this.panelRefreshTimers.has(chatId))
            return;
        const timer = setTimeout(() => {
            this.panelRefreshTimers.delete(chatId);
            if (this.disposed)
                return;
            const messageId = this.panel.latestPanelCardId(chatId);
            if (messageId === undefined)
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
        const running = agent !== undefined && agent.status === 'running';
        const stopped = this.streaming.state(chatId)?.status === 'stopped';
        const output = this.streaming.lastOutput(chatId);
        const statusLine = running
            ? t('panel.cardMenu.running')
            : stopped
                ? t('panel.cardMenu.stopped')
                : output === undefined
                    ? t('panel.cardMenu.idle')
                    : t('panel.cardMenu.ready');
        // The panel carries the chat's session context so a tap always shows
        // which session the buttons act on. An unpinned chat (no /repo or /cd)
        // surfaces the working-directory requirement instead of a fake cwd.
        const sessionId = this.options.sessionMap.get(chatId);
        const pinned = this.options.sessionMap.cwdFor(chatId);
        const cwd = pinned ?? this.options.defaultCwd;
        const contextLine = pinned === undefined && this.options.requireWorkingDir !== false
            ? t('panel.context.noCwd')
            : sessionId === undefined
                ? t('panel.context.noSession', { cwd })
                : t('panel.context.session', { session: sessionId, cwd });
        // Add the live state that the menu command buttons do not show. The
        // panel is a snapshot, so every value comes from current services at
        // render time (and a refresh re-renders it).
        const model = this.currentModelSelection(chatId);
        let permission;
        const permissionService = this.permissionPresetsService();
        if (permissionService !== undefined && agent?.session !== undefined) {
            try {
                const name = permissionService.current(agent.session);
                if (name !== undefined) {
                    const option = permissionService.optionOf(name);
                    permission = permissionPresetLabel(option?.name ?? name);
                }
            }
            catch {
                // Detail is best-effort; the picker still reports its own errors.
            }
        }
        const presetService = this.agentPresetsService();
        let agentPreset;
        if (agent !== undefined) {
            try {
                agentPreset = presetService?.composedPreset?.(agent.ctx);
            }
            catch {
                // Same tolerance as currentAgentPreset().
            }
        }
        agentPreset ??= this.options.sessionMap.agentPresetFor(chatId) ?? this.options.defaultAgentPreset ?? presetService?.defaultId;
        const streamingState = this.streaming.state(chatId);
        const stats = streamingState === undefined ? undefined : this.streaming.sessionStatsFor(chatId);
        const contextPercent = stats?.contextWindow !== undefined &&
            stats?.currentContextTokens !== undefined &&
            stats.contextWindow > 0
            ? Math.min(100, Math.round((stats.currentContextTokens / stats.contextWindow) * 100))
            : undefined;
        const queueCount = this.queued.get(chatId)?.length ?? 0;
        const pendingCount = this.pendingInbound.get(chatId)?.length ?? 0;
        const details = [];
        if (model !== undefined)
            details.push(t('panel.context.model', { model }));
        if (permission !== undefined)
            details.push(t('panel.context.permission', { permission }));
        if (agentPreset !== undefined && agentPreset !== '')
            details.push(t('panel.context.agentPreset', { preset: agentPreset }));
        if (contextPercent !== undefined)
            details.push(t('panel.context.contextUsage', { percent: contextPercent }));
        if (queueCount > 0)
            details.push(t('panel.context.queue', { count: queueCount }));
        if (pendingCount > 0)
            details.push(t('panel.context.pendingAttachments', { count: pendingCount }));
        const fullContextLine = details.length === 0
            ? contextLine
            : `${contextLine}\n${details.join(' · ')}`;
        // Toggle commands show their CURRENT state on the button (plan, model,
        // permission, agent mode), not only a static verb.
        const modelShort = model?.split('/').slice(-1)[0];
        const commands = this.panelCommands().map((command) => {
            if (command.name === 'plan')
                return { ...command, buttonLabel: this.planModeButtonLabel(chatId) };
            if (command.name === 'model' && modelShort !== undefined)
                return { ...command, buttonLabel: `${command.buttonLabel} · ${modelShort}` };
            if (command.name === 'permission' && permission !== undefined)
                return { ...command, buttonLabel: `${command.buttonLabel} · ${permission}` };
            if (command.name === 'mode' && agentPreset !== undefined && agentPreset !== '')
                return { ...command, buttonLabel: `${command.buttonLabel} · ${agentPreset}` };
            return command;
        });
        const currentId = this.options.sessionMap.get(chatId);
        let dashboard;
        if (Array.isArray(recentSessions)) {
            const current = recentSessions.find((row) => row.sessionId === currentId);
            const recent = recentSessions.filter((row) => row.sessionId !== currentId).slice(0, 3);
            if (current !== undefined || recent.length > 0)
                dashboard = { ...(current !== undefined ? { current } : {}), recent };
        }
        return buildPanelCard(`${statusLine}\n${fullContextLine}`, running, commands, page, dashboard);
    }
    /** The plan-mode toggle button label for a chat's current state. */
    planModeButtonLabel(chatId) {
        const planMode = this.planModeService();
        if (planMode === undefined)
            return t('panel.planMode.plan');
        const sessionId = this.options.sessionMap.get(chatId);
        const agent = sessionId === undefined ? undefined : this.options.agentStore.get(sessionId);
        if (agent === undefined)
            return t('panel.planMode.plan');
        const current = planMode.get(agent);
        const active = current.pending ?? current.active;
        return active ? t('panel.planMode.leave') : t('panel.planMode.plan');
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
        // A session-switched model (via `/model`, dsh web parity) takes precedence:
        // applySessionModelSwitch writes `selection.current` into the agent's coupled
        // ref, but the agent's static `options` is NOT mutated, so reading it first
        // would show the pre-switch model (the #40 display bug). Fall back to the
        // agent's static options, then the deployment default.
        const switched = sessionSelection(live?.ctx)?.current;
        if (switched !== undefined) {
            return `${switched.provider}/${switched.model}`;
        }
        if (live?.options?.provider !== undefined && live?.options?.model !== undefined) {
            return `${live.options.provider}/${live.options.model}`;
        }
        const selection = this.agentDefaultModelService()?.currentSelection();
        if (selection === undefined)
            return undefined;
        return `${selection.provider}/${selection.model}`;
    }
    /** Validate and apply a model through DSH's native Session controller. */
    async selectModel(chatId, selection) {
        const defaults = this.agentDefaultModelService();
        if (defaults === undefined)
            throw new Error('agentDefaultModel service unavailable');
        const sessionId = this.options.sessionMap.get(chatId);
        let selected = selection;
        if (sessionId !== undefined) {
            if (this.options.selectModel === undefined)
                throw new Error('sessionController model selection is unavailable');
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
        if (llm === undefined || selection === undefined || llm.resolveModelInfo === undefined) {
            return undefined;
        }
        const slash = selection.indexOf('/');
        if (slash <= 0 || slash === selection.length - 1)
            return undefined;
        const provider = selection.slice(0, slash);
        const model = selection.slice(slash + 1);
        try {
            const info = await llm.resolveModelInfo(provider, model);
            return info.context?.contextWindow;
        }
        catch (error) {
            this.options.logger.warn(`context-window ${chatId}: resolveModelInfo ${selection} failed (${String(error)})`);
            return undefined;
        }
    }
    /**
     * Load the model catalog for the /model picker: every registered provider
     * × its advisory model list (a failing provider catalog is skipped, loud
     * in the log). `undefined` when the llm service is absent.
     */
    async loadModelOptions() {
        const llm = this.llmService();
        if (llm === undefined)
            return undefined;
        const options = [];
        for (const provider of llm.listProviders()) {
            try {
                const models = await llm.listModels(provider.id);
                for (const model of models) {
                    options.push({
                        value: `${provider.id}/${model.id}`,
                        label: `${provider.id} · ${model.name}`,
                        current: false,
                    });
                }
            }
            catch (error) {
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
        if (service !== undefined && live !== undefined) {
            const composed = service.composedPreset?.(live.ctx);
            if (composed !== undefined && composed !== '') {
                await this.options.sessionMap.setAgentPreset(chatId, composed);
                return composed;
            }
        }
        const mapped = this.options.sessionMap.agentPresetFor(chatId);
        if (mapped !== undefined)
            return mapped;
        const sessionId = this.options.sessionMap.get(chatId);
        if (sessionId !== undefined && this.options.agentStore.presetFor !== undefined) {
            try {
                const stored = await this.options.agentStore.presetFor(sessionId);
                if (stored !== undefined && stored !== '') {
                    await this.options.sessionMap.setAgentPreset(chatId, stored);
                    return stored;
                }
            }
            catch (error) {
                this.options.logger.warn(`agent preset lookup for session ${sessionId} failed: ${String(error)}`);
            }
        }
        return this.options.defaultAgentPreset ?? service?.defaultId;
    }
    /** Load every configured Agent preset for the Feishu mode picker. Broken
     *  presets remain visible with their diagnostic, but cannot be selected. */
    async loadAgentPresetOptions(chatId) {
        const service = this.agentPresetsService();
        if (service === undefined)
            return undefined;
        const [presets, current] = await Promise.all([
            service.list(),
            this.currentAgentPreset(chatId),
        ]);
        return presets.map((preset) => ({
            id: preset.id,
            label: preset.name ?? preset.id,
            description: preset.description,
            broken: preset.broken,
            current: preset.id === current,
        }));
    }
    /** Select an Agent preset for subsequent turns. A new session is minted
     *  intentionally: switching the tool/kernel composition inside a session
     *  that already contains tool history is unsafe. The old session stays in
     *  history and can still be resumed. */
    async selectAgentPreset(chatId, presetId) {
        if (this.refuseWhileWorking(chatId))
            return { kind: 'error', text: t('command.error.turnRunning') };
        const service = this.agentPresetsService();
        if (service === undefined)
            return { kind: 'error', text: t('panel.action.agentPresetUnavailable') };
        let preset;
        try {
            preset = await service.resolve(presetId);
        }
        catch {
            return { kind: 'error', text: t('panel.action.agentPresetUnknown', { preset: presetId }) };
        }
        if (preset.broken !== undefined) {
            return {
                kind: 'error',
                text: t('panel.action.agentPresetBroken', {
                    preset: preset.name ?? preset.id,
                    detail: preset.broken,
                }),
            };
        }
        const current = await this.currentAgentPreset(chatId);
        if (current === preset.id)
            return { kind: 'success', text: t('panel.action.agentPresetAlreadySelected', { preset: preset.name ?? preset.id }) };
        await this.options.sessionMap.setAgentPreset(chatId, preset.id);
        await this.options.sessionMap.remint(chatId);
        this.resetChatState(chatId);
        return { kind: 'success', text: t('panel.action.agentPresetSwitched', { preset: preset.name ?? preset.id }) };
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
        if (live !== undefined)
            return live;
        const cwd = this.options.sessionMap.cwdFor(chatId) ?? this.options.defaultCwd;
        try {
            return await this.options.agentStore.resume(sessionId);
        }
        catch (resumeError) {
            this.options.logger.warn(`resume of session ${sessionId} failed: ${String(resumeError)}`);
        }
        try {
            return await this.options.agentStore.create(sessionId, cwd, this.options.sessionMap.agentPresetFor(chatId));
        }
        catch (createError) {
            this.options.logger.error(`session ${sessionId} unusable (${String(createError)}); rebinding a fresh session`);
            const freshId = await this.options.sessionMap.remint(chatId);
            this.resetChatState(chatId);
            return this.options.agentStore.create(freshId, cwd, this.options.sessionMap.agentPresetFor(chatId));
        }
    }
    /** The normal turn flow: session resolution, streaming card, followup. */
    async deliverTurn(message) {
        // A free-text question answer is captured here — the reply is the
        // answer, not a turn (bypasses the working-directory gate).
        if (this.interactions.answerFreeText(message.chatId, message.text, message.senderOpenId)) {
            this.options.logger.debug(`message ${message.messageId}: captured as free-text question answer`);
            return;
        }
        // The working-directory gate: without an explicit /repo pick or /cd the
        // chat is "unavailable" — DSH refuses to work there (user requirement:
        // a new group must choose a repo before any turn runs). The refused
        // message is not remembered as a retry target.
        if (this.options.requireWorkingDir !== false &&
            this.options.sessionMap.cwdFor(message.chatId) === undefined) {
            this.options.logger.debug(`message ${message.messageId}: refused by working-directory gate (no cwd)`);
            await this.panel.openPanelView(message.chatId, {
                kind: 'picker',
                picker: 'workspace',
                page: 0,
            });
            return;
        }
        // The message-queue gate: a message that arrives while a turn is running
        // is NOT delivered as an interrupting turn — it is kept in the surface's
        // OWN queue (never `inbox.nextTurn`, which the agent loop auto-claims at
        // its step boundary and would bypass `deliverTurn`) and surfaced on its OWN
        // queue card. When the owning turn ends the surface delivers it as a normal
        // turn (opening its streaming card). Degrade to a normal turn when no live
        // agent (or no inbox) exists (today's behavior).
        const live = this.liveAgent(message.chatId);
        if (live !== undefined &&
            live.inbox !== undefined &&
            this.streaming.isWorking(message.chatId)) {
            const queue = this.queued.get(message.chatId) ?? [];
            const limit = this.options.maxQueuedTurns ?? Bridge.DEFAULT_MAX_QUEUED_TURNS;
            if (queue.length >= limit) {
                this.options.logger.warn(`message ${message.messageId} refused: queued-turn limit ${limit} reached (chat ${message.chatId})`);
                await this.options.transport.sendText(message.chatId, t('queue.full', { limit }));
                return;
            }
            const queued = createSurfaceUserMessage({
                content: await this.inboundContent(message),
                source: { kind: 'user' },
            });
            const entry = {
                cardMessageId: undefined,
                status: 'queued',
                text: queueMessageText(queued),
                message: queued,
                feishu: message,
            };
            this.queueCardEntries(message.chatId).set(queued.id, entry);
            this.queuedFor(message.chatId).push(entry);
            await this.renderQueueItem(message.chatId, queued.id, entry);
            this.options.logger.debug(`message ${message.messageId} -> queued (chat ${message.chatId})`);
            return;
        }
        this.streaming.rememberPrompt(message.chatId, message.text);
        // Remember the accepted sender and chat type: proactive @-mentions in
        // groups (error notices, approval cards, question cards) target the user
        // who started this turn.
        this.requesterOpenIds.set(message.chatId, message.senderOpenId);
        this.chatTypes.set(message.chatId, message.chatType === 'group' ? 'group' : 'p2p');
        // Inbound media (image/file messages): download and inject BEFORE the
        // turn starts — a broken attachment notices loudly but never wedges the
        // chat (the turn continues, text-only when the attachment failed).
        const content = await this.inboundContent(message);
        // Inbound-wait-instruction: prepend any pending attachments (bare file
        // messages that arrived earlier) so this text message's turn works on
        // them too, in arrival order.
        this.drainPending(message.chatId, content);
        // Two-stage ack stage 1 + the working card state + the card open (the
        // streaming controller's beginTurn; a failed reaction or card post must
        // never block the turn).
        await this.streaming.beginTurn(message.chatId, message.messageId, turnTitle(message.text));
        const sessionId = await this.options.sessionMap.ensure(message.chatId);
        const cwd = this.options.sessionMap.cwdFor(message.chatId) ?? this.options.defaultCwd;
        const agent = await this.resolveAgent(message.chatId, sessionId, cwd);
        this.options.logger.info(`delivering message ${message.messageId} to agent`);
        agent.followup(createSurfaceUserMessage({
            content,
            source: { kind: 'user' },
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
        if (entries === undefined) {
            entries = new Map();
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
        if (queue === undefined) {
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
        if (queue === undefined)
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
        if (entries === undefined)
            return;
        const detachedIds = [...entries]
            .filter(([, entry]) => entry.status === 'sent' ||
            entry.status === 'steering' ||
            entry.status === 'steered' ||
            entry.status === 'removed')
            .map(([itemId]) => itemId);
        const excess = detachedIds.length - Bridge.TERMINAL_QUEUE_CARD_LIMIT;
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
        if (entry.cardMessageId !== undefined) {
            try {
                await this.options.transport.updateCard(entry.cardMessageId, card);
            }
            catch (error) {
                this.options.logger.warn(`queue item card update failed (chat ${chatId}): ${String(error)}`);
            }
            finally {
                this.pruneQueueCards(chatId);
            }
            return;
        }
        try {
            const sent = await this.options.transport.sendCard(chatId, card);
            entry.cardMessageId = sent.messageId;
        }
        catch (error) {
            this.options.logger.warn(`queue item card send failed (chat ${chatId}): ${String(error)}`);
        }
        finally {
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
        // A live agent is needed only for Steer (`agent.steer`); edit/remove act on
        // the surface queue alone and remain usable if the agent disappeared.
        const agent = this.liveAgent(action.chatId);
        if (action.value.kind === 'queue-steer' && agent === undefined) {
            this.options.logger.warn(`queue card action ${action.value.kind} ignored: no live agent for chat ${action.chatId}`);
            return;
        }
        const kind = action.value.kind;
        const id = action.value.id;
        if (id === undefined) {
            this.options.logger.warn(`queue card action ${kind} ignored: missing item id`);
            return;
        }
        const messageId = id;
        // A click on a marker card older than the retention window must not
        // recreate an empty per-chat registry just to report that it is stale.
        const entry = this.queueCards.get(action.chatId)?.get(id);
        if (entry === undefined) {
            this.options.logger.warn(`queue card action ${kind} ignored: unknown item ${id} (chat ${action.chatId})`);
            return;
        }
        // The item is still waiting in the surface queue (pending delivery). Once
        // it leaves (delivered/steered/removed) the action raced the drain.
        const pending = this.queuedItem(action.chatId, messageId) !== undefined;
        switch (kind) {
            case 'queue-steer': {
                // Steer is available only while a turn runs (mirror the web
                // `steer-unavailable` guard); when idle the card renders a disabled
                // hint and this never fires.
                if (!this.streaming.isWorking(action.chatId)) {
                    this.options.logger.info(`queue steer ignored: no turn running (chat ${action.chatId})`);
                    await this.renderQueueItem(action.chatId, id, entry);
                    break;
                }
                if (pending) {
                    // Take the item out of the pending surface queue and steer it into
                    // the running turn. `agent.steer` routes to the next-step boundary,
                    // NOT the next-turn list — so it never auto-claims a streaming card.
                    this.removeQueued(action.chatId, messageId);
                    this.streaming.noteSteer(action.chatId, id);
                    entry.status = 'steering';
                    agent.steer(entry.message);
                    this.options.logger.debug(`queue steer ${id} -> running turn, card steering (chat ${action.chatId})`);
                }
                else {
                    await this.markItemConsumed(action.chatId, id, entry);
                }
                await this.renderQueueItem(action.chatId, id, entry);
                break;
            }
            case 'queue-edit': {
                // Open the inline edit form on THIS card. The item must still be
                // pending; otherwise it raced the drain.
                if (pending) {
                    entry.status = 'editing';
                    this.options.logger.debug(`queue edit open ${id} (chat ${action.chatId})`);
                    await this.renderQueueItem(action.chatId, id, entry);
                }
                else {
                    await this.markItemConsumed(action.chatId, id, entry);
                }
                break;
            }
            case 'queue-edit-submit': {
                const text = action.value.text ?? action.formValue?.text;
                if (text === undefined || text === '') {
                    this.options.logger.warn(`queue edit submit ${id} ignored: no replacement text (chat ${action.chatId})`);
                    await this.renderQueueItem(action.chatId, id, entry);
                    break;
                }
                if (pending) {
                    // Rewrite the queued content but keep the SAME identity — the card's
                    // action buttons reference that stable id, and the pending queue key
                    // stays valid. The re-delivered turn uses the edited content.
                    const stableId = entry.message.id;
                    let replacedPrompt = false;
                    const content = entry.message.content.map((block) => {
                        if (!replacedPrompt && block.type === 'text') {
                            replacedPrompt = true;
                            return { ...block, text };
                        }
                        return block;
                    });
                    if (!replacedPrompt)
                        content.unshift({ type: 'text', text });
                    const rewritten = createSurfaceUserMessage({
                        // Preserve attachment/path notes and every non-text block;
                        // editing changes only the user's leading instruction.
                        content,
                        source: { kind: 'user' },
                    });
                    entry.message = { ...rewritten, id: stableId };
                    entry.text = text;
                    entry.status = 'queued';
                    this.options.logger.debug(`queue edit ${id} -> queued (chat ${action.chatId})`);
                    await this.renderQueueItem(action.chatId, id, entry);
                }
                else {
                    await this.markItemConsumed(action.chatId, id, entry);
                }
                break;
            }
            case 'queue-edit-cancel': {
                entry.status = 'queued';
                this.options.logger.debug(`queue edit cancel ${id} -> queued (chat ${action.chatId})`);
                await this.renderQueueItem(action.chatId, id, entry);
                break;
            }
            case 'queue-remove': {
                if (pending) {
                    this.removeQueued(action.chatId, messageId);
                    entry.status = 'removed';
                    this.options.logger.debug(`queue remove ${id} -> removed (chat ${action.chatId})`);
                    await this.renderQueueItem(action.chatId, id, entry);
                }
                else {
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
        if (entry.status === 'queued' || entry.status === 'editing') {
            entry.status = 'sent';
        }
        await this.options.transport.sendText(chatId, t('queue.alreadyConsumed'));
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
        // Keep the proactive @-mention target for this chat: the queued message's
        // sender started the turn that now runs.
        this.requesterOpenIds.set(chatId, source.senderOpenId);
        this.chatTypes.set(chatId, source.chatType === 'group' ? 'group' : 'p2p');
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
        if (queue === undefined)
            return;
        if (queue.length === 0) {
            this.queued.delete(chatId);
            return;
        }
        const item = queue[0];
        if (item === undefined)
            return;
        if (item.status !== 'queued' && item.status !== 'editing') {
            // A terminal-status item should never sit in the pending queue; drop it.
            queue.shift();
            if (queue.length === 0)
                this.queued.delete(chatId);
            return;
        }
        try {
            await this.deliverQueuedTurn(chatId, item);
            item.status = 'sent';
        }
        catch (error) {
            // Keep the item queued. A transient agent/card failure must not turn a
            // process restart into silent message loss; the next recovery or turn
            // boundary can retry it.
            this.options.logger.error(`queue drain delivery failed: ${String(error)}`);
            item.status = 'queued';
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
        if (entries === undefined || entries.size === 0)
            return;
        // (a) The owning turn ended: release the surface queue in order — the agent
        // loop no longer auto-claims inbox next-turn, so the surface delivers each
        // queued message itself (opening its streaming card).
        if (event.type === 'turn/end') {
            await this.drainQueue(chatId);
        }
        const turnBoundary = event.type === 'turn/start' || event.type === 'turn/end';
        for (const [itemId, entry] of [...entries]) {
            // (b) On a turn boundary the running state flips; keep the pending card's
            // Steer availability accurate (Steer shows only while a turn runs).
            if (turnBoundary && (entry.status === 'queued' || entry.status === 'editing')) {
                await this.renderQueueItem(chatId, itemId, entry);
            }
        }
        // (c) A steered message was consumed into the running turn.
        if (event.type === 'user/message') {
            const itemId = event.data.id;
            const entry = entries.get(itemId);
            if (entry !== undefined && entry.status === 'steering') {
                this.options.logger.debug(`queue steered (chat ${chatId}): message ${itemId} consumed into the turn`);
                entry.status = 'steered';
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
        if (message.text !== '')
            blocks.push({ type: 'text', text: message.text });
        // `attachments` is always present on normalized messages; the guard
        // covers transport-level JSON without the field (defensive only).
        // Every attachment (image or file) is saved as a plain file under the
        // chat's attachment bucket — a Feishu image is just a file to the agent
        // (it reads it with its workspace tools; there is no image content block
        // / visual-input path, per the unified-attachment decision).
        for (const attachment of message.attachments ?? []) {
            await this.inboundFile(message, attachment, blocks);
        }
        if (blocks.length === 0)
            blocks.push({ type: 'text', text: message.text });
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
        }
        catch (error) {
            this.options.logger.warn(`file receipt card failed: ${String(error)}`);
        }
        if (pending.imageAttachment !== undefined)
            blocks.push({ type: 'image', attachment: pending.imageAttachment });
        else if (pending.fileAttachment !== undefined)
            blocks.push({ type: 'file', attachment: pending.fileAttachment });
        blocks.push({
            type: 'text',
            text: pending.savedPath === undefined
                ? `[user sent a file: ${pending.name}]`
                : `[user sent a file: ${pending.name} — saved at ${pending.savedPath}. You can read it with your file tools.]`,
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
            if (attachment.kind === 'image') {
                const downloaded = await this.options.transport.downloadImage(message.messageId, attachment.key);
                const bytes = Buffer.from(downloaded.data);
                head = new Uint8Array(bytes.subarray(0, 16));
                const mediaType = imageMediaType(sniffExtension(head));
                if (mediaType !== undefined && this.options.saveInboundImage !== undefined) {
                    try {
                        imageAttachment = await this.options.saveInboundImage({
                            data: new Uint8Array(bytes),
                            mediaType,
                            name,
                        });
                    }
                    catch (error) {
                        this.options.logger.warn(`inbound image ${attachment.key}: native image admission failed, keeping file fallback (${String(error)})`);
                    }
                }
                // Re-push the head so the save seam's pipeline sees the full body.
                const body = new Readable({ read() { } });
                body.push(head);
                body.push(bytes.subarray(head.length));
                body.push(null);
                stream = body;
                this.options.logger.debug(`inbound image ${attachment.key}: downloaded (${downloaded.data.length} bytes, ${message.chatId})`);
            }
            else {
                const downloaded = await this.options.transport.downloadFile(message.messageId, attachment.key);
                stream = downloaded.stream;
                head = downloaded.head;
                this.options.logger.debug(`inbound file ${attachment.key}: downloaded (${message.chatId})`);
            }
            const save = this.options.saveInboundFile;
            if (save !== undefined) {
                const extension = sniffExtension(head);
                const saved = await save({
                    chatId: message.chatId,
                    appId: this.options.appId ?? 'unknown',
                    attachment,
                    stream,
                    extension,
                });
                savedPath = saved.path;
                fileAttachment = saved.fileAttachment;
                this.options.logger.debug(`inbound file ${attachment.key}: saved to ${saved.path} (${message.chatId})`);
            }
            else {
                this.options.logger.warn(`inbound file ${attachment.key}: save seam absent, name-only note (${message.chatId})`);
            }
        }
        catch (error) {
            this.options.logger.warn(`inbound file ${attachment.key} download failed: ${String(error)}`);
        }
        return { attachment, name, savedPath, imageAttachment, fileAttachment };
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
        // Append this message's attachments to the chat's pending list
        // SYNCHRONOUSLY, before any await: the message channel delivers a burst
        // without awaiting (drainInbox calls the handler back-to-back), so two
        // concurrent bare-file messages must each see the other's entries — a
        // read-then-set around an await would silently drop one of them.
        const pending = this.pendingInbound.get(message.chatId) ?? [];
        const limit = this.options.maxPendingAttachments ?? Bridge.DEFAULT_MAX_PENDING_ATTACHMENTS;
        const attachments = message.attachments ?? [];
        const available = Math.max(0, limit - pending.length);
        const accepted = attachments.slice(0, available);
        const dropped = attachments.length - accepted.length;
        if (dropped > 0) {
            this.options.logger.warn(`message ${message.messageId}: ${dropped} attachment(s) refused because pending limit ${limit} was reached (chat ${message.chatId})`);
            try {
                await this.options.transport.sendText(message.chatId, t('inbound.pendingLimit', { limit, dropped }));
            }
            catch (error) {
                this.options.logger.warn(`pending attachment limit notice failed: ${String(error)}`);
            }
        }
        if (accepted.length === 0)
            return;
        const placeholders = accepted.map((attachment) => ({
            attachment,
            name: attachment.name ?? attachment.key,
            savedPath: undefined,
            imageAttachment: undefined,
            fileAttachment: undefined,
        }));
        pending.push(...placeholders);
        this.pendingInbound.set(message.chatId, pending);
        for (let i = 0; i < placeholders.length; i += 1) {
            const placeholder = placeholders[i];
            if (placeholder === undefined)
                continue;
            const saved = await this.saveInboundFileAttachment(message, placeholder.attachment);
            // Mutate the already-registered entry in place (its position in the
            // list is fixed; a re-set here would race concurrent appends).
            placeholder.name = saved.name;
            placeholder.savedPath = saved.savedPath;
            placeholder.imageAttachment = saved.imageAttachment;
            placeholder.fileAttachment = saved.fileAttachment;
            const count = pending.length;
            this.options.logger.debug(`inbound pending ${placeholder.attachment.kind} ${placeholder.attachment.key}: ${saved.savedPath ?? 'no path'} (${count} pending, chat ${message.chatId})`);
            try {
                await this.options.transport.sendCard(message.chatId, buildInboundFileCard(saved.name, saved.savedPath, count));
            }
            catch (error) {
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
        if (pending === undefined || pending.length === 0)
            return;
        this.pendingInbound.delete(chatId);
        const notes = pending.flatMap((file) => [
            ...(file.imageAttachment === undefined
                ? file.fileAttachment === undefined
                    ? []
                    : [{ type: 'file', attachment: file.fileAttachment }]
                : [{ type: 'image', attachment: file.imageAttachment }]),
            {
                type: 'text',
                text: file.savedPath === undefined
                    ? `[user sent a file: ${file.name}]`
                    : `[user sent a file: ${file.name} — saved at ${file.savedPath}. You can read it with your file tools.]`,
            },
        ]);
        this.options.logger.debug(`inbound pending drained: ${pending.length} file(s) into turn (chat ${chatId})`);
        blocks.unshift(...notes);
    }
    /** Route replies into the accepted Feishu topic when topic mode is active. */
    configureReplyTarget(message) {
        if (message.chatType === 'group' && (this.options.groupMentionMode ?? 'always') === 'topic') {
            this.options.transport.setReplyTarget?.(message.chatId, {
                messageId: message.messageId,
                replyInThread: true,
            });
            return;
        }
        this.options.transport.setReplyTarget?.(message.chatId, undefined);
    }
    /** Whether an inbound reply belongs to a topic previously claimed by the bot. */
    ownsTopic(message) {
        const owned = this.ownedThreads.get(message.chatId);
        if (owned === undefined)
            return false;
        return [message.threadId, message.rootId, message.replyToMessageId]
            .some((id) => id !== undefined && owned.has(id));
    }
    /** Remember every stable identifier available for an accepted topic root. */
    rememberTopic(message) {
        let owned = this.ownedThreads.get(message.chatId);
        if (owned === undefined) {
            owned = new Set();
            this.ownedThreads.set(message.chatId, owned);
        }
        for (const id of [message.messageId, message.threadId, message.rootId, message.replyToMessageId]) {
            if (id !== undefined && id !== '') {
                owned.delete(id);
                owned.add(id);
            }
        }
        while (owned.size > Bridge.THREAD_IDS_PER_CHAT_LIMIT) {
            const oldestId = owned.values().next().value;
            if (oldestId === undefined)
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
        const deniedBy = accessDeniedBy(message.chatId, message.senderOpenId,
            this.options.allowedChats ?? [], this.options.allowedUsers ?? [],
            this.options.allowAll === true);
        if (deniedBy === 'unconfigured') {
            this.options.logger.warn(`ignoring message from chat ${message.chatId}: no allowedChats/allowedUsers configured and allowAll is false (default deny; configure an allowlist or set allowAll: true)`);
            return false;
        }
        if (deniedBy === 'user') {
            this.options.logger.info(`ignoring message from user ${message.senderOpenId}: not in user allowlist`);
            return false;
        }
        if (deniedBy === 'chat') {
            this.options.logger.info(`ignoring message from chat ${message.chatId}: not in chat allowlist`);
            return false;
        }
        if (message.chatType === 'p2p') {
            this.options.logger.debug(`message ${message.messageId}: p2p chat -> respond (no mention gate)`);
            return true;
        }
        // Inbound-wait-instruction: a bare attachment message (no text) bypasses
        // the group mention gate. Feishu sends attachments without an input box,
        // so an @ is physically impossible — gating it would dead-lock group file
        // usage. Registration is pending-only (no work happens), and the follow-up
        // TEXT instruction still passes the gate below, so the gate's safety
        // purpose (the agent never acts without an accepted instruction) holds.
        if (message.text === '' && (message.attachments?.length ?? 0) > 0) {
            this.options.logger.debug(`message ${message.messageId}: bare attachment -> register (mention gate bypassed)`);
            return true;
        }
        const mode = this.options.groupMentionMode ?? 'always';
        const botOpenId = this.options.transport.getBotOpenId();
        const mentioned = botOpenId !== undefined && message.mentions.includes(botOpenId);
        switch (mode) {
            case 'never':
                this.options.logger.debug(`message ${message.messageId}: group mode 'never' -> respond`);
                return true;
            case 'ambient': {
                // Answer un-@ messages, but yield when the message redirects to
                // another specific member (person/bot) without mentioning us.
                const mentionsOther = botOpenId !== undefined && message.mentions.some((id) => id !== botOpenId);
                if (mentionsOther && !mentioned) {
                    this.options.logger.info('ignoring group message: redirect to another member (ambient)');
                    return false;
                }
                this.options.logger.debug(`message ${message.messageId}: group mode 'ambient' -> respond (mentioned=${mentioned})`);
                return true;
            }
            case 'topic': {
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
                if (stats !== undefined && isSoloGroup(stats)) {
                    this.rememberTopic(message);
                    return true;
                }
                this.options.logger.info('ignoring group message: topic is not owned and bot was not mentioned');
                return false;
            }
            case 'always': {
                if (mentioned) {
                    this.options.logger.debug(`message ${message.messageId}: group mode 'always', bot mentioned -> respond`);
                    return true;
                }
                const stats = await this.options.transport.chatStats(message.chatId);
                if (stats !== undefined && isSoloGroup(stats)) {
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
        if (live !== undefined) {
            this.options.logger.debug(`agent resolve ${chatId}: live agent for session ${sessionId}`);
            return live;
        }
        this.options.logger.debug(`agent resolve ${chatId}: session ${sessionId} not live, trying resume`);
        try {
            return await this.options.agentStore.resume(sessionId);
        }
        catch (resumeError) {
            this.options.logger.warn(`resume of session ${sessionId} failed: ${String(resumeError)}`);
        }
        this.options.logger.debug(`agent resolve ${chatId}: resume failed, creating session ${sessionId}`);
        try {
            return await this.options.agentStore.create(sessionId, cwd, this.options.sessionMap.agentPresetFor(chatId));
        }
        catch (createError) {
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
        if (chatId === undefined)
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
        // message-queue: reconcile the per-item queue cards after the event — on
        // `turn/end` the surface drains its own queue (delivering each queued
        // message as its own turn, marking the items `sent`) and a steered
        // message's `user/message` event marks its item `steered`. Best-effort —
        // fires only when a queue-card registry exists for this chat.
        const chatId = this.options.sessionMap.chatFor(sessionId);
        if (chatId !== undefined && this.queueCards.has(chatId)) {
            await this.syncQueueAfterEvent(chatId, event);
        }
        if (chatId !== undefined && (event.type === 'turn/start' || event.type === 'turn/end'))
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
        // The user allowlist gates card buttons too (a button IS a command —
        // everything-is-a-card); an unlisted operator must not stop turns or
        // answer approvals from an allowed chat.
        const allowedUsers = this.options.allowedUsers ?? [];
        const allowedChats = this.options.allowedChats ?? [];
        const deniedBy = cardActionDeniedBy(action, allowedChats, allowedUsers, this.options.allowAll === true);
        if (deniedBy === 'unconfigured') {
            this.options.logger.warn(`ignoring card action from chat ${action.chatId}: no allowedChats/allowedUsers configured and allowAll is false (default deny; configure an allowlist or set allowAll: true)`);
            return;
        }
        if (deniedBy === 'user') {
            this.options.logger.info(`ignoring card action from user ${action.operatorOpenId}: not in user allowlist`);
            return;
        }
        if (deniedBy === 'chat') {
            this.options.logger.info(`ignoring card action from chat ${action.chatId}: not in chat allowlist`);
            return;
        }
        this.touchChatState(action.chatId);
        const kind = action.value.kind;
        this.options.logger.info(`card action ${kind ?? '?'} from ${action.operatorOpenId} in ${action.chatId}`);
        this.options.logger.debug(`card action ${kind ?? '?'} on card ${action.messageId} (chat ${action.chatId})`);
        switch (kind) {
            case 'mobile-open':
            case 'stop':
            case 'copy':
            case 'retry':
            case 'row-details':
            case 'toggle-rows':
            case 'send-produced':
            case 'send-log': {
                // Streaming-card actions are handled by the streaming state
                // machine controller (they mutate the card state).
                await this.streaming.handleStreamingAction(action);
                break;
            }
            case 'repo-pick':
            case 'repo-page':
            case 'workspace-pick':
            case 'workspace-page':
            case 'workspace-find':
            case 'workspace-add':
            case 'workspace-inspect':
            case 'workspace-rename':
            case 'workspace-remove':
            case 'workspace-remove-confirm':
            case 'workspace-favorite-toggle':
            case 'panel':
            case 'panel-page':
            case 'panel-back':
            case 'panel-refresh':
            case 'panel-input-submit':
            case 'panel-confirm':
            case 'command':
            case 'resume-session':
            case 'session-select':
            case 'session-history':
            case 'session-history-page':
            case 'session-switch':
            case 'session-page':
            case 'sessions-archived-toggle':
            case 'session-scope':
            case 'session-find':
            case 'session-rename':
            case 'session-archive':
            case 'session-export':
            case 'session-fork':
            case 'permission-pick':
            case 'model-pick':
            case 'model-page':
            case 'agent-preset-pick':
            case 'agent-preset-page': {
                // Panel actions are Strategy objects dispatched through the
                // registry; the base-class template owns the lifecycle (gate /
                // transition / busy-first operation).
                this.options.logger.debug(`panel action ${kind} on card ${action.messageId} (chat ${action.chatId}) -> registry`);
                await this.panelActions.handle(this.panelContext(action.messageId), action);
                break;
            }
            case 'approval':
            case 'question':
            case 'question-toggle':
            case 'question-submit':
            case 'question-cancel': {
                // Approval/question interactions are handled by the interaction
                // controller (they settle pending card interactions).
                await this.interactions.handleCardAction(action);
                break;
            }
            case 'queue-steer':
            case 'queue-edit':
            case 'queue-edit-submit':
            case 'queue-edit-cancel':
            case 'queue-remove': {
                // Queue-card actions drive each queued item's OWN card state machine
                // (message-queue).
                await this.handleQueueCardAction(action);
                break;
            }
            default: {
                this.options.logger.warn(`unknown card action kind: ${kind ?? '(missing)'}`);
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
            return { kind: 'error', text: t('command.error.logExportDisabled') };
        }
        const file = readLogFile(this.options.dataDir);
        if (!file.ok)
            return { kind: 'error', text: file.error };
        try {
            await this.options.transport.sendFile(chatId, file.name, file.content);
            this.options.logger.info(`log export ${file.name}: ${file.content.length} bytes -> chat ${chatId}`);
            return { kind: 'success', text: t('command.info.logSent', { count: file.content.length }) };
        }
        catch (error) {
            this.options.logger.warn(`log export ${chatId} failed: ${String(error)}`);
            return {
                kind: 'error',
                text: t('command.error.logSendFailedDetail', { detail: String(error) }),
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
            sendLog: (chatId) => bridge.sendLogFile(chatId),
        };
    }
}
