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
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
/**
 * The file-channel in-memory transport.
 */
export class MemoryTransport {
    handler;
    actionHandler;
    timer = null;
    botOpenId;
    stats;
    seededAttachments;
    replyTargets = new Map();
    seq = 0;
    inboxDir;
    actionsDir;
    outboxDir;
    pollIntervalMs;
    malformedInputGraceMs;
    malformedInbox = new Map();
    malformedActions = new Map();
    constructor(options) {
        this.inboxDir = join(options.dir, 'inbox');
        this.actionsDir = join(options.dir, 'actions');
        this.outboxDir = join(options.dir, 'outbox');
        this.pollIntervalMs = options.pollIntervalMs ?? 200;
        this.malformedInputGraceMs = Math.max(1000, this.pollIntervalMs * 5);
        this.botOpenId = options.botOpenId;
        this.stats = options.chatStats;
        this.seededAttachments = options.attachments ?? new Map();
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
        return { chatId: `oc_group_${name.replace(/[^a-z0-9_-]/gi, '')}` };
    }
    /** Create the directories and begin polling the inbox and actions. */
    async start() {
        mkdirSync(this.inboxDir, { recursive: true });
        mkdirSync(this.actionsDir, { recursive: true });
        mkdirSync(this.outboxDir, { recursive: true });
        // Loader reloads construct a new transport over the same wire
        // directory. Continue after the largest durable record so a reload
        // cannot overwrite earlier end-to-end evidence or reuse card ids.
        for (const file of readdirSync(this.outboxDir)) {
            if (!file.endsWith('.json'))
                continue;
            try {
                const record = JSON.parse(readFileSync(join(this.outboxDir, file), 'utf8'));
                if (Number.isSafeInteger(record?.seq) && record.seq > this.seq)
                    this.seq = record.seq;
            }
            catch {
                // Malformed diagnostic output is ignored and never rewritten.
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
        this.handler = undefined;
        this.actionHandler = undefined;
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
        if (target === undefined)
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
        this.record({ kind: 'text', chatId, text });
    }
    /** Record a file send in the outbox (the integration-test /export seam).
     *  `content` is the raw bytes (binary-safe). */
    async sendFile(chatId, fileName, content) {
        this.record({ kind: 'file', chatId, fileName, content: [...content] });
    }
    /** Test-only path upload seam mirroring the real streaming transport. */
    async sendFilePath(chatId, fileName, path) {
        await this.sendFile(chatId, fileName, new Uint8Array(readFileSync(path)));
    }
    /** Record an image send in the outbox (the send_file tool's image path). */
    async sendImage(chatId, fileName, bytes) {
        this.record({ kind: 'image', chatId, fileName, content: [...bytes] });
    }
    /** Test-only image path upload seam. */
    async sendImagePath(chatId, fileName, path) {
        await this.sendImage(chatId, fileName, new Uint8Array(readFileSync(path)));
    }
    /** Record a reaction add (two-stage ack seam). */
    async addReaction(messageId, emojiType) {
        const reactionId = `reaction-${++this.seq}`;
        this.record({
            kind: 'reaction',
            messageId,
            emojiType,
            action: 'add',
            reactionId,
        });
        return reactionId;
    }
    /** Record a reaction remove (two-stage ack seam). */
    async removeReaction(messageId, reactionId) {
        this.record({ kind: 'reaction', messageId, action: 'remove', reactionId });
    }
    /** Record a card send; the created message id is the outbox seq. */
    async sendCard(chatId, card) {
        const messageId = `mem-${++this.seq}`;
        this.record({ kind: 'card', chatId, messageId, card });
        return { messageId };
    }
    /** Record a card update in the outbox. */
    async updateCard(messageId, card) {
        this.record({ kind: 'patch', messageId, card });
    }
    /** Record a message recall in the outbox. */
    async deleteMessage(messageId) {
        this.record({ kind: 'delete', messageId });
    }
    /** Resolve an inbound image's bytes from the seeded attachment map. */
    async downloadImage(_messageId, key) {
        const seeded = this.seededAttachments.get(key);
        if (seeded === undefined) {
            throw new Error(`memory transport: no seeded image for key ${key}`);
        }
        return { data: seeded.data, mediaType: seeded.mediaType ?? 'image/png' };
    }
    /** Stream an inbound file from the seeded attachment map. The head (first
     *  16 bytes, or the whole file when smaller) is returned separately and
     *  re-pushed into the stream, mirroring the Lark transport's shape. */
    async downloadFile(_messageId, key) {
        const seeded = this.seededAttachments.get(key);
        if (seeded === undefined) {
            throw new Error(`memory transport: no seeded file for key ${key}`);
        }
        const data = Buffer.from(seeded.data);
        const head = new Uint8Array(data.subarray(0, 16));
        // Re-push the head so the caller's downstream pipe sees the full body.
        const stream = new Readable({ read() { } });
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
            files = readdirSync(this.outboxDir).filter((file) => file.endsWith('.json'));
        }
        catch {
            return [];
        }
        return files
            .map((file) => {
            try {
                return JSON.parse(readFileSync(join(this.outboxDir, file), 'utf8'));
            }
            catch {
                return undefined;
            }
        })
            .filter((record) => record !== undefined)
            .sort((a, b) => a.seq - b.seq);
    }
    /** Deliver every pending inbox file to the handler, then remove it. */
    drainInbox() {
        let files;
        try {
            files = readdirSync(this.inboxDir).filter((file) => file.endsWith('.json'));
        }
        catch {
            return;
        }
        for (const file of files) {
            const path = join(this.inboxDir, file);
            let message;
            try {
                message = JSON.parse(readFileSync(path, 'utf8'));
            }
            catch {
                if (!this.shouldDropMalformed(path, this.malformedInbox))
                    continue;
                rmSync(path, { force: true });
                continue;
            }
            this.malformedInbox.delete(path);
            try {
                this.handler?.(message);
            }
            catch {
                // A test handler failure consumes this synthetic delivery once.
            }
            finally {
                rmSync(path, { force: true });
            }
        }
    }
    /** Deliver every pending action file to the handler, then remove it. */
    drainActions() {
        let files;
        try {
            files = readdirSync(this.actionsDir).filter((file) => file.endsWith('.json'));
        }
        catch {
            return;
        }
        for (const file of files) {
            const path = join(this.actionsDir, file);
            let action;
            try {
                action = JSON.parse(readFileSync(path, 'utf8'));
            }
            catch {
                if (!this.shouldDropMalformed(path, this.malformedActions))
                    continue;
                rmSync(path, { force: true });
                continue;
            }
            this.malformedActions.delete(path);
            try {
                this.actionHandler?.(action);
            }
            catch {
                // A test handler failure consumes this synthetic delivery once.
            }
            finally {
                rmSync(path, { force: true });
            }
        }
    }
    /** Retain a possibly half-written JSON file briefly, then discard it. */
    shouldDropMalformed(path, seen) {
        const now = Date.now();
        const firstSeen = seen.get(path);
        if (firstSeen === undefined) {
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
        const target = 'chatId' in record ? this.replyTargets.get(record.chatId) : undefined;
        const full = { ...record, ...(target === undefined ? {} : { replyTarget: target }), seq: this.seq, at: Date.now() };
        writeFileSync(join(this.outboxDir, `${String(this.seq).padStart(6, '0')}.json`), JSON.stringify(full), 'utf8');
    }
}
/** Create a file-channel memory transport. */
export function createMemoryTransport(options) {
    return new MemoryTransport(options);
}
