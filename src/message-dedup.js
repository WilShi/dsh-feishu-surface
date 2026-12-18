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
export class MessageDeduplicator {
    capacity;
    seen = new Set();
    committed = new Set();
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
            if (evicted !== undefined)
                this.seen.delete(evicted);
            if (evicted !== undefined)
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
            if (typeof messageId === 'string' && messageId !== '')
                if (this.claim(messageId))
                    this.commit(messageId);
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
}
