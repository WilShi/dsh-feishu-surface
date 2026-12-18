import { filterSessionRowsByScope } from './session-visibility.js';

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
    const records = await sessionQuery.listSessions();
    const rows = records.map((record) => ({
        sessionId: String(record.header.id),
        title: undefined,
        cwd: record.header.cwd,
        createdAt: record.header.createdAt,
        live: record.live,
        persisted: record.persisted,
    }));
    const scoped = options.scope === undefined ? rows : filterSessionRowsByScope(rows, options.scope, {
        chatSessionIds: options.chatSessionIds ?? [],
        currentCwd: options.currentCwd,
    });
    if (options.includeTitles === false || scoped.length === 0)
        return scoped;
    const observations = await sessionQuery.readTitleSnapshots(scoped.map((row) => row.sessionId));
    const titles = new Map();
    for (const observation of observations) {
        if (observation.status === 'fulfilled') {
            titles.set(String(observation.sessionId), observation.value.title?.title);
        }
    }
    return scoped.map((row) => ({ ...row, title: titles.get(row.sessionId) }));
}
