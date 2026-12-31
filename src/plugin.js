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
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import z from '@deepseek-ai/schemastery';
import { reserveAttachmentFile } from './attachment-naming.js';
import { resolveAgentComposition, storedAgentPreset } from './agent-preset.js';
import { Bridge, } from './bridge.js';
import { registerMobileSurface } from './mobile-runtime.js';
import { StreamingCardManager } from './cards/streaming.js';
import { consoleExporter } from './console-exporter.js';
import { createTranslator, setActiveLocale } from './i18n/index.js';
import { resolveLocale } from './locale.js';
export { resolveLocale } from './locale.js';
import { feishuChatForRequest } from './interaction-routing.js';
import { logFilePath } from './log-file.js';
import { createMemoryTransport } from './memory-transport.js';
import { registerSendFileTool } from './outbound.js';
import { registerFeishuMessageTool } from './outbound-message.js';
import { resolveFeishuProxyUrl } from './proxy.js';
import { SessionMap } from './session-map.js';
import { listSessions } from './session-query.js';
import { SurfaceStateStore } from './surface-state.js';
import { createLarkTransport } from './transport.js';
/** Stable cordis plugin name (also the bundle row id in cordis.patch.yml). */
export const name = 'feishu';
/** Validated plugin configuration (schemastery schema). */
export const Config = z.object({
    appId: z.string().required(false),
    appSecret: z.string().role('secret').required(false),
    proxyUrl: z.string().required(false),
    defaultCwd: z.string().required(false),
    dataDir: z.string().required(false),
    provider: z.string().required(false),
    model: z.string().required(false),
    agentPreset: z.string().required(false),
    cardThrottleMs: z.natural().min(1).required(false),
    interactionTimeoutMs: z.natural().min(1000).required(false),
    apiKeyEnv: z.string().required(false),
    groupMentionMode: z
        .union([z.const('always'), z.const('never'), z.const('ambient'), z.const('topic')])
        .required(false),
    allowedChats: z.array(z.string()).required(false),
    allowedUsers: z.array(z.string()).required(false),
    allowAll: z.boolean().required(false),
    allowLogExport: z.boolean().required(false),
    logMaxBytes: z.natural().min(1024).required(false),
    logMaxFiles: z.natural().min(1).required(false),
    maxQueuedTurns: z.natural().min(1).required(false),
    maxPendingAttachments: z.natural().min(1).required(false),
    unknownCommand: z.union([z.const('error'), z.const('passthrough')]).required(false),
    repoRoots: z.array(z.string()).required(false),
    requireWorkingDir: z.boolean().required(false),
    sessionVisibility: z
        .union([z.const('all'), z.const('workspace'), z.const('chat')])
        .required(false),
    locale: z.union([z.const('en-US'), z.const('zh-CN')]).required(false),
    reactions: z
        .object({
        received: z.string().required(false),
        done: z.string().required(false),
        error: z.string().required(false),
        stopped: z.string().required(false),
    })
        .required(false),
});
/**
 * Resolve credentials from config first, then the environment.
 * @param config - validated plugin config.
 * @returns resolved credentials, or `undefined` when either value is absent.
 */
export function resolveCredentials(config) {
    const appId = config.appId ?? process.env.FEISHU_APP_ID;
    const appSecret = config.appSecret ?? process.env.FEISHU_APP_SECRET;
    if (appId === undefined || appSecret === undefined)
        return undefined;
    return { appId, appSecret };
}
/** The dsh home directory (`$DSH_HOME` or `~/.dsh`). */
export function dshHome() {
    return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}
/** Default directory for durable surface state. */
export function defaultDataDir() {
    return join(dshHome(), 'feishu');
}
/** Resolve the user allowlist: config first, then the `FEISHU_ALLOWED_USERS`
 * environment variable (comma-separated open ids). An empty result means no
 * user allowlist; with no chat allowlist either, inbound access is denied by
 * default (see resolveAllowAll). */
