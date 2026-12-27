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
import { createSurfaceUserMessage } from '../user-message.js';
import { t } from '../i18n/index.js';
import { isImagePath, sendFileFromPath } from '../outbound.js';
import { resolveWorkspaceFile } from '../workspace-path.js';
import { assistantText, buildCard, buildRowDetailsCard, } from './render.js';
import { toolRowSummary } from './tool-summary.js';
/** Keep state bounded on a runaway stream; buildCard truncates to 45k chars for the card anyway. */
export const MAX_STREAM_CONTENT_CHARS = 200_000;
export function capStreamContent(text, max = MAX_STREAM_CONTENT_CHARS) {
    return text.length <= max ? text : '…' + text.slice(text.length - max + 1);
}
/** Narrow a session event to the compaction lifecycle (plugin-merged keys). */
function isCompactionLifecycleEvent(event) {
    const type = event.type;
    return type === 'compaction/start' || type === 'compaction/summary' || type === 'compaction/end';
}
/**
 * The `file_path` of a mutation tool call, parsed from its raw arguments JSON.
 * The fs write/edit tools name the target in `file_path` (the schema key the
 * model emits); a read also carries `file_path`, but callers gate on a
 * `meta.diffs` mutation signal, so only write/edit reach this. Returns
 * undefined when the field is absent or the arguments are not JSON.
 */
function filePathFromArguments(args) {
    if (args === undefined || args === '')
        return undefined;
    try {
        const parsed = JSON.parse(args);
        return typeof parsed.file_path === 'string' && parsed.file_path !== ''
            ? parsed.file_path
            : undefined;
    }
    catch {
        return undefined;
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
            cacheWriteTokens: 0,
        },
        contextWindow: undefined,
        currentContextTokens: undefined,
    };
}
/** Sum one assistant step's `TokenUsage` (absent fields add nothing) into the
 *  session accumulator. `usage` is the `assistant/message` event's optional
 *  `usage` field, absent when the adapter reported none. */
