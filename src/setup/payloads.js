/**
 * Payload builders and response extractors for the Open Platform console's
 * `/developers/v1/*` internal APIs, mirroring the console frontend and
 * botmux's open-platform automation. Each builder/extractor is pure and unit
 * tested; the automation flows in `configure.ts` / `create-app.ts` call them.
 */
import { APP_EVENTS, CARD_CALLBACKS, LONG_CONNECTION_EVENT_MODE } from './manifest.js';
/** Console app-catalog template id for the "one-click agent" launcher. */
export const ONECLICK_APP_MANIFEST_TEMPLATE_ID = 'developer_console';
/** Build the scope-update payload (console `updateScope`). */
export function buildScopeUpdatePayload(appId, mapped) {
    return {
        clientId: appId,
        appScopeIDs: mapped.tenantScopeIds,
        userScopeIDs: mapped.userScopeIds,
        scopeIds: [],
        operation: 'add',
        isDeveloperPanel: true,
    };
}
/** Build the safe-settings payload (empty redirect whitelist = unrestricted). */
export function buildSafeSettingPayload(appId) {
    return { clientId: appId, redirectURL: [] };
}
/** Build the incremental event-subscription payload (console `updateEvent`). */
export function buildEventSubscriptionPayload(appId, eventMode, appEvents, userEvents = [], events = []) {
    return {
        clientId: appId,
        operation: 'add',
        events,
        appEvents,
        userEvents,
        eventMode,
    };
}
/** Build the incremental callback-subscription payload (console `updateCallback`). */
export function buildCallbackSubscriptionPayload(appId, callbackMode, callbacks) {
    return {
        clientId: appId,
        operation: 'add',
        callbacks,
        callbackMode,
    };
}
/** Build the manifest-template create payload (console "one-click" launcher). */
export function buildManifestTemplateCreatePayload(name, description, avatar, cid) {
    return {
        appManifestTemplateID: ONECLICK_APP_MANIFEST_TEMPLATE_ID,
        createAppUserCustomField: {
            i18n: { zh_cn: { name, description } },
            avatar,
            primaryLang: 'zh_cn',
        },
        cid,
        HTTPHead: {},
    };
}
/**
 * Build the app-version create payload. `visibleSuggest` is FULL-OVERWRITE:
 * for an existing app the caller must read the online visibility
 * (`/developers/v1/visible/online`) and pass it through; for a brand-new app
 * pass the creator's member id so the version auto-enables on publish.
 */
export function buildAppVersionCreatePayload(appVersion, visibleSuggest) {
    return {
        appVersion,
        mobileDefaultAbility: 'bot',
        pcDefaultAbility: 'bot',
        changeLog: 'Initial bot release.',
        visibleSuggest: {
            departments: [...visibleSuggest.departments],
            members: [...visibleSuggest.members],
            groups: [...visibleSuggest.groups],
            isAll: visibleSuggest.isAll,
        },
        blackVisibleSuggest: {
            departments: [],
            members: [],
            groups: [],
            isAll: 0,
        },
    };
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
}
function pickString(record, keys) {
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string' && value)
            return value;
        if (typeof value === 'number' && Number.isFinite(value))
            return String(value);
    }
    return undefined;
}
function uniqueStrings(values) {
    return [
        ...new Set(values.filter((value) => typeof value === 'string' && value !== '')),
    ];
}
function asVisibilityGroup(value) {
    const record = asRecord(value);
    const stringArray = (key) => {
        const raw = record[key];
        return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : [];
    };
    const isAll = typeof record.isAll === 'number' ? record.isAll : 0;
    return {
        departments: stringArray('departments'),
        members: stringArray('members'),
        groups: stringArray('groups'),
        isAll,
    };
}
/**
 * Parse the online-visibility payload. Fails loud (throws) when the shape is
 * unexpected: the caller must never publish a version that silently resets
 * the visibility of an existing app.
 */
