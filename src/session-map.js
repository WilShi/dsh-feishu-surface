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
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
/**
 * @param file - path of the durable JSON mapping file.
 * @param mint - session-id minter; defaults to `feishu-<random UUID>`.
 * @param logger - optional logger for binding changes (debug tracing; printed
 *   only when FEISHU_DEBUG=1).
 */
export class SessionMap {
    file;
    mint;
    byChat = new Map();
    bySession = new Map();
    cwds = new Map();
    agentPresets = new Map();
    sessionHistory = new Map();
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
        if (this.loaded)
            return;
        this.loaded = true;
        try {
            const raw = readFileSync(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            if ((parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3) ||
                parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries))
                throw new Error('unsupported or malformed session map document');
            const byChat = new Map();
            const bySession = new Map();
            const cwds = new Map();
            const agentPresets = new Map();
            const sessionHistory = new Map();
            let recentWorkspacePaths = [];
            const favoriteWorkspacePaths = [];
            const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
            const addRecentWorkspace = (path) => {
                const key = pathKey(path);
                recentWorkspacePaths = [
                    path,
                    ...recentWorkspacePaths.filter((entry) => pathKey(entry) !== key),
                ].slice(0, 20);
            };
            for (const [chatId, sessionId] of Object.entries(parsed.entries)) {
                if (chatId === '' || typeof sessionId !== 'string' || sessionId === '')
                    throw new Error(`invalid session id for chat ${chatId}`);
                const priorChat = bySession.get(sessionId);
                if (priorChat !== undefined && priorChat !== chatId)
                    throw new Error(`session ${sessionId} is assigned to multiple chats`);
                byChat.set(chatId, sessionId);
                bySession.set(sessionId, chatId);
                sessionHistory.set(chatId, [sessionId]);
            }
            if (parsed.version >= 2 && parsed.cwds !== undefined) {
                for (const [chatId, cwd] of Object.entries(parsed.cwds)) {
                    if (typeof cwd === 'string' && cwd !== '')
                        cwds.set(chatId, cwd);
                }
            }
            if (parsed.version >= 3 && parsed.sessionHistory !== undefined) {
                for (const [chatId, sessionIds] of Object.entries(parsed.sessionHistory)) {
                    if (!Array.isArray(sessionIds))
                        continue;
                    const history = [];
                    for (const sessionId of sessionIds) {
                        if (typeof sessionId === 'string' && sessionId !== '' && !history.includes(sessionId))
                            history.push(sessionId);
                    }
                    const current = byChat.get(chatId);
                    if (current !== undefined && !history.includes(current))
                        history.push(current);
                    sessionHistory.set(chatId, history);
                }
            }
            if (parsed.version >= 3 && parsed.agentPresets !== undefined) {
                for (const [chatId, preset] of Object.entries(parsed.agentPresets)) {
                    if (typeof preset === 'string' && preset !== '')
                        agentPresets.set(chatId, preset);
                }
            }
            if (parsed.version >= 3 && Array.isArray(parsed.recentWorkspaces)) {
                for (const path of [...parsed.recentWorkspaces].reverse()) {
                    if (typeof path === 'string' && path !== '')
                        addRecentWorkspace(path);
                }
            }
            if (parsed.version >= 3 && Array.isArray(parsed.favoriteWorkspaces)) {
                for (const path of parsed.favoriteWorkspaces) {
                    if (typeof path === 'string' && path !== '' &&
                        !favoriteWorkspacePaths.some((entry) => pathKey(entry) === pathKey(path)))
                        favoriteWorkspacePaths.push(path);
                }
            }
            // Older maps did not have a recent-workspace list. Seed it from
            // every preserved cwd so the upgraded picker immediately exposes
            // the directories users were already working in.
            for (const cwd of [...cwds.values()].reverse()) {
                if (!recentWorkspacePaths.some((entry) => pathKey(entry) === pathKey(cwd)))
                    addRecentWorkspace(cwd);
            }
            // Commit only after the whole document has been validated. A bad
            // entry must never leave a partially loaded chat/session map in the
            // running process.
            this.byChat = byChat;
            this.bySession = bySession;
            this.cwds = cwds;
            this.agentPresets = agentPresets;
            this.sessionHistory = sessionHistory;
            this.recentWorkspacePaths = recentWorkspacePaths;
            this.favoriteWorkspacePaths = favoriteWorkspacePaths;
            if (parsed.version < 3) {
                // Keep one untouched legacy copy, then atomically promote the
                // live document. Existing chat/session/cwd values are retained.
                try {
                    writeFileSync(`${this.file}.v${parsed.version}.backup`, raw, { encoding: 'utf8', flag: 'wx' });
                }
                catch (error) {
                    if (error?.code !== 'EEXIST')
                        this.logger?.warn(`session map: legacy backup failed: ${String(error)}`);
                }
                await this.persist();
            }
        }
        catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                // Never replace a malformed/future-version document with an empty
                // map. Keep the process usable in memory and require an explicit
                // repair while preserving the original bytes.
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
        if (existing !== undefined)
            return existing;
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
        if (previous !== cwd) {
            this.logger?.debug(`session map: chat ${chatId} cwd ${previous ?? '(none)'} -> ${cwd}`);
        }
        this.cwds.set(chatId, cwd);
        this.addRecentWorkspace(cwd);
        if(!options?.defer)await this.persist();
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
        if (this.cwds.delete(chatId))
            await this.persist();
    }
    /** Persist the Agent preset used for the chat's next newly-created session. */
    async setAgentPreset(chatId, preset) {
        if (preset === '')
            return;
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
        if (previous !== undefined && previous !== sessionId)
            this.bySession.delete(previous);
        const priorChat = this.bySession.get(sessionId);
        if (priorChat !== undefined && priorChat !== chatId)
            this.byChat.delete(priorChat);
        if (previous !== sessionId) {
            this.logger?.debug(`session map: chat ${chatId} ${previous === undefined ? '' : `was ${previous}, `}now ${sessionId}`);
        }
        this.byChat.set(chatId, sessionId);
        this.bySession.set(sessionId, chatId);
        this.rememberSession(chatId, sessionId);
    }
    /** Every session that has ever been bound to this Feishu chat. */
    sessionsFor(chatId) {
        return [...(this.sessionHistory.get(chatId) ?? [])];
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
        }
        else {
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
        if (history === undefined) {
            history = [];
            this.sessionHistory.set(chatId, history);
        }
        if (!history.includes(sessionId))
            history.push(sessionId);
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
        return process.platform === 'win32' ? path.toLowerCase() : path;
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
        if(!options?.defer)await this.persist();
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
            favoriteWorkspaces: this.favoriteWorkspacePaths,
        };
        const content = JSON.stringify(data, null, 2);
        const write = this.persistenceTail.then(() => writeFileAtomic(this.file, content, {
            mode: 0o600,
            dirMode: 0o700,
        }));
        this.persistenceTail = write.catch(() => { });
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
}