export function resolveAllowedUsers(config) {
    // Schemastery materializes absent optional arrays as `[]` — treat an empty
    // list as not configured.
    if (config.allowedUsers !== undefined && config.allowedUsers.length > 0) {
        return config.allowedUsers;
    }
    const env = process.env.FEISHU_ALLOWED_USERS;
    if (env === undefined || env.trim() === '')
        return undefined;
    return env
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id !== '');
}
/** Resolve the chat allowlist: config first, then `FEISHU_ALLOWED_CHATS`
 * (comma-separated chat ids). Empty means no chat allowlist; with no user
 * allowlist either, inbound access is denied by default. */
export function resolveAllowedChats(config) {
    if (config.allowedChats !== undefined && config.allowedChats.length > 0) {
        return config.allowedChats;
    }
    const env = process.env.FEISHU_ALLOWED_CHATS;
    if (env === undefined || env.trim() === '')
        return undefined;
    return env
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id !== '');
}
/** Resolve the explicit all-access opt-in: config first, then the
 *  `FEISHU_ALLOW_ALL` environment variable (1/true). Default false: with no
 *  allowlist configured, all inbound messages and card actions are denied. */
export function resolveAllowAll(config) {
    if (config.allowAll === true)
        return true;
    const env = process.env.FEISHU_ALLOW_ALL;
    if (env === undefined)
        return false;
    const value = env.trim().toLowerCase();
    return value === '1' || value === 'true';
}
/** Resolve the group mention mode: config first, then
 *  `FEISHU_GROUP_MENTION_MODE` (always | never | ambient | topic). */
export function resolveGroupMentionMode(config) {
    if (config.groupMentionMode !== undefined)
        return config.groupMentionMode;
    const env = process.env.FEISHU_GROUP_MENTION_MODE;
    if (env === 'always' || env === 'never' || env === 'ambient' || env === 'topic')
        return env;
    return undefined;
}
/** Resolve the unknown-slash policy: config first, then
 *  `FEISHU_UNKNOWN_COMMAND` (error | passthrough). */
export function resolveUnknownCommand(config) {
    if (config.unknownCommand !== undefined)
        return config.unknownCommand;
    const env = process.env.FEISHU_UNKNOWN_COMMAND;
    if (env === 'error' || env === 'passthrough')
        return env;
    return undefined;
}
/** The default transport factory picks this up; see below. */
function defaultTransportFactory(dataDir) {
    if (process.env.FEISHU_TRANSPORT === 'memory') {
        const dir = process.env.FEISHU_MEMORY_DIR ?? join(dataDir, 'memory');
        const mockStats = parseMockChatStats();
        return (_credentials, _logger) => createMemoryTransport({
            dir,
            // Mention-gate integration tests inject the bot's open id; absent,
            // group messages without an @-mention are ignored (the gate).
            ...(process.env.FEISHU_MOCK_BOT_OPEN_ID !== undefined
                ? { botOpenId: process.env.FEISHU_MOCK_BOT_OPEN_ID }
                : {}),
            // Solo-group relaxation tests inject member counts ('2u,1b').
            ...(mockStats !== undefined ? { chatStats: mockStats } : {}),
            // Inbound-attachment integration tests seed download bytes from
            // FEISHU_MEMORY_ATTACHMENTS: `<key>.bin` holds the bytes, and an
            // optional `<key>.mediaType` file declares the media type.
            ...(process.env.FEISHU_MEMORY_ATTACHMENTS !== undefined
                ? { attachments: loadMemoryAttachments(process.env.FEISHU_MEMORY_ATTACHMENTS) }
                : {}),
        });
    }
    return (credentials, logger, proxyUrl) => createLarkTransport(credentials, logger, proxyUrl);
}
/** Load seeded inbound-attachment bytes from a directory (`<key>.bin` +
 *  optional `<key>.mediaType`). The test-only seam that lets the memory
 *  transport serve `downloadImage`/`downloadFile` without Feishu. */
