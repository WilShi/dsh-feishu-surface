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
import { PassThrough } from 'node:stream';
import { createReadStream } from 'node:fs';
import { Client, EventDispatcher, WSClient, } from '@larksuiteoapi/node-sdk';
import { createProxyNetwork } from './proxy.js';
import { serializePost } from './rich-text.js';
/** A failed Feishu API call (non-zero `code`). */
export class FeishuApiError extends Error {
    operation;
    code;
    constructor(operation, code, message) {
        super(`feishu ${operation} failed: ${message} (code ${code})`);
        this.name = 'FeishuApiError';
        this.operation = operation;
        this.code = code;
    }
}
/** Strip `<at …>name</at>` mention placeholders from Feishu text content. */
const MENTION_PATTERN = /<at[^>]*>.*?<\/at>/g;
/** Message types the surface understands; everything else is ignored.
 *  Feishu uses `media` for video messages. `video` is retained as a
 *  compatibility alias for older/test transports. */
const SUPPORTED_MESSAGE_TYPES = new Set(['text', 'image', 'file', 'post', 'media', 'video', 'audio']);
/**
 * Feishu `message_type` values the platform defines but this surface does
 * NOT handle. Instead of silently dropping them (a user sending a folder or
 * sticker would get zero feedback), they normalize into a message carrying
 * `unsupportedType` so the bridge can reply with a loud notice. Unknown
 * types (not in this set either) stay ignored — no invented feedback.
 */
const KNOWN_UNSUPPORTED_MESSAGE_TYPES = new Set([
    'folder',
    'sticker',
    'share_chat',
    'share_user',
    'system',
    'merge',
    'merge_forward',
    'interactive',
    'card',
    'share_group_chat',
    'share_user_card',
    'cloud_file',
    'calendar',
    'location',
]);
/** Parse an image/file message's content JSON into its attachment, or
 *  `undefined` when the content is malformed. */