export function parseOnlineVisibility(payload) {
    const data = asRecord(asRecord(payload).data);
    const visible = asVisibilityGroup(data.visibleSuggest ?? data.visible_suggest);
    const black = asVisibilityGroup(data.blackVisibleSuggest ?? data.black_visible_suggest);
    if (visible.departments.length === 0 &&
        visible.members.length === 0 &&
        visible.groups.length === 0 &&
        !Object.hasOwn(data, 'visibleSuggest') &&
        !Object.hasOwn(data, 'visible_suggest')) {
        throw new Error('visibility payload missing visibleSuggest');
    }
    return {
        visibleSuggest: visible,
        blackVisibleSuggest: black,
    };
}
function extractEventIds(value) {
    if (!Array.isArray(value))
        return [];
    return uniqueStrings(value
        .map((item) => (typeof item === 'string' ? item : pickString(asRecord(item), ['id'])))
        .filter((item) => item !== undefined));
}
function extractEventIdsFromDetails(value) {
    if (!Array.isArray(value))
        return [];
    return uniqueStrings(value.flatMap((group) => extractEventIds(asRecord(group).items)));
}
/** Parse the event-state payload (console `getEvent`). */
export function extractOpenPlatformEventState(payload) {
    const root = asRecord(payload);
    const wrapped = asRecord(root.data);
    const data = Object.keys(wrapped).length > 0 ? wrapped : root;
    const appEvents = uniqueStrings([
        ...extractEventIds(data.appEvents),
        ...extractEventIdsFromDetails(data.appEventDetails),
    ]);
    const userEvents = uniqueStrings([
        ...extractEventIds(data.userEvents),
        ...extractEventIdsFromDetails(data.userEventDetails),
    ]);
    const genericEvents = uniqueStrings([
        ...extractEventIds(data.events),
        ...extractEventIdsFromDetails(data.eventDetails),
    ]);
    const eventMode = typeof data.eventMode === 'number' && Number.isFinite(data.eventMode)
        ? data.eventMode
        : undefined;
    return {
        ...(eventMode !== undefined ? { eventMode } : {}),
        events: uniqueStrings([...genericEvents, ...appEvents, ...userEvents]),
        appEvents,
        userEvents,
    };
}
/** Parse the callback-state payload (console `getCallback`). */
export function extractOpenPlatformCallbackState(payload) {
    const root = asRecord(payload);
    const wrapped = asRecord(root.data);
    const data = Object.keys(wrapped).length > 0 ? wrapped : root;
    const callbackMode = typeof data.callbackMode === 'number' && Number.isFinite(data.callbackMode)
        ? data.callbackMode
        : undefined;
    return {
        ...(callbackMode !== undefined ? { callbackMode } : {}),
        callbacks: extractEventIds(data.callbacks),
    };
}
function collectScopeEntries(value, bucket, out) {
    if (Array.isArray(value)) {
        for (const item of value)
            collectScopeEntries(item, bucket, out);
        return;
    }
    if (!value || typeof value !== 'object')
        return;
    const record = value;
    // The console catalog is shape-variable across tenants/apps: accept every
    // known key spelling and recurse into ANY object field (not just a fixed
    // set) — mirroring botmux's open-platform automation, which provably works
    // against the live console.
    const name = pickString(record, ['scope_name', 'scopeName', 'name', 'key', 'scopeKey']);
    const id = pickString(record, ['id', 'scope_id', 'scopeId', 'scopeID']);
    if (name !== undefined && id !== undefined)
        out.push({
            id,
            ...(name !== undefined ? { name } : {}),
            ...(bucket ? { bucket } : {}),
        });
    for (const [key, child] of Object.entries(record)) {
        const nextBucket = /user/i.test(key)
            ? 'user'
            : /app|client|tenant/i.test(key)
                ? 'tenant'
                : bucket;
        if (child && typeof child === 'object')
            collectScopeEntries(child, nextBucket, out);
    }
}
/** Extract the deduplicated scope catalog from `/developers/v1/scope/all/:appId`. */
export function extractOpenPlatformScopeEntries(payload) {
    const out = [];
    collectScopeEntries(payload, undefined, out);
    const seen = new Set();
    return out.filter((entry) => {
        const key = `${entry.bucket ?? 'any'}:${entry.id}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
}
/** Map manifest scope names to catalog ids; names absent from the catalog are reported. */
export function mapManifestScopesToOpenPlatformIds(scopes, catalog) {
    const tenant = scopes.filter((scope) => scope.startsWith('im:'));
    const user = scopes.filter((scope) => !scope.startsWith('im:'));
    const idsFor = (names, bucket) => names
        .map((name) => {
        // Match by NAME first (the catalog id is an opaque hash); prefer the
        // exact bucket, then a bucket-less entry, then any entry — mirroring
        // botmux's open-platform automation.
        const entry = catalog.find((e) => e.name === name && e.bucket === bucket) ??
            catalog.find((e) => e.name === name && e.bucket === undefined) ??
            catalog.find((e) => e.name === name);
        return entry?.id;
    })
        .filter((id) => id !== undefined);
    const tenantIds = idsFor(tenant, 'tenant');
    const userIds = idsFor(user, 'user');
    // `missing` is judged on the SCOPE NAMES that did not resolve to a catalog
    // id — never on the resolved ids (an opaque hash like `1015256` can never
    // equal the manifest name, so comparing ids would misreport every scope).
    const resolved = new Set([
        ...tenant.filter((_, i) => tenantIds[i] !== undefined),
        ...user.filter((_, i) => userIds[i] !== undefined),
    ]);
    return {
        tenantScopeIds: tenantIds,
        userScopeIds: userIds,
        missing: scopes.filter((scope) => !resolved.has(scope)),
    };
}
/** Compute the next patch version (max existing triple + 1); includes drafts. */
export function nextAppVersion(payload) {
    const data = asRecord(asRecord(payload).data);
    const versions = Array.isArray(data.versions) ? data.versions : [];
    const triples = versions
        .map((item) => pickString(asRecord(item), ['appVersion']))
        .filter((version) => version !== undefined)
        .map((version) => version.split('.').map((part) => Number.parseInt(part, 10)))
        .filter((parts) => parts.length === 3 && parts.every((part) => Number.isFinite(part)));
    if (triples.length === 0)
        return '0.0.1';
    const max = triples.reduce((a, b) => {
        for (let i = 0; i < 3; i += 1) {
            const aPart = a[i] ?? 0;
            const bPart = b[i] ?? 0;
            if (bPart !== aPart)
                return bPart > aPart ? b : a;
        }
        return a;
    });
    return [max[0] ?? 0, max[1] ?? 0, (max[2] ?? 0) + 1].join('.');
}
/** Extract the version id from `app_version/create` (several response shapes). */
export function extractVersionId(payload) {
    const direct = pickString(asRecord(payload), ['versionId', 'version_id', 'id']);
    if (direct)
        return direct;
    const data = asRecord(asRecord(payload).data);
    return (pickString(data, ['versionId', 'version_id', 'id']) ??
        pickString(asRecord(data.appVersion), ['versionId', 'version_id', 'id']));
}
/** List apps visible to the current session (console `getAppList`). */
export async function listOpenPlatformApps(client, options = {}) {
    const pageSize = options.pageSize ?? 100;
    const maxApps = options.maxApps ?? 500;
    const out = [];
    for (let cursor = 0; cursor < maxApps; cursor += pageSize) {
        const payload = await client.postJson('/developers/v1/app/list', {
            Count: pageSize,
            Cursor: cursor,
            QueryFilter: {},
        });
        const record = asRecord(payload);
        const data = asRecord(record.data);
        const apps = Array.isArray(data.apps)
            ? data.apps
            : Array.isArray(record.apps)
                ? record.apps
                : [];
        for (const item of apps) {
            const rec = asRecord(item);
            const clientId = pickString(rec, ['clientId', 'client_id', 'appId', 'app_id', 'appID']);
            if (!clientId?.startsWith('cli_'))
                continue;
            const name = pickString(rec, ['name', 'appName', 'app_name']) ?? clientId;
            const description = pickString(rec, ['description', 'desc', 'appDesc', 'app_desc']);
            out.push({ clientId, name, ...(description ? { description } : {}) });
        }
        const totalCount = typeof data.totalCount === 'number'
            ? data.totalCount
            : typeof record.totalCount === 'number'
                ? record.totalCount
                : undefined;
        if (apps.length < pageSize)
            break;
        if (totalCount !== undefined && cursor + pageSize >= totalCount)
            break;
    }
    return out;
}
/** Read an app's secret (read-only; never hits the reset endpoints). */
export async function fetchOpenPlatformAppSecret(client, clientId) {
    const payload = await client.postJson(`/developers/v1/secret/${clientId}`, {});
    const record = asRecord(payload);
    const secret = pickString(asRecord(record.data), ['secret']) ?? pickString(record, ['secret']);
    if (!secret)
        throw new Error('The Open Platform did not return a secret field');
    return secret;
}
/** The surface's required subscriptions; used by the fail-closed check. */
export const REQUIRED_EVENTS = APP_EVENTS;
export const REQUIRED_CALLBACKS = CARD_CALLBACKS;
export { LONG_CONNECTION_EVENT_MODE };
