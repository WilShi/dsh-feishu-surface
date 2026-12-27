/**
 * Lightweight session listing with a short-lived plugin-level cache.
 *
 * A cold title read is expensive: sessionQuery.readTitleSnapshots() folds the
 * complete log of every requested session. `/sessions` renders re-request the
 * same rows several times (select -> detail -> back), so without a cache one
 * click can re-read the whole corpus many times. This layer caches the raw
 * listing and titles, coalesces concurrent requests (single-flight), and uses
 * the Session projection title cache (0.3+) as a zero-I/O first source.
 */
import { filterSessionRowsByScope } from './session-visibility.js';

/** Raw session list freshness. Short enough that a new/forked session appears promptly. */
export const SESSION_LIST_TTL_MS = 1500;
/** Title freshness for entries that did not come from the projection cache. */
export const SESSION_TITLE_TTL_MS = 60_000;
/** Upper bound on cached title entries (a long-lived bot sees many sessions). */
const SESSION_TITLE_CACHE_LIMIT = 4096;

/** Hard cap for one service read; aborts through the signal the 0.3 query accepts. */
export const SESSION_QUERY_TIMEOUT_MS = 10_000;
/**
 * Run one query service call with a real AbortSignal and a hard timeout.
 * @param run - receives the AbortSignal.
 * @param ms - timeout in milliseconds; 0 disables the timeout.
 * @param label - text used in the timeout error.
 */
async function withQueryTimeout(run, ms, label) {
    if (!(ms > 0))
        return run(undefined);
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            const error = new Error(`${label} timed out after ${ms}ms`);
            error.name = 'TimeoutError';
            reject(error);
        }, ms);
    });
    try {
        return await Promise.race([run(controller.signal), timeout]);
    }
    finally {
        clearTimeout(timer);
    }
}

/** Per-context cache state. WeakMap so a disposed context can be collected. */
const sessionCaches = new WeakMap();

/** @param {Map<string, {title: string | undefined, at: number}>} titles */
function rememberTitle(titles, sessionId, title) {
    titles.set(sessionId, { title, at: Date.now() });
    while (titles.size > SESSION_TITLE_CACHE_LIMIT) {
        const oldest = titles.keys().next().value;
        if (oldest === undefined)
            break;
        titles.delete(oldest);
    }
}

function cacheFor(ctx) {
    let state = sessionCaches.get(ctx);
    if (state !== undefined)
        return state;
    state = {
        records: undefined,
        recordsAt: 0,
        recordsInflight: null,
        titles: new Map(),
        // In-flight batch title read; concurrent listSessions calls share it.
        titleInflight: null,
    };
    sessionCaches.set(ctx, state);
    try {
        // A renamed session must not keep its old cached title. The event data
        // carries the new normalized title; remember it directly when present.
        ctx.on('session/event', (session, event) => {
            if (event?.type !== 'session/title')
                return;
            const sessionId = session?.id === undefined ? '' : String(session.id);
            if (sessionId === '')
                return;
            if (typeof event.data?.title === 'string' && event.data.title !== '')
                rememberTitle(state.titles, sessionId, event.data.title);
            else
                state.titles.delete(sessionId);
        });
    }
    catch {
        // Unit tests and degraded contexts may not expose ctx.on; the TTL still works.
    }
    return state;
}

/**
 * Drop the cache for one context (used by tests and explicit invalidation).
 * @param ctx - the plugin context whose cache should be cleared.
 */
export function clearSessionQueryCache(ctx) {
    sessionCaches.delete(ctx);
}

/**
 * Read a title from the zero-I/O Session projection cache when this host has
 * one. Returns an object because "cache says there is no title" is a hit too.
 * @param ctx - plugin context.
 * @param record - the SessionRecord whose header is the identity witness.
 * @returns `{ known: true, title }` on a projection hit, otherwise `undefined`.
 */
function readProjectedMeta(ctx, record) {
    const projections = ctx.get('sessionProjections');
    if (projections === undefined || typeof projections.getProjectionsFromCache !== 'function')
        return undefined;
    try {
        const snapshot = projections.getProjectionsFromCache(record.header, ['title', 'sessionListMetadata']);
        if (snapshot === undefined || snapshot.values === undefined)
            return undefined;
        const values = snapshot.values;
        const hasTitle = Object.prototype.hasOwnProperty.call(values, 'title');
        const value = values.title;
        const meta = values.sessionListMetadata;
        const lastPromptAt = typeof meta?.lastPromptAt === 'number' && meta.lastPromptAt > 0
            ? meta.lastPromptAt
            : undefined;
        if (!hasTitle && lastPromptAt === undefined)
            return undefined;
        return {
            known: hasTitle,
            title: hasTitle && typeof value === 'string' ? value : undefined,
            ...(lastPromptAt !== undefined ? { lastActivityAt: lastPromptAt } : {}),
        };
    }
    catch {
        return undefined;
    }
}

async function listRawRecords(ctx, state, timeoutMs) {
    const sessionQuery = ctx.get('sessionQuery');
    if (sessionQuery === undefined)
        return undefined;
    const now = Date.now();
    if (state.records !== undefined && now - state.recordsAt < SESSION_LIST_TTL_MS)
        return state.records;
    if (state.recordsInflight !== null)
        return state.recordsInflight;
    state.recordsInflight = (async () => {
        try {
            const records = await withQueryTimeout((signal) => sessionQuery.listSessions(signal), timeoutMs, 'session list');
            state.records = records;
            state.recordsAt = Date.now();
            return records;
        }
        finally {
            state.recordsInflight = null;
        }
    })();
    return state.recordsInflight;
}

