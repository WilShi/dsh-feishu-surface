/** Resolve an existing file while enforcing the session workspace boundary. */
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Resolve `input` against `cwd` and reject traversal and symlink escapes. */
export async function resolveWorkspaceFile(cwd, input) {
    const root = await realpath(cwd);
    const target = await realpath(resolve(cwd, input));
    const pathFromRoot = relative(root, target);
    if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
        throw new Error('path is outside the active workspace');
    }
    return target;
}
