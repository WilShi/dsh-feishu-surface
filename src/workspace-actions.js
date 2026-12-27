/** Helpers for authorized workspace navigation; never infer a workspace from a path in a button callback. */
import { normalizePath } from './mobile-navigation.js';
import { resolveDirectory } from './directory.js';
import { workspaceMainDirectory } from './workspace-compat.js';

/** A session's existing workspace must still be alive in the canonical list. */
export function findNavigable(registry, id, path) {
    if (!id || !path) return undefined;
    const ws = registry?.get?.(id);
    if (ws === undefined) return undefined;
    const directory = workspaceMainDirectory(registry, ws);
    if (directory === undefined || normalizePath(directory) !== normalizePath(path)) return undefined;
    return ws;
}

/** Resolve a directory on the DSH host before any persistent mutation. */
export function checkedDirectory(path) {
    if (typeof path !== 'string' || path.length > 4096 || path.includes('\0')) return undefined;
    const resolved = resolveDirectory(path.trim());
    return resolved.ok ? resolved.path : undefined;
}

/** Cursor over a bounded session list, independent of the running Agent. */
export function mobileSlice(rows, requestedPage, size = 8) {
    const count = Math.max(1, Math.ceil(rows.length / size));
    const page = Math.min(Math.max(Number.isInteger(requestedPage) ? requestedPage : 0, 0), count - 1);
    return { page, count, total: rows.length, rows: rows.slice(page * size, (page + 1) * size) };
}

/** Historical messages have newest-first page numbers, but chronological order inside a page. */
export function splitMessages(messages, requested, size = 3) {
    const count = Math.max(1, Math.ceil(messages.length / size));
    const page = Math.min(Math.max(Number.isInteger(requested) ? requested : 0, 0), count - 1);
    const end = messages.length - page * size;
    return { page, pageCount: count, total: messages.length, messages: messages.slice(Math.max(0, end - size), end) };
}
