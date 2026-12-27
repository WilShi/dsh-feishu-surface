import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { workspaceDirectoryStatus, workspaceMainDirectory } from './workspace-compat.js';

const DEFAULT_MAX_ENTRIES = 200;
const SKIPPED_NAMES = new Set(['node_modules', 'vendor', 'dist']);

function compareText(left, right) {
    if (left < right)
        return -1;
    if (left > right)
        return 1;
    return 0;
}

function compareDirectories(left, right) {
    return compareText(left.name, right.name) || compareText(left.path, right.path);
}

function pathKey(path) {
    return process.platform === 'win32' ? path.toLowerCase() : path;
}

export async function listWorkspaceDirectories(roots, options = {}) {
    const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : DEFAULT_MAX_ENTRIES;
    const directories = [];
    const seenPaths = new Set();

    for (const root of roots) {
        if (directories.length >= maxEntries)
            break;

        const absoluteRoot = resolve(root);
        let names;
        try {
            names = await readdir(absoluteRoot);
        }
        catch {
            continue;
        }
        names.sort(compareText);

        for (const name of names) {
            if (directories.length >= maxEntries)
                break;
            if (name.startsWith('.') || SKIPPED_NAMES.has(name))
                continue;

            const path = resolve(absoluteRoot, name);
            const key = pathKey(path);
            if (seenPaths.has(key))
                continue;

            try {
                if (!(await stat(path)).isDirectory())
                    continue;
            }
            catch {
                continue;
            }

            seenPaths.add(key);
            directories.push({ name, path, root: absoluteRoot });
        }
    }

    // Recent/favourite directories may live outside the configured scan roots.
    // Include them when they still exist, while preserving the same bounded,
    // deduplicated result contract as scanned entries.
    for (const candidate of options.extraPaths ?? []) {
        if (directories.length >= maxEntries)
            break;
        const path = resolve(candidate);
        const key = pathKey(path);
        if (seenPaths.has(key))
            continue;
        try {
            if (!(await stat(path)).isDirectory())
                continue;
        }
        catch {
            continue;
        }
        const matchingRoot = roots
            .map((root) => resolve(root))
            .filter((root) => pathKey(path) === pathKey(root) || pathKey(path).startsWith(`${pathKey(root)}\\`) || pathKey(path).startsWith(`${pathKey(root)}/`))
            .sort((left, right) => right.length - left.length)[0];
        seenPaths.add(key);
        directories.push({ name: basename(path), path, root: matchingRoot ?? dirname(path) });
    }

    directories.sort(compareDirectories);
    return directories;
}

/**
 * Project the authoritative DSH workspace registry into the Feishu picker
 * shape. Unlike directory discovery, this preserves the user's workspace
 * title and durable registry order.
 *
 * @param {object} registry - structural `ctx.workspaceRegistry` service.
 * @param {Array<object>} [workspaces] - optional rows to project instead of registry.list().
 * @returns {Promise<Array<object>>} registered workspace rows.
 */
export async function listRegisteredWorkspaces(registry, workspaces) {
    const rows = workspaces ?? (typeof registry?.list === 'function' ? registry.list() : []);
    return Promise.all(rows.map(async (workspace) => {
        // DSH 0.4 removed Workspace.path/status(); read the default
        // environment's main directory instead (legacy fields still work).
        const path = workspaceMainDirectory(registry, workspace);
        const directory = typeof path === 'string' ? path : '';
        const status = await workspaceDirectoryStatus(workspace, path);
        return {
            workspaceId: String(workspace.id),
            name: workspace.title?.trim() || (directory === '' ? String(workspace.id) : basename(directory)),
            path: directory,
            root: directory === '' ? undefined : dirname(directory),
            registered: true,
            sessionCount: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
            status,
        };
    }));
}
