/** Resolve a requested card scope against the deployment's maximum visibility. */
export function effectiveSessionScope(configured, requested) {
    if (configured === 'chat')
        return 'chat';
    if (configured === 'workspace' && requested === 'all')
        return 'workspace';
    return requested;
}

/** Filter session rows to one workspace or one Feishu chat. */
export function filterSessionRowsByScope(rows, scope, options) {
    if (scope === 'chat') {
        const visibleIds = new Set(options.chatSessionIds);
        return rows.filter((row) => visibleIds.has(row.sessionId));
    }
    if (scope !== 'workspace')
        return [...rows];
    if (options.currentCwd === undefined) {
        const visibleIds = new Set(options.chatSessionIds);
        return rows.filter((row) => visibleIds.has(row.sessionId));
    }
    const currentKey = pathKey(options.currentCwd);
    return rows.filter((row) => row.cwd !== undefined && pathKey(row.cwd) === currentKey);
}

/** Apply the active/archived split. With no archive service, archived is empty. */
export function filterArchivedSessionRows(rows, archivedIds, archived) {
    if (archivedIds.size === 0)
        return archived ? [] : [...rows];
    return archived
        ? rows.filter((row) => archivedIds.has(row.sessionId))
        : rows.filter((row) => !archivedIds.has(row.sessionId));
}

function pathKey(path) {
    const trimmed = path.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}
