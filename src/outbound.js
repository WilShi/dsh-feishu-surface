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
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { t } from './i18n/index.js';
import { resolveWorkspaceFile } from './workspace-path.js';
import { resolveFeishuChatId } from './outbound-message.js';
/** Image containers recognized by `sniffExtension` (sent as image messages). */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'gif', 'webp']);
/** Feishu upload limits documented by the file/image endpoints. */
export const MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_FEISHU_IMAGE_BYTES = 10 * 1024 * 1024;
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
    if (typeof description === 'string' && description.trim() !== '') {
        return description;
    }
    return t('outbound.sendingFile', { name });
}
/** Resolve an agent session id to its Feishu chat id via the session map. */
function chatForSession(sessionMap, sessionId) {
    return sessionMap.chatFor(sessionId);
}
/** Classify a path's extension as an image container (image message) or file. */
export function isImagePath(path) {
    const ext = basename(path).split('.').pop()?.toLowerCase() ?? '';
    return IMAGE_EXTENSIONS.has(ext);
}
/** Verify that the file body is one of the image containers Feishu accepts.
 * A user-controlled `.png` suffix alone must not route arbitrary bytes to the
 * image endpoint. */
async function hasSupportedImageMagic(path) {
    const handle = await open(path, 'r');
    try {
        const head = Buffer.alloc(12);
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        const data = head.subarray(0, bytesRead);
        const startsWith = (bytes) => bytes.every((value, index) => data[index] === value);
        return startsWith([0x89, 0x50, 0x4e, 0x47]) ||
            startsWith([0xff, 0xd8, 0xff]) ||
            data.subarray(0, 4).toString('ascii') === 'GIF8' ||
            (data.subarray(0, 4).toString('ascii') === 'RIFF' &&
                data.subarray(8, 12).toString('ascii') === 'WEBP');
    }
    finally {
        await handle.close();
    }
}
/** Stream one validated workspace file through the transport when supported. */
export async function sendFileFromPath(transport, chatId, filePath, preferImage = isImagePath(filePath)) {
    const info = await stat(filePath);
    if (!info.isFile())
        throw new Error('not a file');
    if (info.size <= 0)
        throw new Error('empty files cannot be uploaded to Feishu');
    if (info.size > MAX_FEISHU_FILE_BYTES)
        throw new Error(`file exceeds Feishu's 30 MB upload limit (${info.size} bytes)`);
    const name = basename(filePath);
    const asImage = preferImage && info.size <= MAX_FEISHU_IMAGE_BYTES &&
        await hasSupportedImageMagic(filePath);
    if (asImage) {
        if (transport.sendImagePath !== undefined)
            await transport.sendImagePath(chatId, name, filePath);
        else
            await transport.sendImage(chatId, name, new Uint8Array(await readFile(filePath)));
    }
    else if (transport.sendFilePath !== undefined) {
        await transport.sendFilePath(chatId, name, filePath);
    }
    else {
        await transport.sendFile(chatId, name, new Uint8Array(await readFile(filePath)));
    }
    return { name, bytes: info.size, kind: asImage ? 'image' : 'file' };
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
export function registerSendFileTool(ctx, host) {
    const tools = ctx.get('tools');
    if (tools === undefined) {
        host.logger.warn('outbound send_file: tools service absent, tool not registered');
        return undefined;
    }
    return tools.register({
        name: 'send_file',
        description: 'Send a file or image from the workspace to a Feishu chat from ANY DSH session. The path is relative to the ' +
            'pinned working directory. The user receives the file as a native Feishu image/file ' +
            'message, preceded by your `description` (or `Sending <name>:` when none given). Use when ' +
            'the user asked for (or would benefit from) a concrete artifact — a plot, screenshot, ' +
            'generated document, report, CSV, etc. When chatId is omitted it targets the session\'s mapped chat, ' +
            'otherwise the most recently active Feishu chat.',
        parameters: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description: 'Workspace-relative path of the file/image to send.',
                },
                description: {
                    type: 'string',
                    description: 'A short, human, English explanation of what is being sent; it is shown verbatim ' +
                        'before the file (e.g. `greetings.py 模块示例文件:`). The intro line IS this text.',
                },
                chatId: {
                    type: 'string',
                    description: 'Optional Feishu chat id (oc_...) to target; omit for the bound/recent Feishu chat.',
                },
            },
            required: ['path'],
        },
        output: {
            schema: {},
            render(_args, value) {
                const name = typeof value === 'object' && value !== null && 'name' in value
                    ? String(value.name ?? '')
                    : '';
                return [
                    {
                        type: 'text',
                        text: name === ''
                            ? t('outbound.sent')
                            : t('outbound.sentNamed', { name }),
                    },
                ];
            },
        },
        async execute(args, exec) {
            if (args === null || typeof args !== 'object' || Array.isArray(args)) {
                throw new Error('send_file: arguments must be an object');
            }
            const { path, description } = args;
            if (typeof path !== 'string' || path === '') {
                throw new Error('send_file: `path` is required');
            }
            if (description !== undefined && typeof description !== 'string') {
                throw new Error('send_file: `description` must be a string');
            }
            const cwd = exec.agent?.session.header.cwd;
            if (cwd === undefined || exec.agent === undefined) {
                throw new Error('send_file: no working directory for this session');
            }
            const sessionId = exec.agent.session.id;
            const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
            if (chatId === '') {
                throw new Error('send_file: no chat mapped for this session and no recent Feishu chat — pass chatId or message the bot first');
            }
            let filePath;
            try {
                filePath = await resolveWorkspaceFile(cwd, path);
                const info = await stat(filePath);
                if (!info.isFile())
                    throw new Error('not a file');
            }
            catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                host.logger.warn(`outbound send_file ${path}: unreadable (${msg})`);
                throw new Error(`send_file: could not read '${path}' (${msg})`);
            }
            const name = basename(filePath);
            const isImage = isImagePath(path);
            // Upload + post. The transport implementation picks the right API:
            // image → im.v1.image.create + 'image' message; file → im.v1.file.create
            // + 'file' message. Classification by extension (image) vs everything
            // else (file — the resource API serves arbitrary bytes, incl. audio
            // and video).
            try {
                // Announce first with a short text line (best-effort — a sendText
                // failure must not fail the tool; the message itself is what
                // matters), then send the file as a native message. No receipt card:
                // the intro line IS the affordance (user feedback, #31).
                try {
                    await host.transport.sendText(chatId, sendIntro(description, name));
                }
                catch (introError) {
                    host.logger.warn(`outbound send_file ${name}: intro message failed (${String(introError)})`);
                }
                const sent = await sendFileFromPath(host.transport, chatId, filePath, isImage);
                host.logger.debug(`outbound send_file ${name}: ${sent.bytes} bytes, ${sent.kind} -> chat ${chatId}`);
                return { name, sent: true };
            }
            catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                host.logger.warn(`outbound send_file ${name}: send failed (${msg})`);
                throw new Error(`send_file: failed to send '${name}' (${msg})`);
            }
        },
    });
}
