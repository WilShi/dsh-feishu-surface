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
export const INTERACTION_TIMEOUT_MS = 5 * 60_000;
/**
 * The pending-interaction registry. `register` returns a `settle` handle;
 * `resolveOnce` claims the entry and clears its timer, so a late callback is
 * a no-op.
 */
export class InteractionRegistry {
    pending = new Map();
    /**
     * Register a pending interaction.
     * @param id - the request id (approval request id / question id).
     * @param chatId - the chat the card was posted to.
     * @param messageId - the posted card's message id.
     * @param onSettle - called exactly once with the outcome on resolve/timeout.
     * @param timeoutMs - how long to wait before settling `cancelled`.
     */
    register(id, chatId, messageId, ownerOpenId, onSettle, timeoutMs = INTERACTION_TIMEOUT_MS) {
        // A duplicate id supersedes the previous entry (its timer is cleared).
        const previous = this.pending.get(id);
        if (previous !== undefined)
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
        const timer = setTimeout(() => settle('cancelled'), timeoutMs);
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
        if (entry === undefined)
            return false;
        if (entry.chatId !== chatId || entry.messageId !== messageId ||
            (entry.ownerOpenId !== undefined && entry.ownerOpenId !== operatorOpenId))
            return false;
        entry.resolve(outcome);
        return true;
    }
    /** Abort a pending interaction (e.g. the agent's request was cancelled). */
    abort(id, outcome = 'cancelled') {
        const entry = this.pending.get(id);
        if (entry === undefined)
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
        if (entry === undefined)
            return false;
        if (entry.chatId !== chatId ||
            (entry.ownerOpenId !== undefined && entry.ownerOpenId !== operatorOpenId))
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
        if (entry === undefined)
            return false;
        this.pending.set(id, { ...entry, messageId: newMessageId });
        return true;
    }
    /** Whether a callback belongs to the pending card and its initiating user. */
    accepts(id, chatId, messageId, operatorOpenId) {
        const entry = this.pending.get(id);
        return entry !== undefined &&
            entry.chatId === chatId &&
            entry.messageId === messageId &&
            (entry.ownerOpenId === undefined || entry.ownerOpenId === operatorOpenId);
    }
    /** Whether an interaction is still pending. */
    has(id) {
        return this.pending.has(id);
    }
    /** Clear every pending interaction (bridge disposal). */
    dispose() {
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.resolve('cancelled');
        }
        this.pending.clear();
    }
}
