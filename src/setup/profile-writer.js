/**
 * Write the Feishu credentials into a dsh profile's `cordis.patch.yml` so the
 * surface boots configured. The patch file is a YAML list of rows
 * (`- id: … / name: … / config: …`); the `feishu` row's `config.appId` /
 * `config.appSecret` are updated idempotently, the row is created when
 * missing, and the original file is backed up before any change.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { dump, load } from 'js-yaml';
/** Resolve the dsh home: `$DSH_HOME`, else `~/.dsh`. */
export function dshHome(env = process.env) {
    const override = env.DSH_HOME;
    if (override && override !== '')
        return override;
    return join(homedir(), '.dsh');
}
/** Validate a single, portable dsh profile directory name. */
export function validateProfileName(profileName) {
    if (typeof profileName !== 'string' ||
        profileName === '.' ||
        profileName === '..' ||
        !/^[A-Za-z0-9._-]+$/.test(profileName)) {
        throw new Error('invalid dsh profile name');
    }
    return profileName;
}
/** The contained `cordis.patch.yml` path for a profile under a dsh home. */
export function profilePatchPath(dshHomeDir, profileName) {
    const validatedProfileName = validateProfileName(profileName);
    const profilesRoot = resolve(dshHomeDir, 'profiles');
    const path = resolve(profilesRoot, validatedProfileName, 'cordis.patch.yml');
    const containedPath = relative(profilesRoot, path);
    if (containedPath === '' ||
        containedPath === '..' ||
        containedPath.startsWith(`..${sep}`) ||
        isAbsolute(containedPath)) {
        throw new Error('invalid dsh profile name');
    }
    return path;
}
const INVALID_PROFILE_PATCH_ERROR = 'Invalid profile patch YAML.';
function parsePatchDocument(source) {
    try {
        return load(source);
    }
    catch {
        throw new Error(INVALID_PROFILE_PATCH_ERROR);
    }
}
function isInlineYamlValue(value) {
    return value === null || typeof value !== 'object' || (Array.isArray(value) ? value.length === 0 : Object.keys(value).length === 0);
}
function formatInlineYamlValue(value) {
    if (value === null)
        return 'null';
    if (Array.isArray(value))
        return '[]';
    if (typeof value === 'object')
        return '{}';
    if (typeof value !== 'string')
        return String(value);
    if (/^[A-Za-z_][A-Za-z0-9_@./:\\-]*$/.test(value) && !/^(?:true|false|null|~)$/i.test(value))
        return value;
    return JSON.stringify(value);
}
function appendYamlValue(lines, value, indent) {
    if (Array.isArray(value)) {
        for (const item of value) {
            if (isInlineYamlValue(item))
                lines.push(`${' '.repeat(indent)}- ${formatInlineYamlValue(item)}`);
            else if (Array.isArray(item)) {
                lines.push(`${' '.repeat(indent)}-`);
                appendYamlValue(lines, item, indent + 2);
            }
            else {
                appendYamlMapping(lines, item, indent, true);
            }
        }
        return;
    }
    appendYamlMapping(lines, value, indent, false);
}
function appendYamlMapping(lines, value, indent, sequenceItem) {
    const entries = Object.entries(value);
    for (let index = 0; index < entries.length; index += 1) {
        const [key, entryValue] = entries[index];
        const prefix = sequenceItem && index === 0 ? '- ' : '';
        const keyIndent = indent + (sequenceItem && index > 0 ? 2 : 0);
        const renderedKey = /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
        if (isInlineYamlValue(entryValue)) {
            lines.push(`${' '.repeat(keyIndent)}${prefix}${renderedKey}: ${formatInlineYamlValue(entryValue)}`);
        }
        else {
            lines.push(`${' '.repeat(keyIndent)}${prefix}${renderedKey}:`);
            appendYamlValue(lines, entryValue, keyIndent + prefix.length + 2);
        }
    }
}
function dumpPatchDocument(rows) {
    const serialized = dump(rows, { lineWidth: 100 });
    if (!/^\s*\[/.test(serialized))
        return serialized;
    const lines = [];
    appendYamlValue(lines, rows, 0);
    return `${lines.join('\n')}\n`;
}
/** Load a patch file as a row list; an empty/missing file is an empty list. */
export function loadPatchRows(filePath) {
    if (!existsSync(filePath))
        return [];
    const parsed = parsePatchDocument(readFileSync(filePath, 'utf8'));
    if (parsed === undefined || parsed === null)
        return [];
    if (!Array.isArray(parsed)) {
        throw new Error(`${filePath} is not a YAML list (profile patch must be a list of rows)`);
    }
    return parsed;
}
/** The feishu row's guided options read back from a patch row list. */
export function readFeishuGuidedConfig(rows) {
    const config = rows.find((row) => row.id === 'feishu')?.config;
    if (config === undefined)
        return {};
    const roots = Array.isArray(config.repoRoots) && config.repoRoots.every((r) => typeof r === 'string')
        ? config.repoRoots
        : Array.isArray(config.repoRoots)
            ? config.repoRoots.filter((r) => typeof r === 'string')
            : undefined;
    const mode = config.groupMentionMode;
    const groupMentionMode = mode === 'always' || mode === 'never' || mode === 'ambient' || mode === 'topic'
        ? mode
        : undefined;
    const requireWorkingDir = typeof config.requireWorkingDir === 'boolean' ? config.requireWorkingDir : undefined;
    const locale = config.locale === 'zh-CN' || config.locale === 'en-US' ? config.locale : undefined;
    const proxyUrl = typeof config.proxyUrl === 'string' && config.proxyUrl !== '' ? config.proxyUrl : undefined;
    const visibility = config.sessionVisibility;
    const sessionVisibility = visibility === 'all' || visibility === 'workspace' || visibility === 'chat'
        ? visibility
        : undefined;
    return {
        ...(roots !== undefined && roots.length > 0 ? { repoRoots: roots } : {}),
        ...(groupMentionMode !== undefined ? { groupMentionMode } : {}),
        ...(requireWorkingDir !== undefined ? { requireWorkingDir } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        ...(sessionVisibility !== undefined ? { sessionVisibility } : {}),
    };
}
/**
 * Update the `feishu` row of a patch row list with the given config values.
 * `guided` (the wizard's prompted options) is merged on both create and
 * update — a re-run of the wizard with fresh answers overrides those keys;
 * everything else in the row is preserved.
 * @returns a new array when changed, the same array when already present.
 */
export function upsertFeishuConfig(rows, credentials, guided = undefined) {
    const feishu = rows.find((row) => row.id === 'feishu');
    if (feishu) {
        const config = (feishu.config ?? {});
        const updatedConfig = {
            ...config,
            appId: credentials.appId,
            appSecret: credentials.appSecret,
            ...guided,
        };
        if (isDeepStrictEqual(config, updatedConfig)) {
            return rows;
        }
        return rows.map((row) => row.id === 'feishu'
            ? {
                ...row,
                config: updatedConfig,
            }
            : row);
    }
    return [
        ...rows,
        {
            id: 'feishu',
            name: '@deepseek-ai/dsh-feishu-surface',
            // A sensible default on first write (mirrors the dev profile): /repo
            // scans one level deep under repoRoots. The wizard's prompted options
            // (with their own defaults) win when present.
            config: {
                appId: credentials.appId,
                appSecret: credentials.appSecret,
                ...(guided ?? { repoRoots: [homedir()] }),
            },
        },
    ];
}
const PRIVATE_PROFILE_MODE = 0o600;
const PROFILE_PERMISSION_MASK = 0o777;
function replacementProfileMode(originalMode) {
    if (originalMode === undefined)
        return PRIVATE_PROFILE_MODE;
    const originalPermissions = originalMode & PROFILE_PERMISSION_MASK;
    return (originalPermissions & ~PRIVATE_PROFILE_MODE) === 0 ? originalPermissions : PRIVATE_PROFILE_MODE;
}
/**
 * Transactionally write credentials into a profile's patch file. Existing
 * bytes are retained at `.bak`; failures restore the original target and do
 * not expose filesystem errors or credential-bearing data.
 * @returns whether the file changed and the backup path (when one was made).
 */
export function writeProfileCredentialsAtPath(filePath, credentials, guided = undefined, fs = { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync }) {
    // The launcher owns this path. Resolve it before the first filesystem operation.
    const path = resolve(filePath);
    const backupPath = `${path}.bak`;
    let temporaryPath;
    let temporaryWriteAttempted = false;
    let backupCreated = false;
    let replacementInstalled = false;
    let originalBytes;
    let originalMode;
    try {
        const existed = fs.existsSync(path);
        let rows = [];
        if (existed) {
            originalBytes = fs.readFileSync(path);
            const parsed = parsePatchDocument(Buffer.isBuffer(originalBytes) ? originalBytes.toString('utf8') : String(originalBytes));
            if (parsed !== undefined && parsed !== null) {
                if (!Array.isArray(parsed)) {
                    throw new Error('profile patch must be a list of rows');
                }
                rows = parsed;
            }
        }
        const updated = upsertFeishuConfig(rows, credentials, guided);
        if (updated === rows) {
            return { changed: false, path };
        }
        if (existed) {
            originalMode = fs.statSync(path).mode & PROFILE_PERMISSION_MASK;
        }
        const targetMode = replacementProfileMode(originalMode);
        const serialized = dumpPatchDocument(updated);
        fs.mkdirSync(dirname(path), { recursive: true });
        temporaryPath = `${path}.${randomUUID()}.tmp`;
        temporaryWriteAttempted = true;
        fs.writeFileSync(temporaryPath, serialized, { encoding: 'utf8', flag: 'wx', mode: PRIVATE_PROFILE_MODE });
        if (existed) {
            fs.renameSync(path, backupPath);
            backupCreated = true;
        }
        fs.renameSync(temporaryPath, path);
        temporaryWriteAttempted = false;
        replacementInstalled = true;
        fs.chmodSync(path, targetMode);
        return existed ? { changed: true, path, backupPath } : { changed: true, path };
    }
    catch {
        if (backupCreated) {
            if (replacementInstalled) {
                try {
                    fs.rmSync(path, { force: true });
                    replacementInstalled = false;
                }
                catch {
                    // Continue to the backup rename and byte-for-byte fallback.
                }
            }
            try {
                fs.renameSync(backupPath, path);
                backupCreated = false;
            }
            catch {
                if (originalBytes !== undefined && originalMode !== undefined) {
                    try {
                        fs.writeFileSync(path, originalBytes, { mode: originalMode });
                        fs.chmodSync(path, originalMode);
                    }
                    catch {
                        // The fixed public error below must not reveal restore details.
                    }
                }
            }
        }
        else if (replacementInstalled) {
            try {
                fs.rmSync(path, { force: true });
            }
            catch {
                // The fixed public error below must not reveal cleanup details.
            }
        }
        if (temporaryWriteAttempted && temporaryPath !== undefined) {
            try {
                fs.rmSync(temporaryPath, { force: true });
            }
            catch {
                // The fixed public error below must not reveal cleanup details.
            }
        }
        throw new Error('Profile update failed.');
    }
}
/** Write credentials into the named profile under a dsh home. */
export function writeProfileCredentials(dshHomeDir, profileName, credentials, guided = undefined, fs = { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync }) {
    return writeProfileCredentialsAtPath(profilePatchPath(dshHomeDir, profileName), credentials, guided, fs);
}
