/**
 * Workspace directory and status access across DSH 0.3 and 0.4.
 *
 * DSH 0.4 (workspace storage v3) removed `Workspace.path` and
 * `Workspace.status()`: a workspace owns a default environment whose main
 * directory is read through `registry.environments.mainDirectory(id)`.
 * Prefer that API; the legacy fields keep older DSH versions working.
 */
import { stat } from 'node:fs/promises';

/**
 * Read the main directory of a workspace on both DSH API generations.
 * @param {object|undefined} registry - the `ctx.workspaceRegistry` service.
 * @param {object|undefined} workspace - a workspace record from the registry.
 * @returns {string|undefined} the workspace's main directory, when readable.
 */
export function workspaceMainDirectory(registry, workspace) {
    if (workspace === undefined || workspace === null)
        return undefined;
    const environmentId = workspace.defaultEnvironmentId;
    if (environmentId !== undefined && environmentId !== null &&
        typeof registry?.environments?.mainDirectory === 'function') {
        try {
            const directory = registry.environments.mainDirectory(environmentId);
            if (typeof directory === 'string' && directory !== '')
                return directory;
        }
        catch {
            // Unknown environment (e.g. a workspace already removed): fall
            // through to the legacy field so callers still see a directory.
        }
    }
    return typeof workspace.path === 'string' ? workspace.path : undefined;
}

/**
 * `Workspace.status()` replacement for DSH 0.4: stat the main directory.
 * Legacy workspaces with their own status method are asked first.
 * @param {object|undefined} workspace - a workspace record from the registry.
 * @param {string|undefined} directory - its main directory.
 * @returns {Promise<'ok'|'missing-dir'>} the old status vocabulary.
 */
export async function workspaceDirectoryStatus(workspace, directory) {
    if (typeof workspace?.status === 'function') {
        try {
            return await workspace.status();
        }
        catch {
            return 'missing-dir';
        }
    }
    if (typeof directory !== 'string' || directory === '')
        return 'missing-dir';
    try {
        return (await stat(directory)).isDirectory() ? 'ok' : 'missing-dir';
    }
    catch {
        return 'missing-dir';
    }
}
