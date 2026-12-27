/** Pure, mobile-first projections shared by the dashboard, cards and actions. */

export const MOBILE_OPTION_LIMIT = 50;
export const MOBILE_SESSION_PAGE_SIZE = 16;
export const MOBILE_WORKSPACE_PAGE_SIZE = 12;

export function normalizePath(path) {
    if (typeof path !== 'string' || path === '') return '';
    const resolved = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const trimmed = resolved !== '/' ? resolved.replace(/\/+$/, '') : '/';
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/** Match the view already shown in a card before executing its command. */
export function targetsView(view, action) {
    const v = action.value;
    switch (v.kind) {
        case 'workspace-pick': return view.kind === 'picker' && view.picker === 'workspace' &&
            normalizePath(view.path) === normalizePath(action.option ?? v.path);
        case 'workspace-inspect': return view.kind === 'workspace-detail' &&
            view.workspaceId === (action.option ?? v.workspaceId);
        case 'session-select': return view.kind === 'session-detail' && view.sessionId === (action.option ?? v.sessionId);
        case 'session-switch': return view.kind === 'sessions' && view.sessionId === (action.option ?? v.sessionId);
        case 'session-page': return view.kind === 'sessions' && view.page === Number(v.page);
        case 'workspace-page': return view.kind === 'picker' && view.picker === 'workspace' && view.page === Number(v.page);
        case 'session-history': return view.kind === 'session-history' && view.sessionId === v.sessionId;
        case 'session-history-page': return view.kind === 'session-history' && view.sessionId === v.sessionId && view.page === Number(v.page);
        default: return false;
    }
}

export function sessionMatchesQuery(row, needle) {
    const query = (needle ?? '').trim().toLocaleLowerCase();
    return query === '' || [row.title, row.sessionId, row.cwd, row.workTitle]
        .some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(query));
}

export function sessionPage(rows, page, size = MOBILE_SESSION_PAGE_SIZE) {
    const count = Math.max(1, Math.ceil(rows.length / size));
    const index = Math.min(Math.max(Number.isInteger(page) ? page : 0, 0), count - 1);
    const start = index * size;
    return { rows: rows.slice(start, start + size), page: index, count, total: rows.length, start };
}

/** Workspace-scoped navigation must not depend on the current DSH directory. */
export function scopeRows(rows, scope, currentCwd, chatIds = []) {
    if (scope === 'workspace') {
        if (currentCwd === undefined) return rows.filter((r) => chatIds.includes(r.sessionId));
        return rows.filter((r) => normalizePath(r.cwd) === normalizePath(currentCwd));
    }
    if (scope === 'chat') return rows.filter((r) => chatIds.includes(r.sessionId));
    return rows;
}