/**
 * List lightweight sessions and read titles only for the requested visible scope.
 * @param ctx - plugin context carrying the optional sessionQuery service.
 * @param options - visibility bounds and whether folded titles are required.
 * @returns scoped rows, or undefined when the query service is unavailable.
 */
export async function listSessions(ctx, options = {}) {
    const sessionQuery = ctx.get('sessionQuery');
    if (sessionQuery === undefined) {
        ctx.logger.warn('[feishu] sessionQuery service unavailable; /sessions is degraded');
        return undefined;
    }
    const state = cacheFor(ctx);
    const timeoutMs = options.timeoutMs ?? SESSION_QUERY_TIMEOUT_MS;
    const records = await listRawRecords(ctx, state, timeoutMs);
    if (records === undefined)
        return undefined;
    const rows = records.map((record) => ({
        sessionId: String(record.header.id),
        title: undefined,
        cwd: record.header.cwd,
        createdAt: record.header.createdAt,
        lastActivityAt: record.header.createdAt,
        live: record.live,
        persisted: record.persisted,
        // Session management hides background subagent task sessions (no title, not
        // a user conversation). Other pickers still receive all rows.
        ...(record.header.origin === undefined ? {} : { origin: record.header.origin }),
    }));
    const scoped = options.scope === undefined ? rows : filterSessionRowsByScope(rows, options.scope, {
        chatSessionIds: options.chatSessionIds ?? [],
        currentCwd: options.currentCwd,
    });
    if (scoped.length === 0)
        return scoped;
    if (options.includeTitles === false) {
        // Optional zero-I/O enrichment for pickers: reuse titles already in
        // the query cache or projection cache without starting a cold fold.
        if (options.includeCachedTitles === true) {
            const byId = new Map(records.map((record) => [String(record.header.id), record]));
            const now = Date.now();
            for (const row of scoped) {
                const record = byId.get(row.sessionId);
                const projected = record === undefined ? undefined : readProjectedMeta(ctx, record);
                if (projected?.lastActivityAt !== undefined)
                    row.lastActivityAt = projected.lastActivityAt;
                const cached = state.titles.get(row.sessionId);
                if (cached !== undefined && now - cached.at < SESSION_TITLE_TTL_MS) {
                    if (cached.title !== undefined)
                        row.title = cached.title;
                    continue;
                }
                if (projected?.known === true) {
                    row.title = projected.title;
                    rememberTitle(state.titles, row.sessionId, projected.title);
                }
            }
        }
        return scoped;
    }

    const byId = new Map(records.map((record) => [String(record.header.id), record]));
    const now = Date.now();
    const titles = new Map();
    const unresolved = [];
    for (const row of scoped) {
        const record = byId.get(row.sessionId);
        const projected = record === undefined ? undefined : readProjectedMeta(ctx, record);
        if (projected?.lastActivityAt !== undefined)
            row.lastActivityAt = projected.lastActivityAt;
        const cached = state.titles.get(row.sessionId);
        if (cached !== undefined && now - cached.at < SESSION_TITLE_TTL_MS) {
            if (cached.title !== undefined)
                titles.set(row.sessionId, cached.title);
            continue;
        }
        if (projected?.known === true) {
            if (projected.title !== undefined)
                titles.set(row.sessionId, projected.title);
            rememberTitle(state.titles, row.sessionId, projected.title);
            continue;
        }
        unresolved.push(row.sessionId);
    }
    if (unresolved.length > 0) {
        // Only one batch title read may be in flight per context. A second
        // caller (e.g. the detail view opening while the list is still loading)
        // waits for it and then retries against the now-populated cache.
        if (state.titleInflight !== null) {
            await state.titleInflight;
            return listSessions(ctx, options);
        }
        state.titleInflight = (async () => {
            let observations = [];
            try {
                observations = await withQueryTimeout((signal) => sessionQuery.readTitleSnapshots(unresolved, signal), timeoutMs, 'session title lookup');
            }
            catch (error) {
                ctx.logger.warn(`[feishu] session title lookup failed: ${String(error)}`);
            }
            if (!Array.isArray(observations))
                observations = [];
            for (const observation of observations) {
                if (observation.status !== 'fulfilled')
                    continue;
                const title = observation.value?.title?.title;
                if (typeof title === 'string' && title !== '') {
                    titles.set(String(observation.sessionId), title);
                    rememberTitle(state.titles, String(observation.sessionId), title);
                }
            }
            // Remember misses for the same TTL window so a repeated list open does
            // not immediately retry the expensive fold for sessions without a title.
            for (const sessionId of unresolved) {
                if (!titles.has(sessionId) && !state.titles.has(sessionId))
                    rememberTitle(state.titles, sessionId, undefined);
            }
        })();
        try {
            await state.titleInflight;
        }
        finally {
            state.titleInflight = null;
        }
    }
    let result = scoped.map((row) => ({ ...row, title: titles.get(row.sessionId) }));
    const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
    if (query !== '') {
        result = result.filter((row) => row.sessionId.toLowerCase().includes(query) ||
            (row.title ?? '').toLowerCase().includes(query) ||
            (row.cwd ?? '').toLowerCase().includes(query));
    }
    result.sort((left, right) => (right.lastActivityAt ?? right.createdAt ?? 0) - (left.lastActivityAt ?? left.createdAt ?? 0));
    return result;
}