function loadMemoryAttachments(dir) {
    const map = new Map();
    let files;
    try {
        files = readdirSync(dir);
    }
    catch {
        return map;
    }
    for (const file of files) {
        if (!file.endsWith('.bin'))
            continue;
        const key = file.slice(0, -'.bin'.length);
        const data = new Uint8Array(readFileSync(join(dir, file)));
        let mediaType;
        try {
            mediaType = readFileSync(join(dir, `${key}.mediaType`), 'utf8').trim();
        }
        catch {
            // No media type file: leave undefined (defaults to image/png).
        }
        map.set(key, mediaType === undefined ? { data } : { data, mediaType });
    }
    return map;
}
/** Parse `FEISHU_MOCK_CHAT_STATS` ('<users>u,<bots>b' — a test-only seam) into
 *  the member counts the memory transport serves for every chat. `undefined`
 *  when the variable is absent or malformed (no relaxation applied). */
function parseMockChatStats() {
    const env = process.env.FEISHU_MOCK_CHAT_STATS;
    if (env === undefined)
        return undefined;
    const users = /(\d+)u/.exec(env)?.[1];
    const bots = /(\d+)b/.exec(env)?.[1];
    if (users === undefined || bots === undefined)
        return undefined;
    return { userCount: Number(users), botCount: Number(bots) };
}
/**
 * Mount the Feishu surface; an unconfigured installation retains a locale-bound setup diagnostic.
 * @param ctx - plugin context carrying optional DSH services and launcher readiness.
 * @param config - validated plugin config.
 * @param deps - injectable dependencies (tests swap the transport).
 * @returns a promise settled after durable state is loaded; setup hints follow launcher readiness when supplied.
 */