function parseAttachment(content, messageType) {
    try {
        const parsed = JSON.parse(content);
        if (messageType === 'image') {
            const key = parsed.image_key;
            if (typeof key === 'string' && key !== '')
                return { kind: 'image', key };
            return undefined;
        }
        const key = parsed.file_key;
        if (typeof key === 'string' && key !== '') {
            const name = parsed.file_name;
            return { kind: 'file', key, ...(typeof name === 'string' && name !== '' ? { name } : {}) };
        }
        return undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * Normalize a raw Feishu `im.message.receive_v1` payload into a surface
 * message, or `undefined` when the message is not a supported type.
 * Pure function — unit-testable without any SDK connection.
 * @param data - the raw event payload.
 * @returns the normalized message, or `undefined` to ignore.
 */
export function normalizeMessageEvent(data) {
    const message = data.message;
    if (!SUPPORTED_MESSAGE_TYPES.has(message.message_type)) {
        // A known-but-unhandled Feishu type (folder, sticker, …) is surfaced as
        // an unsupported-type notice instead of vanishing; unknown types are
        // still ignored.
        if (KNOWN_UNSUPPORTED_MESSAGE_TYPES.has(message.message_type)) {
            return {
                messageId: message.message_id,
                chatId: message.chat_id,
                chatType: message.chat_type === 'group' ? 'group' : 'p2p',
                senderOpenId: data.sender?.sender_id?.open_id ?? '',
                text: '',
                attachments: [],
                mentions: [],
                mentionTokens: [],
                unsupportedType: message.message_type,
                ...(message.root_id === undefined ? {} : { rootId: message.root_id }),
                ...(message.thread_id === undefined ? {} : { threadId: message.thread_id }),
                ...(message.parent_id === undefined ? {} : { replyToMessageId: message.parent_id }),
                createdAt: Number(message.create_time) || Date.now(),
            };
        }
        return undefined;
    }
    const senderOpenId = data.sender?.sender_id?.open_id ?? '';
    let text = '';
    let attachments = [];
    if (message.message_type === 'text') {
        try {
            const parsed = JSON.parse(message.content);
            text = parsed.text ?? '';
        }
        catch {
            return undefined;
        }
        text = text.replace(MENTION_PATTERN, ' ').replace(/\s+/g, ' ').trim();
    }
    else if (message.message_type === 'post') {
        // Rich text: serialize the inline element order into a markdown-ish
        // string with `<image N>` / `<video N>` placeholders, plus the ordered
        // attachment list. Malformed content degrades to a loud-ignored message
        // (the raw JSON is never delivered to the agent as text).
        const serialized = serializePost(message.content);
        if (serialized === undefined) {
            // Loud log at the transport boundary (no logger here — the bridge
            // logs dropped messages; return undefined to ignore).
            return undefined;
        }
        text = serialized.text;
        attachments = [...serialized.attachments];
    }
    else {
        const attachment = parseAttachment(message.content, message.message_type);
        // A malformed image/file content (no key) is not a usable message.
        if (attachment === undefined)
            return undefined;
        attachments = [attachment];
    }
    return {
        messageId: message.message_id,
        chatId: message.chat_id,
        chatType: message.chat_type === 'group' ? 'group' : 'p2p',
        senderOpenId,
        text,
        attachments,
        mentions: (message.mentions ?? [])
            .map((mention) => mention.id?.open_id)
            .filter((id) => id !== undefined && id !== ''),
        mentionTokens: (message.mentions ?? []).flatMap((mention) => {
            const key = mention.key;
            if (typeof key !== 'string' || key === '')
                return [];
            const openId = mention.id?.open_id;
            const name = mention.name;
            return [{
                    key,
                    ...(typeof openId === 'string' && openId !== '' ? { openId } : {}),
                    ...(typeof name === 'string' && name !== '' ? { name } : {}),
                }];
        }),
        ...(message.root_id === undefined ? {} : { rootId: message.root_id }),
        ...(message.thread_id === undefined ? {} : { threadId: message.thread_id }),
        ...(message.parent_id === undefined ? {} : { replyToMessageId: message.parent_id }),
        createdAt: Number(message.create_time) || Date.now(),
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
export function parseBotOpenId(response) {
    const body = response;
    const openId = body.bot?.open_id ?? body.data?.open_id;
    return openId !== undefined && openId !== '' ? openId : undefined;
}
/**
 * Normalize a raw `card.action.trigger` payload into a surface action, or
 * `undefined` when no actionable payload is present. Message/chat ids may be
 * nested under `context` (current v2 shape) or at the root (fallback).
 * Pure function — unit-testable without any SDK connection.
 * @param data - the raw card callback payload.
 * @returns the normalized action, or `undefined` to ignore.
 */
export function normalizeCardAction(data) {
    const messageId = data.context?.open_message_id ?? data.open_message_id;
    const chatId = data.context?.open_chat_id ?? data.open_chat_id;
    const operatorOpenId = data.operator?.open_id ?? '';
    const value = data.action?.value;
    if (messageId === undefined ||
        chatId === undefined ||
        typeof value !== 'object' ||
        value === null) {
        return undefined;
    }
    const rawForm = data.action?.form_value;
    const formValue = typeof rawForm === 'object' && rawForm !== null
        ? rawForm
        : undefined;
    const option = data.action?.option;
    return {
        messageId,
        chatId,
        operatorOpenId,
        value: value,
        ...(option !== undefined ? { option } : {}),
        ...(formValue !== undefined ? { formValue } : {}),
    };
}
/**
 * The Feishu transport: long-connection receive + API send/update.
 */
export class LarkTransport {
    client;
    ws;
    dispatcher = new EventDispatcher({});
    handler;
    actionHandler;
    logger;
    botOpenIdValue;
    statsCache = new Map();
    /** Per-chat reply target used by topic mode. */
    replyTargets = new Map();
    /** Live long-connection state, maintained by the WSClient callbacks. */
    connectionStateValue = 'reconnecting';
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
            handshakeTimeoutMs: 15_000,
            httpInstance,
            agent,
            onReady: () => {
                this.connectionStateValue = 'ready';
                this.logger?.info('feishu long connection ready');
                this.logger?.debug('transport ws state -> ready');
            },
            onError: (error) => {
                this.connectionStateValue = 'error';
                this.logger?.error(`feishu long connection failed: ${error.message}`);
                this.logger?.debug(`transport ws state -> error: ${error.message}`);
            },
            onReconnecting: () => {
                this.connectionStateValue = 'reconnecting';
                this.logger?.warn('feishu long connection reconnecting');
                this.logger?.debug('transport ws state -> reconnecting');
            },
            onReconnected: () => {
                this.connectionStateValue = 'ready';
                this.logger?.info('feishu long connection reconnected');
                this.logger?.debug('transport ws state -> ready (reconnected)');
            },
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
            'im.message.receive_v1': (data) => {
                const message = normalizeMessageEvent(data);
                if (message !== undefined)
                    this.handler?.(message);
                return undefined;
            },
            'card.action.trigger': (data) => {
                const action = normalizeCardAction(data);
                if (action !== undefined)
                    this.actionHandler?.(action);
                // ACK with no UI update. Returning undefined produces a code-only
                // response the Feishu client rejects as an invalid ACK (botmux
                // lesson: the client can then re-render the card to a stale state —
                // exactly the "card reverted to working after opening details" bug).
                return {};
            },
            });
            this.dispatcherRegistered = true;
        }
        // Resolve identity before accepting events. Otherwise a group message
        // arriving during startup can fail the mention gate even though it
        // explicitly addresses the bot.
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
    async createGroup(name, memberOpenIds) {
        const response = await this.client.im.v1.chat.create({
            data: {
                name,
                user_id_list: [...memberOpenIds],
                ...(memberOpenIds.length > 0 ? { owner_id: memberOpenIds[0] } : {}),
            },
            params: { user_id_type: 'open_id' },
        });
        this.assertOk(response, 'im.v1.chat.create');
        const chatId = response.data?.chat_id;
        if (chatId === undefined) {
            throw new FeishuApiError('im.v1.chat.create', -1, 'response carried no chat_id');
        }
        return { chatId };
    }
    /** Fetch and cache the bot's own open id (`bot/v3/info`). */
    async resolveBotOpenId() {
        const response = await this.client.request({
            method: 'GET',
            url: '/open-apis/bot/v3/info',
        });
        const code = response?.code ?? -1;
        if (code !== 0) {
            throw new FeishuApiError('bot.v3.info', code, response?.msg ?? 'unknown error');
        }
        const openId = parseBotOpenId(response);
        if (openId !== undefined) {
            this.botOpenIdValue = openId;
            this.logger?.debug(`bot open id resolved: ${openId}`);
        }
        else {
            // Fail loud: the group mention gate needs the bot's own open id to tell
            // "the bot was mentioned" apart from "someone else was mentioned". A
            // bot whose id cannot be resolved leaves every group @-mention looking
            // like a plain message under `always`/`topic` modes.
            this.logger?.warn('bot/v3/info succeeded but carried no bot open id — group mention detection is disabled');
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
        if (cached !== undefined && Date.now() - cached.at < 5 * 60_000)
            return cached.stats;
        try {
            const response = await this.client.im.v1.chat.get({ path: { chat_id: chatId } });
            const code = response.code ?? -1;
            if (code !== 0)
                return undefined;
            const userCount = Number(response.data?.user_count);
            const botCount = Number(response.data?.bot_count);
            if (!Number.isFinite(userCount) || !Number.isFinite(botCount))
                return undefined;
            const stats = { userCount, botCount };
            this.statsCache.set(chatId, { stats, at: Date.now() });
            return stats;
        }
        catch {
            return undefined;
        }
    }
    /** Disconnect the long connection. */
    async stop() {
        const wasRunning = this.running;
        this.running = false;
        this.lifecycleGeneration++;
        this.handler = undefined;
        this.actionHandler = undefined;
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
        if (target === undefined)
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
        await this.createMessage(chatId, 'text', JSON.stringify({ text }));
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
            data: { file_type: 'stream', file_name: fileName, file },
        });
        // im.v1.file.create returns the data directly (`{file_key} | null`).
        const fileKey = uploaded === null ? undefined : uploaded.file_key;
        if (fileKey === undefined) {
            throw new FeishuApiError('im.v1.file.create', -1, 'response carried no file_key');
        }
        await this.createMessage(chatId, 'file', JSON.stringify({ file_key: fileKey }));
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
            data: { image_type: 'message', image },
        });
        // im.v1.image.create returns the image_key directly.
        const imageKey = uploaded === null ? undefined : uploaded.image_key;
        if (imageKey === undefined) {
            throw new FeishuApiError('im.v1.image.create', -1, 'response carried no image_key');
        }
        await this.createMessage(chatId, 'image', JSON.stringify({ image_key: imageKey }));
    }
    /** Add an emoji reaction to a message (two-stage ack). */
    async addReaction(messageId, emojiType) {
        this.logger?.debug(`transport addReaction ${messageId}: ${emojiType}`);
        const response = await this.client.im.v1.messageReaction.create({
            data: { reaction_type: { emoji_type: emojiType } },
            path: { message_id: messageId },
        });
        this.assertOk(response, 'im.v1.message.reaction.create');
        return response.data?.reaction_id;
    }
    /** Remove a reaction previously added by this bot. */
    async removeReaction(messageId, reactionId) {
        this.logger?.debug(`transport removeReaction ${messageId}: ${reactionId}`);
        const response = await this.client.im.v1.messageReaction.delete({
            path: { message_id: messageId, reaction_id: reactionId },
        });
        this.assertOk(response, 'im.v1.message.reaction.delete');
    }
    /** Send an interactive card; resolves with the created message id. */
    async sendCard(chatId, card) {
        const response = await this.createMessage(chatId, 'interactive', JSON.stringify(card));
        const messageId = response.data?.message_id;
        if (messageId === undefined) {
            throw new FeishuApiError('im.v1.message.create', -1, 'response carried no message_id');
        }
        this.logger?.debug(`transport sendCard -> ${chatId}: ${messageId} (${card.header?.title?.content ?? '(no title)'})`);
        return { messageId };
    }
    /** Update an already-sent card in place (silent: no unread notification). */
    async updateCard(messageId, card) {
        this.logger?.debug(`transport updateCard ${messageId}: ${card.header?.title?.content ?? '(no title)'}`);
        const response = await this.client.im.v1.message.patch({
            data: { content: JSON.stringify(card) },
            path: { message_id: messageId },
        });
        this.assertOk(response, 'im.v1.message.patch');
    }
    /** Recall (delete) a previously sent message; never throws (fire-and-forget). */
    async deleteMessage(messageId) {
        this.logger?.debug(`transport deleteMessage ${messageId}`);
        try {
            await this.client.im.v1.message.delete({ path: { message_id: messageId } });
        }
        catch (error) {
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
        // The resource endpoint does not echo the media type; default to png —
        // the caller sniffs the real extension from the leading bytes.
        return { data: bytes, mediaType: 'image/png' };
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
            method: 'GET',
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`,
            params: { type: 'file' },
            responseType: 'stream',
            $return_headers: true,
        });
        const stream = response?.data;
        if (stream === undefined) {
            throw new FeishuApiError('im.v1.messageResource.get (file)', -1, 'response carried no resource bytes');
        }
        const contentType = response?.headers?.['content-type'] ?? '';
        if (contentType.includes('application/json')) {
            // A JSON error envelope (e.g. 403 on a withdrawn message) — collect
            // the small body and surface the code instead of persisting it.
            const text = await collectStream(stream);
            const envelope = JSON.parse(text);
            const code = envelope?.code ?? -1;
            if (code !== 0) {
                throw new FeishuApiError('im.v1.messageResource.get (file)', code, envelope?.msg ?? 'unknown error');
            }
        }
        // Peek the leading bytes for extension sniffing and relay the full body
        // through a PassThrough (readHead relays; unshift cannot re-arm an ended
        // source stream, and `read(size)` does not truncate Readable.from
        // chunks). The caller's downstream pipe reads the complete body.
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
            method: 'GET',
            url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`,
            params: { type: 'image' },
            responseType: 'arraybuffer',
            $return_headers: true,
        });
        const bytes = response?.data;
        if (bytes === undefined || bytes.byteLength === 0) {
            throw new FeishuApiError('im.v1.messageResource.get (image)', -1, 'response carried no resource bytes');
        }
        const contentType = response?.headers?.['content-type'] ?? '';
        if (contentType.includes('application/json')) {
            const envelope = JSON.parse(new TextDecoder().decode(bytes));
            const code = envelope?.code ?? -1;
            if (code !== 0) {
                throw new FeishuApiError('im.v1.messageResource.get (image)', code, envelope?.msg ?? 'unknown error');
            }
        }
        return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    }
    /** Create a message in a chat; assert the API succeeded. */
    async createMessage(chatId, msgType, content) {
        const replyTarget = this.replyTargets.get(chatId);
        if (replyTarget !== undefined) {
            const response = await this.client.im.v1.message.reply({
                data: {
                    msg_type: msgType,
                    content,
                    reply_in_thread: replyTarget.replyInThread,
                },
                path: { message_id: replyTarget.messageId },
            });
            this.assertOk(response, 'im.v1.message.reply');
            return response;
        }
        const response = await this.client.im.v1.message.create({
            data: { receive_id: chatId, msg_type: msgType, content },
            params: { receive_id_type: 'chat_id' },
        });
        this.assertOk(response, 'im.v1.message.create');
        return response;
    }
    assertOk(response, operation) {
        const code = response.code ?? -1;
        if (code !== 0) {
            throw new FeishuApiError(operation, code, response.msg ?? 'unknown error');
        }
    }
}
/** Create a transport for the given credentials and resolved proxy URL. */
export function createLarkTransport(credentials, logger, proxyUrl) {
    return new LarkTransport({
        credentials,
        ...(logger === undefined ? {} : { logger }),
        proxyUrl,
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
    // Forward every chunk into the relay while stashing the leading bytes.
    stream.on('data', (chunk) => {
        if (headTotal < size) {
            const want = size - headTotal;
            headChunks.push(chunk.length > want ? chunk.subarray(0, want) : chunk);
            headTotal += Math.min(chunk.length, want);
            if (headTotal >= size)
                resolveHead();
        }
        relay.write(chunk);
    });
    stream.on('end', () => {
        resolveHead();
        relay.end();
    });
    stream.on('error', (error) => {
        resolveHead();
        relay.destroy(error);
    });
    // Wait until the head is filled or the source is done.
    if (size <= 0)
        resolveHead();
    await headReady;
    return { stream: relay, head: new Uint8Array(Buffer.concat(headChunks)) };
}
/** Concatenate byte chunks into one Uint8Array. */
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
/** Collect an entire stream's bytes as a UTF-8 string (error envelopes only). */
async function collectStream(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return new TextDecoder().decode(concatBytes(chunks));
}
