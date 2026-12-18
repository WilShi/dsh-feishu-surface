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
import { buildCard } from './render.js';
/** Default attempts after a failed patch before the snapshot is given up. */
const DEFAULT_MAX_RETRIES = 4;
/** Retry backoff never exceeds this. */
const DEFAULT_MAX_RETRY_DELAY_MS = 5000;
/** Global update budget across chats (Feishu's update channels share one quota). */
const DEFAULT_GLOBAL_INTERVAL_MS = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Manages one active streaming card per chat.
 */
export class StreamingCardManager {
    transport;
    active = new Map();
    /** The most recently opened card's message id per chat, kept after the
     *  card retires so the bridge can still re-render it (e.g. the rows
     *  collapse toggle on a finished card). */
    lastMessageIds = new Map();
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
        this.logger = options.logger ?? { warn: () => { }, debug: () => { } };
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
        if (stale !== undefined) {
            this.logger.debug(`streaming open ${chatId}: finalizing stale card ${stale.messageId} first`);
            await this.finalize(chatId, 'done');
        }
        const card = buildCard({ title, content: '', rows: [], status: 'working' });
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
            lastSent: undefined,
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
        if (card === undefined || card.closed) {
            this.logger.debug(`streaming patch ${chatId}: ignored (${card === undefined ? 'no active card' : 'card closed'})`);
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
        if (card === undefined || card.closed)
            return;
        card.closed = true;
        this.logger.debug(`streaming finalize ${chatId}: card ${card.messageId} -> ${status}`);
        if (card.pending !== null) {
            card.pending = { ...card.pending, status };
        }
        // If a flush is already running, it will see the terminal pending
        // snapshot and drain it before its promise settles. Awaiting the same
        // promise gives finalize a real completion barrier (previously
        // flush() returned immediately when flushing, letting active.delete
        // race the final patch).
        if (card.flushing && card.flushPromise !== null)
            await card.flushPromise;
        else if (card.pending !== null)
            await this.flush(card);
        this.active.delete(chatId);
    }
    /** Discard the active card without further patching. */
    close(chatId) {
        const card = this.active.get(chatId);
        if (card === undefined)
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
        const run = this.drain(card)
            .catch((error) => { this.logger.warn(`streaming card flush crashed (continuing): ${String(error)}`); })
            .finally(() => {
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
            // Reserve this slot across chats before any await so two chats
            // cannot both fire their updates in the same tick.
            this.globalNextAt = Date.now() + this.globalIntervalMs;
            const startedAt = Date.now();
            try {
                this.logger.debug(`streaming patch ${card.chatId}: card ${card.messageId} -> ${snapshot.status} (${snapshot.content.length} chars, ${snapshot.rows.length} rows)`);
                await this.transport.updateCard(card.messageId, payload);
                card.lastSent = serialized;
                card.failures = 0;
                card.nextAttemptAt = startedAt + this.throttleMs;
            }
            catch (error) {
                card.failures += 1;
                if (card.failures > this.maxRetries) {
                    this.logger.warn(`streaming card patch failed after ${card.failures} attempts, giving up: ${String(error)}`);
                    card.failures = 0;
                    card.nextAttemptAt = 0;
                    // A newer snapshot may have arrived while the failed call was
                    // in flight; if so keep it, otherwise this snapshot is lost.
                    if (card.pending === null)
                        break;
                    continue;
                }
                // Keep the failed snapshot only when no newer snapshot superseded it.
                if (card.pending === null)
                    card.pending = snapshot;
                const delay = Math.min(
                    this.maxRetryDelayMs,
                    Math.max(this.throttleMs, 100) * 2 ** (card.failures - 1),
                );
                card.nextAttemptAt = Date.now() + delay;
                this.logger.warn(`streaming card patch failed (retry ${card.failures}/${this.maxRetries} in ${delay}ms, continuing): ${String(error)}`);
            }
        }
    }
}