export async function apply(ctx, config, deps = {}) {
    // dsh surfaces mount no console exporter by default; bridge operators need
    // visible logs, so route structured log records to the console (the logger
    // service disposes the exporter with the current fiber). Also append to the
    // dsh-feishu log file under `$dataDir/logs` so the `/log` command and the
    // error-card "Export log" button can ship it to a chat.
    ctx.logger.exporter(consoleExporter(logFilePath(config.dataDir ?? defaultDataDir()), {
        loggerName: name,
        maxBytes: config.logMaxBytes,
        maxFiles: config.logMaxFiles,
    }));
    const logger = ctx.logger;
    // Resolve language before any early-return status registration so even a
    // not-yet-configured installation reports its next step in the chosen UI
    // language.
    const locale = resolveLocale(config);
    const translate = createTranslator(locale);
    setActiveLocale(locale);
    logger.debug(`[feishu] locale=${locale}`);
    const credentials = resolveCredentials(config);
    if (credentials === undefined) {
        const logSetupHint = () => logger.debug(
            '[feishu] starting in not-configured mode: set FEISHU_APP_ID / FEISHU_APP_SECRET ' +
            'or the appId/appSecret config keys',
        );
        const ready = ctx.get('appReady');
        if (ready === undefined) logSetupHint();
        else ctx.effect(() => ready.onReady(logSetupHint), 'feishu: startup setup hint');
        registerStatusCommand(ctx, () => ({
            kind: 'error',
            text: translate('config.credentialsMissing'),
        }));
        return;
    }
    ctx.logger.info(`[feishu] starting surface for app ${credentials.appId}`);
    const proxyUrl = resolveFeishuProxyUrl(config);
    const dataDir = config.dataDir ?? defaultDataDir();
    const sessionMap = new SessionMap(join(dataDir, 'session-map.json'), undefined, logger);
    await sessionMap.load();
    const surfaceState = new SurfaceStateStore(join(dataDir, 'surface-state.json'), logger);
    logger.debug(`[feishu] dataDir=${dataDir}`);
    const allowedUsers = resolveAllowedUsers(config);
    const allowedChats = resolveAllowedChats(config);
    const allowAll = resolveAllowAll(config);
    const groupMentionMode = resolveGroupMentionMode(config);
    const unknownCommand = resolveUnknownCommand(config);
    const hasAllowlist = (allowedUsers?.length ?? 0) > 0 || (allowedChats?.length ?? 0) > 0;
    if (allowAll) {
        logger.warn('[feishu] allowAll=true: any Feishu user/chat that can reach this bot may drive this DSH host; configure allowedUsers/allowedChats instead when possible');
    } else if (!hasAllowlist) {
        logger.warn('[feishu] default deny: no allowedUsers/allowedChats configured; every inbound message and card action is ignored until an allowlist is set or allowAll: true');
    }
    logger.debug(`[feishu] access: allowAll=${allowAll} allowedChats=${allowedChats !== undefined && allowedChats.length > 0 ? allowedChats.join(',') : '(none)'} ` +
        `allowedUsers=${allowedUsers !== undefined && allowedUsers.length > 0 ? allowedUsers.length : '(none)'} ` +
        `groupMentionMode=${groupMentionMode ?? 'always'} unknownCommand=${unknownCommand ?? 'reply'}`);
    const transportFactory = deps.createTransport ?? defaultTransportFactory(dataDir);
    const transport = transportFactory(credentials, logger, proxyUrl);
    const cards = new StreamingCardManager(transport, {
        throttleMs: config.cardThrottleMs ?? 400,
        logger,
    });
    // Agents need an explicit provider/model; config overrides win, otherwise
    // the deployment default selection applies (the headless-runner pattern).
    // Resolved LAZILY per create/resume, never snapshotted once at activation:
    // at activation the agentDefaultModel settings layer may not be wired into
    // the service yet (mount-order race → the composition entry default would
    // leak into every first turn), and a later /model saveSelection must reach
    // agents created afterwards (both defects reported in #62).
    const agentStore = {
        get: (sessionId) => ctx.get('agents')?.get(sessionId),
        presetFor: (sessionId) => storedAgentPreset(ctx, sessionId, logger),
        resume: async (sessionId) => {
            const agents = ctx.get('agents');
            if (agents === undefined) {
                throw new Error('agents service unavailable; cannot resume a session');
            }
            const resolved = resolveAgentOptions(ctx, config);
            const storedPreset = await storedAgentPreset(ctx, sessionId, logger);
            const composition = await resolveAgentComposition(ctx, storedPreset ?? config.agentPreset);
            logger.debug(`[feishu] agent options resume session=${String(sessionId)} ` +
                `provider=${resolved?.provider ?? '(none)'} model=${resolved?.model ?? '(none)'} ` +
                `preset=${composition.agentPreset ?? '(none)'}`);
            const { agent } = await agents.resume({
                resumeSessionId: sessionId,
                ...(resolved !== undefined ? { agentOptions: resolved } : {}),
                ...(composition.setup !== undefined ? { setup: composition.setup } : {}),
            });
            return agent;
        },
        create: async (sessionId, cwd, requestedPreset) => {
            const agents = ctx.get('agents');
            if (agents === undefined) {
                throw new Error('agents service unavailable; cannot create a session');
            }
            const resolved = resolveAgentOptions(ctx, config);
            const composition = await resolveAgentComposition(ctx, requestedPreset ?? config.agentPreset);
            logger.debug(`[feishu] agent options create session=${String(sessionId)} ` +
                `provider=${resolved?.provider ?? '(none)'} model=${resolved?.model ?? '(none)'} ` +
                `preset=${composition.agentPreset ?? '(none)'}`);
            const { agent } = await agents.create({
                sessionId: sessionId,
                meta: {
                    cwd,
                    ...(composition.agentPreset !== undefined ? { agentPreset: composition.agentPreset } : {}),
                },
                ...(resolved !== undefined ? { agentOptions: resolved } : {}),
                ...(composition.setup !== undefined ? { setup: composition.setup } : {}),
            });
            // Attach the new session to the workspace owning `cwd` (dsh web parity),
            // creating the workspace record when the directory is not yet
            // registered. Best-effort: a failure here must never block the turn.
            const registry = ctx.get('workspaceRegistry');
            if (registry !== undefined) {
                try {
                    const workspace = await registry.create(cwd, basename(cwd));
                    await workspace.attachSession(sessionId);
                }
                catch (error) {
                    logger.warn(`[feishu] attach session ${String(sessionId)} to workspace failed: ${String(error)}`);
                }
            }
            return agent;
        },
    };
    const bridge = new Bridge({
        transport,
        sessionMap,
        agentStore,
        onSessionEvent: (listener) => ctx.on('session/event', (session, event) => {
            listener(session.id, event);
        }),
        // Live model output is an agent-scoped publication since dsh 0.1.5 (the
        // in-flight stream left the session event log): `agent/assistant-stream`
        // carries one `{agent, frame}` payload, and the agent's live session id
        // is what the surface maps back to a chat.
        onAssistantStream: (listener) => ctx.on('agent/assistant-stream', (payload) => {
            listener(payload.agent.session.id, payload.frame);
        }),
        cards,
        defaultCwd: config.defaultCwd ?? process.cwd(),
        ...(config.agentPreset !== undefined ? { defaultAgentPreset: config.agentPreset } : {}),
        dataDir,
        surfaceState,
        logger,
        appId: credentials.appId,
        transportMode: process.env.FEISHU_TRANSPORT === 'memory' ? 'memory' : 'lark',
        ...(groupMentionMode !== undefined ? { groupMentionMode } : {}),
        ...(allowedChats !== undefined ? { allowedChats } : {}),
        ...(allowedUsers !== undefined ? { allowedUsers } : {}),
        ...(allowAll ? { allowAll: true } : {}),
        ...(unknownCommand !== undefined ? { unknownCommand } : {}),
        ...(config.repoRoots !== undefined ? { repoRoots: config.repoRoots } : {}),
        ...(config.requireWorkingDir !== undefined
            ? { requireWorkingDir: config.requireWorkingDir }
            : {}),
        ...(config.sessionVisibility !== undefined
            ? { sessionVisibility: config.sessionVisibility }
            : {}),
        ...(config.reactions !== undefined ? { reactions: config.reactions } : {}),
        ...(config.interactionTimeoutMs !== undefined
            ? { interactionTimeoutMs: config.interactionTimeoutMs }
            : {}),
        ...(config.maxQueuedTurns !== undefined
            ? { maxQueuedTurns: config.maxQueuedTurns }
            : {}),
        ...(config.maxPendingAttachments !== undefined
            ? { maxPendingAttachments: config.maxPendingAttachments }
            : {}),
        logExportEnabled: config.allowLogExport === true || allowAll ||
            (allowedChats !== undefined && allowedChats.length > 0) ||
            (allowedUsers !== undefined && allowedUsers.length > 0),
        executeCommand: (agent, line) => executeDshCommand(ctx, agent, line),
        listSessions: (options) => listSessions(ctx, options),
        // Read metadata without waiting for the expensive cold title fold. The index and projection cache are still bounded and refreshed by the regular query service.
        listSessionsForPicker: (options) => listSessions(ctx, {...options,includeTitles:false,includeCachedTitles:true}),
        listSchedules: async (sessionId) => {
            const schedule = ctx.get('schedule');
            if (schedule === undefined)
                throw new Error('schedule service unavailable');
            return schedule.list({ sessionId });
        },
        selectModel: async (sessionId, selection) => {
            const controller = ctx.get('sessionController');
            if (controller === undefined || typeof controller.selectModel !== 'function')
                throw new Error('sessionController service unavailable');
            const result = await controller.selectModel({ sessionId, ...selection });
            return result.selected;
        },
        readSession: (sessionId) => {
            const sessionQuery = ctx.get('sessionQuery');
            if (sessionQuery === undefined) {
                throw new Error('sessionQuery service unavailable');
            }
            return sessionQuery.readSession(sessionId);
        },
        forkSession: async (sessionId) => {
            const controller = ctx.get('sessionController');
            if (controller === undefined || typeof controller.fork !== 'function') {
                throw new Error('sessionController service unavailable');
            }
            const result = await controller.fork({ sessionId });
            return String(result.sessionId);
        },
        // Host session-management seam (dsh web parity for rename/archive). The
        // Session rename/archive seams: `sessionTitle` is mounted by dsh-base;
        // `workspaceRegistry` comes from this bundle's storage×3 + workspace
        // rows. Absent, the session detail view hides those actions.
        getSessionTitle: () => ctx.get('sessionTitle'),
        // workspaceRegistry initializes asynchronously after apply, so it is
        // resolved lazily at use time — a startup snapshot would be permanently
        // undefined. Absent, the session detail view hides archive actions.
        getWorkspaceRegistry: () => {
            const registry = ctx.get('workspaceRegistry');
            return registry === undefined ? undefined : registry;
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
            const safeAppId = appId.replace(/[^a-zA-Z0-9_-]/g, '_');
            const safeChatId = chatId.replace(/[^a-zA-Z0-9_-]/g, '_');
            const dir = join(cwd, '.dsh_feishu', 'attachments', safeAppId, safeChatId);
            mkdirSync(dir, { recursive: true });
            const { fileName, path } = reserveAttachmentFile(dir, attachment.name, attachment.key, extension);
            // Stream the body to disk (pipeline handles backpressure + cleanup);
            // the resource API serves files up to ~100 MB — buffering would spike
            // memory (botmux lesson).
            try {
                await pipeline(stream, createWriteStream(path, { flags: 'w' }));
            }
            catch (error) {
                rmSync(path, { force: true });
                throw error;
            }
            let fileAttachment;
            if (attachment.kind !== 'image') {
                const attachments = ctx.get('attachments');
                if (attachments !== undefined) {
                    try {
                        fileAttachment = await attachments.saveFileStream({
                            data: createReadStream(path),
                            name: fileName,
                        });
                    }
                    catch (error) {
                        logger.warn(`[feishu] native file admission failed for ${path}, keeping workspace fallback: ${String(error)}`);
                    }
                }
            }
            return { path, ...(fileAttachment === undefined ? {} : { fileAttachment }) };
        },
        saveInboundImage: async (input) => {
            const attachments = ctx.get('attachments');
            if (attachments === undefined)
                throw new Error('attachments service unavailable');
            return attachments.saveImage(input);
        },
        // Feature-detect the two stateful web-command services (both mounted by
        // dsh-base); absent, the /permission and /plan wrappers degrade.
        getPermissionPresets: () => ctx.get('permissionPresets'),
        getPlanMode: () => ctx.get('planMode'),
        getAgentDefaultModel: () => ctx.get('agentDefaultModel'),
        getLlm: () => ctx.get('llm'),
        getAgentPresets: () => ctx.get('agentPresets'),
    });
    registerMobileSurface(bridge, transport);
    logger.debug(`[feishu] host services: sessionTitle=${ctx.get('sessionTitle') !== undefined} ` +
        `workspaceRegistry=${ctx.get('workspaceRegistry') !== undefined} ` +
        `permissionPresets=${ctx.get('permissionPresets') !== undefined} ` +
        `planMode=${ctx.get('planMode') !== undefined} ` +
        `agentDefaultModel=${ctx.get('agentDefaultModel') !== undefined} ` +
        `llm=${ctx.get('llm') !== undefined} agentPresets=${ctx.get('agentPresets') !== undefined} ` +
        `attachments=${ctx.get('attachments') !== undefined}`);
    // Interactive approvals and questions must be subscribed independently of
    // service readiness. Both services may finish their own injections after
    // this surface starts; checking ctx.get() here would permanently skip the
    // card listeners on slower starts. Cordis subscriptions are valid before
    // the providers exist, and the waterfalls retain their fail-closed /
    // no-provider behavior for requests that no surface claims.
    ctx.on('approval/request', (request, next) => {
        if (feishuChatForRequest(sessionMap, request) === undefined)
            return next();
        return bridge.handleApprovalRequest(request);
    }, { prepend: true });
    // The dsh runtime asks the scoped answerer waterfall
    // (`ctx.waterfall('user-questions/request', …)`); the surface listens on
    // the same event and claims the request by returning a structured answer.
    ctx.on('user-questions/request', (request, next) => {
        if (feishuChatForRequest(sessionMap, request) === undefined)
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
            }),
        ]);
    });
    // Outbound files/images: give the agent a `send_file` tool so it can
    // deliver a workspace file/image to the chat. In DSH 0.4 the dot registry
    // (`ctx.tools`) can activate after this plugin applies (its tool registry
    // is mounted separately), so resolve it through `ctx.inject` instead of a
    // one-shot `ctx.get('tools')` that would permanently skip registration.
    // The callback reruns if `tools` is replugged; register() returns a
    // disposer bound to the child scope so it tears down with the service.
    ctx.inject(['tools'], (child) => {
        const disposeSendFile = registerSendFileTool(child, {
            transport,
            sessionMap,
            appId: credentials.appId,
            logger,
            recentChatIds: () => [...bridge.chatActivity.keys()].reverse(),
        });
        if (disposeSendFile !== undefined) {
            child.effect(() => () => disposeSendFile());
        }
        const disposeSendMessage = registerFeishuMessageTool(child, {
            transport,
            sessionMap,
            logger,
            recentChatIds: () => [...bridge.chatActivity.keys()].reverse(),
        });
        if (disposeSendMessage !== undefined) {
            child.effect(() => () => disposeSendMessage());
        }
    });
    promoteAmbientApiKey(ctx, config);
    void transport
        .start()
        .then(async () => {
        if (disposed) {
            await transport.stop();
            return;
        }
        await bridge.recoverPendingState();
        ctx.logger.info('[feishu] bridge ready');
    })
        .catch((error) => ctx.logger.error(`[feishu] bridge start failed: ${String(error)}`));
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
    const envName = config.apiKeyEnv ?? 'DEEPSEEK_API_KEY';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
        ctx.logger.warn(`[feishu] apiKeyEnv ${JSON.stringify(envName)} is not a valid credential reference`);
        return;
    }
    const ambient = process.env[envName];
    const credentials = ctx.get('credentials');
    if (ambient === undefined || ambient === '' || credentials === undefined)
        return;
    void (async () => {
        try {
            if ((await credentials.resolve(envName)) === undefined) {
                await credentials.set(envName, ambient);
                ctx.logger.info(`[feishu] stored ${envName} into the dsh credentials seam`);
            }
        }
        catch (error) {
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
    const selection = ctx.get('agentDefaultModel')?.currentSelection();
    const provider = config.provider ?? selection?.provider;
    const model = config.model ?? selection?.model;
    if (provider === undefined && model === undefined)
        return undefined;
    return {
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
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
export async function executeDshCommand(ctx, agent, line) {
    const commands = ctx.get('commands');
    if (commands === undefined)
        return undefined;
    try {
        // dsh rc.8: commands.execute(agent, line, images, signal) — the surface
        // never passes encoded images to slash commands (inbound images go
        // through the attachment-injection path instead), so images is empty.
        const execution = await commands.execute(agent, line, [], new AbortController().signal);
        if (execution === undefined)
            return undefined;
        return execution.result.kind === 'success'
            ? { kind: 'success', text: execution.result.text ?? '' }
            : { kind: 'error', text: execution.result.text };
    }
    catch (error) {
        ctx.logger.warn(`[feishu] dsh command ${line} failed: ${String(error)}`);
        return undefined;
    }
}
/** Register the `feishu-status` diagnostic command when the registry exists. */
function registerStatusCommand(ctx, status) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.debug('[feishu] commands service unavailable; slash commands disabled');
        return;
    }
    commands.register({
        name: 'feishu-status',
        description: 'Show the dsh-feishu bridge status',
        handler: () => status(),
    });
}
