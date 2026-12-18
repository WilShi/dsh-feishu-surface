/**
 * Feishu Open Platform console API client: loads a console page with the
 * session cookies, extracts `window.csrfToken` and the final origin (some
 * tenants redirect the console to open.larkoffice.com), then issues
 * `POST /developers/v1/*` calls the same way the console frontend does.
 * Mirrors botmux's `createOpenPlatformApiClient`
 * (`_tmp/botmux/src/setup/open-platform-automation.ts`).
 */
import { MutableCookieJar } from './cookies.js';
import { extractOpenPlatformCsrfToken, extractOpenPlatformSessionIdentity, } from './session.js';
/** Error carrying the console API payload for diagnostics. */
export class OpenPlatformApiError extends Error {
    payload;
    status;
    constructor(message, payload, status) {
        super(message);
        this.payload = payload;
        this.status = status;
    }
}
function summarizeOpenPlatformPayload(payload) {
    if (!payload || typeof payload !== 'object')
        return String(payload);
    const record = payload;
    const summary = {};
    for (const key of ['code', 'msg', 'message', 'error', 'error_msg']) {
        if (record[key] !== undefined)
            summary[key] = record[key];
    }
    return JSON.stringify(summary).slice(0, 500);
}
/** Create a console client for the given session cookies. */
export async function createOpenPlatformApiClient(cookies, options = {}) {
    const fetcher = options.fetchImpl ?? fetch;
    const session = new MutableCookieJar(cookies);
    let csrfToken = null;
    let apiOrigin = 'https://open.feishu.cn';
    let referer = `${apiOrigin}/app`;
    let identity;
    try {
        const page = await session.fetchTextWithUrl(fetcher, `${apiOrigin}/app`);
        apiOrigin = new URL(page.finalUrl).origin;
        referer = page.finalUrl;
        csrfToken = extractOpenPlatformCsrfToken(page.text);
        identity = extractOpenPlatformSessionIdentity(page.text) ?? undefined;
    }
    catch (error) {
        return {
            ok: false,
            reason: 'network',
            message: `Failed to load the Open Platform page: ${safeErrorMessage(error)}`,
        };
    }
    if (!csrfToken) {
        return {
            ok: false,
            reason: 'missing_csrf',
            message: 'The Open Platform page did not return window.csrfToken; the Web session may be ' +
                'expired or not fully logged in',
        };
    }
    const request = async (path, body, contentType) => {
        const url = `${apiOrigin}${path}`;
        const { response } = await session.fetchRaw(fetcher, url, {
            method: 'POST',
            headers: {
                accept: 'application/json, text/plain, */*',
                origin: apiOrigin,
                referer,
                'x-csrf-token': csrfToken,
                ...(contentType ? { 'content-type': contentType } : {}),
            },
            ...(body !== undefined ? { body } : {}),
        });
        let data = null;
        try {
            data = (await response.json());
        }
        catch {
            data = null;
        }
        if (!response.ok) {
            throw new OpenPlatformApiError(`HTTP ${response.status} ${path}: ${summarizeOpenPlatformPayload(data)}`, data, response.status);
        }
        if (data &&
            typeof data === 'object' &&
            typeof data.code === 'number' &&
            data.code !== 0) {
            throw new OpenPlatformApiError(`code=${data.code} msg=${data.msg ?? data.message ?? ''}`, data, response.status);
        }
        return data;
    };
    const postJson = async (path, body) => request(path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : 'application/json');
    const postForm = async (path, body) => request(path, body);
    return {
        ok: true,
        client: { apiOrigin, postJson, postForm },
        ...(identity !== undefined ? { identity } : {}),
    };
}
/** True when the console denied access to the app (not an automation bug). */
export function openPlatformOwnerAccessDenied(error) {
    if (!(error instanceof OpenPlatformApiError))
        return false;
    const payload = error.payload;
    return error.status === 403 && payload?.code === 10003;
}
function safeErrorMessage(error) {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/[A-Za-z0-9_=-]{24,}/g, '***');
}