function accumulateTokenUsage(stats, usage) {
    if (typeof usage !== 'object' || usage === null)
        return;
    const u = usage;
    const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    stats.tokenUsage.inputTokens += num(u.inputTokens);
    stats.tokenUsage.outputTokens += num(u.outputTokens);
    stats.tokenUsage.cacheReadTokens += num(u.cacheReadTokens);
    stats.tokenUsage.cacheWriteTokens += num(u.cacheWriteTokens);
    // Track the CURRENT context size (the latest request's full input) for the
    // context-occupancy group. `inputTokens` + `cacheReadTokens` is the context
    // THAT request carried (un-cached + cached prefix), unlike the cumulative
    // sum above.
    const context = num(u.inputTokens) + num(u.cacheReadTokens);
    if (context > 0)
        stats.currentContextTokens = context;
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
export function friendlyTurnError(error) {
    const code = error.code ?? '';
    const message = error.message.trim();
    // This is a UX/UI hook — NOT a curated friendly copy. For now it returns the
    // provider's raw `code: message` so the card is honest and diagnosable; a
    // future UX pass decides how errors map to friendly copy and how the text is
    // written. Here we only guarantee it never surfaces a meaningless empty
    // string (a turn failure must always show something concrete).
    if (code !== '' && message !== '')
        return `${code}: ${message}`;
    if (code !== '')
        return code;
    if (message !== '')
        return message;
    return t('error.unspecified');
}
const MAX_TITLE_CHARS = 40;
/** Monotonic counter for think-row ids (stable across the turn). */
let thinkRowSeq = 0;
/**
 * Derive the card title for a turn from the user's message.
 * @param text - the inbound user message.
 * @returns a single-line title capped at {@link MAX_TITLE_CHARS}.
 */
export function turnTitle(text) {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    return oneLine.length <= MAX_TITLE_CHARS ? oneLine : `${oneLine.slice(0, MAX_TITLE_CHARS)}…`;
}
/** Append a row, or update it in place when it already exists (by id). */
function upsertRow(state, row) {
    const index = state.rows.findIndex((existing) => existing.id === row.id);
    if (index >= 0)
        state.rows[index] = row;
    else
        state.rows.push(row);
}
/** Open a think row if reasoning is streaming and none is open. */
function ensureThinkRow(state, id) {
    if (state.openThinkId !== undefined)
        return;
    state.openThinkId = id;
    upsertRow(state, { kind: 'think', id, text: '', settled: false });
}
/** Settle the open think row (reasoning for this block ended). */
function settleOpenThink(state) {
    if (state.openThinkId === undefined)
        return;
    const id = state.openThinkId;
    state.openThinkId = undefined;
    const index = state.rows.findIndex((row) => row.id === id);
    if (index >= 0 && state.rows[index]?.kind === 'think') {
        state.rows[index] = { ...state.rows[index], settled: true };
    }
}
/**
 * The streaming-card state machine controller. One instance per bridge;
 * state is per-chat.
 */
export class StreamingCardController {
    host;
    /** The authoritative streaming-card state per chat (the state machine). */
    cardStates = new Map();
    /** Session-scoped cumulative usage per chat, folded from the event stream.
     *  Deliberately OUTSIDE `cardStates` so it survives `cardStates.set` (a new
     *  turn re-creates the card state but must NOT reset the cumulative usage —
     *  it mirrors the web whole-log `sessionStats`, which is session-scoped). */
    sessionStatsByChat = new Map();
    lastPrompts = new Map();
    lastOutputs = new Map();
    /** Pending two-stage ack reaction per chat (message id + reaction id). */
    pendingReactions = new Map();
    /** Steered message ids per chat awaiting the agent's `user/message` event
     *  (message-queue). When the driver consumes a steered message at a step
     *  boundary it emits a `user/message`; the id here lets the trace add a
     *  steering row exactly where it was injected. */
    pendingSteers = new Map();
    /** Frozen final renders of FINISHED streaming cards, keyed by their OWN
     *  message id, newest-last per chat: expand/collapse on a historical card
     *  must retarget THAT card — a real report had it cross-wired to whichever
     *  card was latest. The card callback always carries the clicked message
     *  id (`context.open_message_id`), so the lookup is exact. Bounded per
     *  chat; a restart drops the renders and such clicks are logged and
     *  ignored (fails loud in FEISHU_DEBUG). */
    finishedRenders = new Map();
    /** Insertion order per chat for bounding {@link finishedRenders}. */
    finishedOrder = new Map();
    /** Latest live assistant-stream attempt per chat (`agent/assistant-stream`):
     *  the attempt id plus its revision, so a replayed frame from an older
     *  revision of the same attempt is dropped instead of appended twice. */
    liveAttempts = new Map();
    constructor(host) {
        this.host = host;
    }
    /** Whether a turn is actively running for the chat (the working gate). */
    isWorking(chatId) {
        return this.cardStates.get(chatId)?.status === 'working';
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
        if (stats === undefined) {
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
        // The pending ack reaction belongs to a turn that is being discarded;
        // drop the tracking entry (the stale emoji may remain on the old
        // message — cosmetic only).
        this.pendingReactions.delete(chatId);
        // Any steered message awaiting its consuming `user/message` event is
        // being discarded with the conversation.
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
        if (set === undefined) {
            set = new Set();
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
        // A new turn starts a new live stream: forget the previous turn's attempt
        // baseline so a stale high revision can never suppress its frames.
        this.liveAttempts.delete(chatId);
        this.host.logger.debug(`streaming beginTurn ${chatId}: message ${messageId} '${title}' (two-stage ack stage 1)`);
        const reactionId = await this.host.transport
            .addReaction(messageId, this.reactionEmojis().received)
            .catch((error) => {
            this.host.logger.warn(`received reaction failed: ${String(error)}`);
            return undefined;
        });
        this.pendingReactions.set(chatId, { messageId, reactionId });
        this.cardStates.set(chatId, {
            title,
            content: '',
            rows: [],
            openThinkId: undefined,
            status: 'working',
            collapsed: true,
            stopRequested: false,
            producedPaths: [],
            errorText: undefined,
        });
        try {
            await this.host.cards.open(chatId, title);
        }
        catch (error) {
            this.host.logger.warn(`streaming card unavailable, continuing text-only: ${String(error)}`);
        }
    }
    /** Resolved reaction emojis (config overrides, botmux defaults). */
    reactionEmojis() {
        const reactions = this.host.reactions;
        return {
            received: reactions?.received ?? 'GoGoGo',
            done: reactions?.done ?? 'DONE',
            error: reactions?.error ?? 'ERROR',
            stopped: reactions?.stopped ?? 'ERROR',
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
        if (state === undefined)
            return;
        if (state.status === 'working') {
            this.host.cards.patch(chatId, this.snapshot(chatId, state));
            return;
        }
        const messageId = this.host.cards.lastMessageId(chatId);
        if (messageId === undefined)
            return;
        const snapshot = this.snapshot(chatId, state);
        // Freeze the terminal render under its own message id so a click on
        // THIS card later toggles THIS card (historical expand/collapse).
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
        if (messageId === undefined)
            return;
        this.rememberFinishedRender(chatId, messageId, this.snapshot(chatId, state));
    }
    /** Record/refresh the frozen render for one finished card, bounded. */
    rememberFinishedRender(chatId, messageId, snapshot) {
        let perChat = this.finishedRenders.get(chatId);
        let order = this.finishedOrder.get(chatId);
        if (perChat === undefined || order === undefined) {
            perChat = new Map();
            order = [];
            this.finishedRenders.set(chatId, perChat);
            this.finishedOrder.set(chatId, order);
        }
        if (!order.includes(messageId)) {
            order.push(messageId);
            while (order.length > StreamingCardController.FINISHED_RENDER_LIMIT) {
                const evicted = order.shift();
                if (evicted !== undefined)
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
        if (frozen === undefined)
            return false;
        const flipped = { ...frozen, collapsed: !frozen.collapsed };
        this.finishedRenders.get(chatId)?.set(messageId, flipped);
        this.host.logger.debug(`streaming toggle-rows ${chatId}: historical card ${messageId} -> ${flipped.collapsed ? 'collapsed' : 'expanded'}`);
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
            ...(state.errorText !== undefined ? { errorText: state.errorText } : {}),
        };
    }
    /** Resolve action data by the exact card that was clicked, preferring its final render over a later live turn. */
    actionSnapshot(chatId, messageId) {
        const frozen=this.finishedRenders.get(chatId)?.get(messageId); if(frozen !== undefined)return frozen;
        if (this.host.cards.lastMessageId(chatId) === messageId) {
            const state = this.cardStates.get(chatId);
            return state === undefined ? undefined : this.snapshot(chatId, state);
        }
        return this.finishedRenders.get(chatId)?.get(messageId);
    }
    /**
     * Two-stage ack, stage 2: remove the received reaction and add the
     * terminal one (done / error / stopped). Best-effort; failures log only.
     */
    async ackTurnEnd(chatId, status) {
        const pending = this.pendingReactions.get(chatId);
        if (pending === undefined)
            return;
        this.pendingReactions.delete(chatId);
        const terminal = status === 'done'
            ? this.reactionEmojis().done
            : status === 'stopped'
                ? this.reactionEmojis().stopped
                : this.reactionEmojis().error;
        if (pending.reactionId !== undefined) {
            await this.host.transport
                .removeReaction(pending.messageId, pending.reactionId)
                .catch((error) => {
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
        if (chatId === undefined) {
            this.host.logger.debug(`streaming assistant-stream ${frame.type} from session ${sessionId}: no chat mapped, ignored`);
            return;
        }
        const state = this.cardStates.get(chatId);
        if (state === undefined || state.status !== 'working')
            return;
        if (frame.type === 'start') {
            // A start frame opens a new live publication and always resets the
            // baseline: a replacement restarts `revision`, so comparing it against
            // the previous stream's revision would drop the whole new attempt.
            this.liveAttempts.set(chatId, { attempt: frame.attemptId, revision: frame.revision });
            this.host.logger.debug(`streaming assistant-stream start ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision} turn ${frame.turn} step ${frame.step}`);
            return;
        }
        const live = this.liveAttempts.get(chatId);
        if (live !== undefined && frame.attemptId === live.attempt && frame.revision < live.revision) {
            this.host.logger.debug(`streaming assistant-stream ${frame.type} ${chatId}: stale revision ${frame.revision} < ${live.revision}, ignored`);
            return;
        }
        this.liveAttempts.set(chatId, { attempt: frame.attemptId, revision: frame.revision });
        if (frame.type === 'end') {
            // Reasoning belongs to one attempt: close the think row at its end so
            // the next attempt (or the settled message) opens a fresh one.
            settleOpenThink(state);
            this.host.logger.debug(`streaming assistant-stream end ${chatId}: attempt ${String(frame.attemptId)} rev ${frame.revision}`);
            this.syncCard(chatId);
            return;
        }
        const chunk = frame.chunk;
        if (chunk === undefined)
            return;
        if (chunk.type === 'text-delta') {
            state.content = capStreamContent(state.content + (chunk.text ?? ''));
            this.syncCard(chatId);
        }
        else if (chunk.type === 'reasoning-delta') {
            // One think row per reasoning block; deltas append to the open row.
            if (state.openThinkId === undefined) {
                thinkRowSeq += 1;
                ensureThinkRow(state, `think-${thinkRowSeq}`);
            }
            const id = state.openThinkId;
            const index = state.rows.findIndex((row) => row.id === id);
            if (index >= 0 && state.rows[index]?.kind === 'think') {
                const row = state.rows[index];
                state.rows[index] = { ...row, text: row.text + (chunk.text ?? '') };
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
        if (chatId === undefined) {
            this.host.logger.debug(`streaming event ${event.type} from session ${sessionId}: no chat mapped, ignored`);
            return;
        }
        this.host.logger.debug(`streaming event ${event.type} from session ${sessionId} -> chat ${chatId}`);
        // Compaction lifecycle (a /compact transaction, not a turn) is handled
        // BEFORE the working-state gate because it owns its card lifecycle: the
        // card opens at compaction/start (immediate feedback for the button tap)
        // and finalizes at compaction/end. Without this, the checkpoint
        // `user/message` (plugin source 'compact') opened a card that nothing
        // ever closed — the chat stayed "working" forever and every later
        // command was refused with "a turn is running — stop it first."
        // (user report).
        if (isCompactionLifecycleEvent(event)) {
            await this.handleCompactionEvent(chatId, event);
            return;
        }
        let state = this.cardStates.get(chatId);
        if (state === undefined || state.status !== 'working') {
            // Agent-initiated turn (e.g. a fired schedule reminder): the agent
            // injected a user message whose source is a plugin. User-initiated
            // turns always carry a working card state already (set by beginTurn
            // before any event), so a card-less chat receiving a plugin-sourced
            // user message is the surface's cue to open a fresh card — otherwise
            // the reminder's response would render nowhere.
            if (event.type === 'user/message' &&
                event.data.source?.kind === 'plugin' &&
                typeof event.data.source.plugin === 'string') {
                const plugin = event.data.source.plugin;
                this.host.logger.debug(`streaming agent-initiated card for chat ${chatId}: plugin '${plugin}'`);
                const title = plugin === 'schedule'
                    ? t('controller.reminder.title')
                    : plugin === 'compact'
                        ? t('controller.info.compacting')
                        : `⏰ ${plugin} notification`;
                this.cardStates.set(chatId, {
                    title,
                    content: '',
                    rows: [],
                    openThinkId: undefined,
                    status: 'working',
                    collapsed: true,
                    stopRequested: false,
                    producedPaths: [],
                    errorText: undefined,
                });
                try {
                    await this.host.cards.open(chatId, title);
                }
                catch (error) {
                    this.host.logger.warn(`agent-initiated card unavailable: ${String(error)}`);
                }
                state = this.cardStates.get(chatId);
            }
            if (state === undefined || state.status !== 'working') {
                this.host.logger.debug(`streaming event ${event.type} for chat ${chatId}: ${state === undefined ? 'no card state' : `state is '${state.status}'`}`);
                return;
            }
        }
        switch (event.type) {
            case 'user/message': {
                // A user-role message on the model-visible surface. This is only a
                // STEERING injection when it arrives mid-turn AND we were the ones
                // who steered it (message-queue): the bridge registered the id via
                // noteSteer when the user clicked Steer. Add a steering row to the
                // trace so the user sees where their steered message was injected.
                const steered = this.pendingSteers.get(chatId)?.delete(event.data.id) === true;
                if (steered) {
                    this.host.logger.debug(`streaming steering ${chatId}: message ${event.data.id} injected at step boundary`);
                    settleOpenThink(state);
                    upsertRow(state, {
                        kind: 'steering',
                        id: event.data.id,
                        text: assistantText(event.data.content),
                    });
                    this.syncCard(chatId);
                }
                break;
            }
            case 'turn/start': {
                // Session-scoped turn accounting mirrors the web whole-log
                // `sessionStats`; it is NOT reset per turn.
                const stats = this.sessionStatsFor(chatId);
                stats.turnCount += 1;
                this.host.logger.debug(`streaming turn/start ${chatId}: turn ${event.data.turn}`);
                // Best-effort: resolve the chat's model context window once per turn
                // to feed the context-occupancy group. Non-blocking — a failure just
                // leaves `contextWindow` undefined (the group is omitted).
                if (this.host.resolveContextWindow !== undefined) {
                    const cwd = this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd;
                    void this.host
                        .resolveContextWindow(chatId, sessionId, cwd)
                        .then((window) => {
                        if (window !== undefined) {
                            stats.contextWindow = window;
                            if (state.status === 'working')
                                this.syncCard(chatId);
                        }
                    })
                        .catch((error) => {
                        this.host.logger.warn(`streaming context-window ${chatId}: resolve failed (${String(error)})`);
                    });
                }
                break;
            }
            case 'assistant/attempt': {
                // A failed/retried/cancelled attempt that committed no surface
                // message. It carries its own stream records but contributes no
                // model-visible content, so the card keeps the live text it already
                // streamed (the settle path below overwrites content on success).
                settleOpenThink(state);
                this.host.logger.debug(`streaming assistant/attempt ${chatId}: turn ${event.data.turn} step ${event.data.step} streamed no surface message`);
                this.syncCard(chatId);
                break;
            }
            case 'tool/call': {
                settleOpenThink(state);
                this.sessionStatsFor(chatId).toolCount += 1;
                this.host.logger.debug(`streaming tool/call ${chatId}: ${event.data.name} (${event.data.callId})`);
                const cwd = this.host.sessionMap.cwdFor(chatId) ?? this.host.defaultCwd;
                upsertRow(state, {
                    kind: 'tool',
                    id: event.data.callId,
                    name: event.data.name,
                    status: 'running',
                    // The summary derives from the FULL arguments before truncation —
                    // a long command must never render as its raw JSON envelope.
                    summary: toolRowSummary(event.data.name, event.data.arguments, cwd),
                    args: event.data.arguments,
                    result: '',
                });
                this.syncCard(chatId);
                break;
            }
            case 'tool/result': {
                const resultText = assistantText(event.data.message.content[0]?.content ?? []);
                const status = event.data.error !== undefined ? 'error' : 'done';
                this.host.logger.debug(`streaming tool/result ${chatId}: call ${event.data.message.content[0]?.toolCallId ?? t('panel.view.unknownSession')} -> ${status}`);
                // Find the correlated tool row (also the create-fallback path source).
                const index = state.rows.findIndex((row) => row.kind === 'tool' && row.id === event.data.message.content[0]?.toolCallId);
                const target = index >= 0
                    ? index
                    : (() => {
                        // Fall back to the last running tool row when the result does
                        // not carry a correlating call id.
                        for (let i = state.rows.length - 1; i >= 0; i -= 1) {
                            const row = state.rows[i];
                            if (row?.kind === 'tool' && row.status === 'running')
                                return i;
                        }
                        return -1;
                    })();
                const callRow = target >= 0 ? state.rows[target] : undefined;
                // Turn-produced files (path-level parity with the DSH web row). The
                // web derives produced paths from a mutation tool's render intent
                // (diff / generic+edit → `locations[].path`), which is browser-only.
                // The host-visible analogue: the fs write/edit mutation tools persist
                // a `meta.diffs` KEY on `tool/result` — a non-empty array for an
                // update/overwrite, an empty one for a new-file CREATE. Reads carry a
                // window/snippet meta (NO diffs key) and deletes/terminals carry none,
                // so a `meta.diffs` key (even empty) is the mutation signal. For an
                // empty `diffs` (a create) the path is not in meta, so derive it from
                // the correlated `tool/call` arguments' `file_path` — matching the
                // web's `presentCall.locations` exactly.
                const meta = event.data.meta;
                if (meta !== undefined && Array.isArray(meta.diffs)) {
                    let path;
                    if (meta.diffs.length > 0) {
                        const first = meta.diffs[0];
                        if (typeof first?.path === 'string' && first.path !== '')
                            path = first.path;
                    }
                    else {
                        // New-file create: no diff basis, so `meta.diffs` is empty. The
                        // path rides the tool/call arguments (`file_path`).
                        path = filePathFromArguments(callRow?.args);
                    }
                    if (path !== undefined && path !== '' && !state.producedPaths.includes(path)) {
                        state.producedPaths.push(path);
                        this.host.logger.debug(`streaming produced-file ${chatId}: ${path} (${state.producedPaths.length} total)`);
                    }
                }
                if (target >= 0 && state.rows[target]?.kind === 'tool') {
                    const row = state.rows[target];
                    state.rows[target] = {
                        ...row,
                        status,
                        result: resultText,
                    };
                }
                this.syncCard(chatId);
                break;
            }
            case 'assistant/message': {
                settleOpenThink(state);
                state.content = capStreamContent(assistantText(event.data.message.content));
                const stats = this.sessionStatsFor(chatId);
                stats.stepCount += 1;
                accumulateTokenUsage(stats, event.data.usage);
                this.syncCard(chatId);
                break;
            }
            case 'turn/end': {
                const status = event.data.reason.kind === 'error'
                    ? 'error'
                    : event.data.reason.kind === 'aborted'
                        ? 'stopped'
                        : 'done';
                if (event.data.reason.kind === 'error') {
                    const error = event.data.reason.error;
                    this.host.logger.error(`turn failed: ${error.code}: ${error.message}`);
                    state.errorText = friendlyTurnError(error);
                    // A corrupt persisted log breaks every turn that resumes it; rebind
                    // the chat to a fresh session so the next message starts clean.
                    if (error.message.includes('corrupt session log')) {
                        this.host.logger.warn(`session log for chat ${chatId} is corrupt; rebinding a fresh session`);
                        await this.host.sessionMap.remint(chatId);
                    }
                }
                else {
                    this.host.logger.info(`turn completed for chat ${chatId}`);
                }
                settleOpenThink(state);
                // working → done|stopped|error: the state stays in the map (the
                // card keeps its rows/content for the ⋯ buttons and re-sync); only
                // status moves.
                state.status = status;
                state.stopRequested = false;
                // Stage the terminal snapshot from the authoritative state, then
                // finalize flushes it. (finalize alone only renders when a pending
                // snapshot exists — after the last working patch was flushed there
                // is none, and the card would keep the stale working render.)
                this.host.cards.patch(chatId, this.snapshot(chatId, state));
                await this.host.cards.finalize(chatId, status);
                this.captureFinishedRender(chatId, state);
                // Navigation is independent; show it only if completion succeeded, and never wait on a guide for the reply settlement.
                if (status !== 'error' && state.content.trim() !== '')void this.host.mobileRuntime?.offerGuide(chatId).catch(error=>this.host.logger.warn(`mobile guide entry: ${String(error)}`));
                // Two-stage ack, stage 2: swap 👀 for the terminal emoji.
                await this.ackTurnEnd(chatId, status);
                const finalText = state.content.trim();
                if (finalText !== '')
                    this.lastOutputs.set(chatId, finalText);
                // The card holds the full answer and finalizes in place; the initial
                // card send already notified, so a completed or stopped turn sends no
                // second bubble. Failures keep a notice — a broken turn must not go
                // unnoticed. A stopped turn's '⏹ Stopping…' was already sent by the
                // stop action; the card's '⏹ Stopped' is the terminal state.
                if (status === 'error') {
                    // Proactive @ of the requester in groups: a broken turn must not
                    // go unnoticed, and the group must know WHOSE turn failed. The
                    // notice always carries the concrete reason (never a dead "see the
                    // card"): `state.errorText` is guaranteed non-empty by
                    // `friendlyTurnError`.
                    await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t('error.turnFailed', {
                        error: state.errorText ?? t('error.unknown'),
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
            case 'compaction/start': {
                let state = this.cardStates.get(chatId);
                if (state === undefined || state.status !== 'working') {
                    state = {
                        title: t('controller.info.compacting'),
                        content: '',
                        rows: [],
                        openThinkId: undefined,
                        status: 'working',
                        collapsed: true,
                        stopRequested: false,
                        producedPaths: [],
                        errorText: undefined,
                    };
                    this.cardStates.set(chatId, state);
                    try {
                        await this.host.cards.open(chatId, t('controller.info.compacting'));
                    }
                    catch (error) {
                        this.host.logger.warn(`compaction card unavailable: ${String(error)}`);
                    }
                }
                break;
            }
            case 'compaction/summary': {
                const state = this.cardStates.get(chatId);
                if (state !== undefined && state.status === 'working') {
                    state.content = capStreamContent(typeof event.data.summary === 'string' ? event.data.summary : '');
                    this.syncCard(chatId);
                }
                break;
            }
            case 'compaction/end': {
                const state = this.cardStates.get(chatId);
                if (state !== undefined && state.status === 'working') {
                    // The seam appends compaction/end on success AND failure (a failed
                    // close carries `error`) — either way the surface must finalize:
                    // a compaction transaction is not a turn, so no turn/end follows.
                    const failed = event.data.error !== null && typeof event.data.error === 'object';
                    const status = failed ? 'error' : 'done';
                    if (failed) {
                        const message = event.data.error?.message ?? undefined;
                        if (state.content.trim() === '') {
                            state.content =
                                message !== undefined && typeof message === 'string'
                                    ? `⚠️ ${message}`
                                    : t('controller.error.compactionFailed');
                        }
                    }
                    state.status = status;
                    state.stopRequested = false;
                    this.host.cards.patch(chatId, this.snapshot(chatId, state));
                    await this.host.cards.finalize(chatId, status);
                    this.captureFinishedRender(chatId, state);
                    await this.ackTurnEnd(chatId, status);
                    const finalText = state.content.trim();
                    if (finalText !== '')
                        this.lastOutputs.set(chatId, finalText);
                    if (status === 'error') {
                        // A failed compaction must not go unnoticed (same rule as a
                        // failed turn).
                        await this.host.transport.sendText(chatId, `${this.host.textMentionFor(chatId)}${t('controller.error.compactionFailedDetails')}`);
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
            case 'mobile-open': {
                const runtime = this.host.mobileRuntime;
                if (runtime === undefined) return;
                const state = this.cardStates.get(action.chatId);
                const record = state?.status === 'working' && this.host.cards.lastMessageId(action.chatId) === action.messageId ? state : this.finishedRenders.get(action.chatId)?.get(action.messageId);
                if (!record || record !== state && record.status === 'working')return;
                return runtime.home(action.chatId);
            }
            case 'stop': {
                if (this.host.cards.lastMessageId(action.chatId) !== action.messageId ||
                    !this.isWorking(action.chatId)) {
                    this.host.logger.info(`stop ignored for stale card ${action.messageId} in ${action.chatId}`);
                    await this.host.transport.sendText(action.chatId, t('controller.error.noTurnToStop'));
                    return;
                }
                const sessionId = this.host.sessionMap.get(action.chatId);
                const agent = sessionId === undefined ? undefined : this.host.agentStore.get(sessionId);
                if (agent === undefined) {
                    // No session mapping or no attached agent (e.g. the plugin
                    // restarted and the card is stale): surface that instead of
                    // silently ignoring the tap.
                    this.host.logger.info(`stop for chat ${action.chatId}: no live agent (stale card or restarted)`);
                    await this.host.transport.sendText(action.chatId, t('controller.error.noSessionToStop'));
                    return;
                }
                if (agent.status !== 'running') {
                    // The DSH web Stop cancels a running turn; an idle agent has
                    // nothing to cancel (agent.cancel is a no-op then — sending
                    // "Stopping…" with no follow-up read as a hang, user report).
                    this.host.logger.info(`stop for chat ${action.chatId}: agent idle, nothing to stop`);
                    await this.host.transport.sendText(action.chatId, t('controller.error.noTurnToStop'));
                    return;
                }
                // The same cancel the DSH web Stop button issues (session.cancel →
                // agent.cancel({kind:'user'}, {keepInbox:true})): abort the active
                // turn/driver. keepInbox preserves queued work for the next turn.
                agent.cancel({ kind: 'user' }, { keepInbox: true });
                this.host.logger.info(`stop requested for chat ${action.chatId}`);
                // The card carries the acknowledgment: mark it Stopping and
                // re-render — no separate text bubble (user report: the standalone
                // '⏹ Stopping…' message was unnecessary).
                const state = this.cardStates.get(action.chatId);
                if (state !== undefined && state.status === 'working') {
                    state.stopRequested = true;
                    this.syncCard(action.chatId);
                }
                return;
            }
            case 'copy': {
                const output = this.actionSnapshot(action.chatId, action.messageId)?.content?.trim();
                if (output !== undefined && output !== '') {
                    if (output.length > 20_000) {
                        await this.host.transport.sendFile(action.chatId, 'dsh-answer.txt', new TextEncoder().encode(output));
                    }
                    else {
                        await this.host.transport.sendText(action.chatId, output);
                    }
                }
                else {
                    // A silent no-op reads as broken (user report pattern).
                    await this.host.transport.sendText(action.chatId, t('controller.info.nothingToCopy'));
                }
                return;
            }
            case 'retry': {
                if (this.isWorking(action.chatId)) {
                    await this.host.transport.sendText(action.chatId, t('command.error.turnRunning'));
                    return;
                }
                const prompt = this.actionSnapshot(action.chatId, action.messageId)?.prompt;
                if (prompt === undefined || prompt === '') {
                    await this.host.transport.sendText(action.chatId, t('controller.info.nothingToRetryHint'));
                    return;
                }
                // No working-directory gate here: an unpinned chat can never have a
                // remembered prompt (turns are refused before lastPrompts is set), so
                // the "Nothing to retry" branch above is the only reachable path.
                const sessionId = await this.host.sessionMap.ensure(action.chatId);
                const cwd = this.host.sessionMap.cwdFor(action.chatId) ?? this.host.defaultCwd;
                const agent = await this.host.resolveAgent(action.chatId, sessionId, cwd);
                this.cardStates.set(action.chatId, {
                    title: turnTitle(prompt),
                    content: '',
                    rows: [],
                    openThinkId: undefined,
                    status: 'working',
                    collapsed: true,
                    stopRequested: false,
                    producedPaths: [],
                    errorText: undefined,
                });
                try {
                    await this.host.cards.open(action.chatId, turnTitle(prompt));
                }
                catch (error) {
                    this.host.logger.warn(`retry card unavailable, continuing text-only: ${String(error)}`);
                }
                agent.followup(createSurfaceUserMessage({
                    content: [{ type: 'text', text: prompt }],
                    source: { kind: 'user' },
                }));
                return;
            }
            case 'row-details': {
                const id = action.value.id;
                const row = (this.actionSnapshot(action.chatId, action.messageId)?.rows ?? []).find((r) => r.id === id);
                if (row === undefined) {
                    this.host.logger.warn(`row details for unknown id ${id}`);
                    return;
                }
                await this.host.transport.sendCard(action.chatId, buildRowDetailsCard(row));
                // The state machine's single render path re-asserts the streaming
                // card after the callback (botmux rule: Lark can restore the
                // pre-click card, dropping the expanded view).
                this.syncCard(action.chatId);
                return;
            }
            case 'toggle-rows': {
                // The callback's message id names the card that was clicked. The
                // LIVE card (the chat's current authoritative state) toggles through
                // the single render path; a HISTORICAL card flips its own frozen
                // final render — NEVER the latest card by accident (cross-wiring
                // bug), so an unretained id is logged and ignored.
                const liveMessageId = this.host.cards.lastMessageId(action.chatId);
                if (liveMessageId !== action.messageId) {
                    if (this.toggleHistoricalCard(action.chatId, action.messageId))
                        return;
                    this.host.logger.warn(`toggle-rows ${action.chatId}: unretained card ${action.messageId} (not the live ${liveMessageId ?? 'none'}) — ignored`);
                    return;
                }
                // Flip the collapsed bit on the authoritative state, then re-render
                // through the single path. Whether the turn is live or finished is
                // syncCard's concern — no per-case patching.
                const state = this.cardStates.get(action.chatId);
                if (state !== undefined) {
                    state.collapsed = !state.collapsed;
                    this.syncCard(action.chatId);
                }
                else {
                    this.host.logger.warn(`toggle-rows ${action.chatId}: no state for live card ${action.messageId}`);
                }
                return;
            }
            case 'send-produced': {
                // A produced-file chip: send the file to the chat via the outbound
                // transport (image extension -> image message, otherwise file). This
                // does NOT mutate card state — the card stays terminal. Best-effort;
                // an unreadable file fails loud to the user. `path` is cwd-relative.
                const path = action.value.path;
                if (typeof path !== 'string' || path === '') {
                    this.host.logger.warn(`send-produced ${action.chatId}: missing path`);
                    return;
                }
                const snapshot = this.actionSnapshot(action.chatId, action.messageId);
                if (snapshot === undefined || !(snapshot.producedPaths ?? []).includes(path)) {
                    this.host.logger.warn(`send-produced ${action.chatId}: path does not belong to card ${action.messageId}`);
                    await this.host.transport.sendText(action.chatId, t('outbound.producedSendFailed', {
                        path,
                        message: 'file is not attached to this card',
                    }));
                    return;
                }
                // The produced path from `meta.diffs[].path` is ABSOLUTE (the fs
                // write/edit tools report the resolved path); accept an absolute path
                // as-is and only join a relative one onto the pinned cwd. Never re-join
                // an absolute path (double-prefix bug, #31).
                const cwd = this.host.sessionMap.cwdFor(action.chatId) ?? this.host.defaultCwd;
                try {
                    const filePath = await resolveWorkspaceFile(cwd, path);
                    const sent = await sendFileFromPath(this.host.transport, action.chatId, filePath, isImagePath(path));
                    this.host.logger.debug(`send-produced ${action.chatId}: sent ${sent.kind} ${path} (${sent.bytes} bytes)`);
                }
                catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    this.host.logger.warn(`send-produced ${action.chatId} ${path}: failed (${msg})`);
                    await this.host.transport.sendText(action.chatId, t('outbound.producedSendFailed', { path, message: msg }));
                }
                return;
            }
            case 'send-log': {
                // Error-card "Export log": ship the dsh-feishu log to the chat so the
                // user can forward it to the admin. Does NOT mutate card state.
                this.host.logger.debug(`send-log ${action.chatId}: exporting the dsh-feishu log`);
                try {
                    await this.host.sendLogFile(action.chatId);
                }
                catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    this.host.logger.warn(`send-log ${action.chatId}: failed (${msg})`);
                    await this.host.transport.sendText(action.chatId, t('controller.error.logSendFailed', { message: msg }));
                }
                return;
            }
            default:
                // Not a streaming-card action (panel/approval/question) — ignore.
                return;
        }
    }
}
