/**
 * Feishu Web QR login: initialize `/accounts/qrlogin/init`, render the QR in
 * the terminal, poll `/accounts/qrlogin/polling` until the scan completes,
 * follow the cross-login redirect, and return the resulting cookie jar.
 * Mirrors botmux's `loginFeishuWebSession`
 * (`_tmp/botmux/src/setup/open-platform-automation.ts`).
 */
import qrcode from 'qrcode-terminal';
import { MutableCookieJar } from './cookies.js';
const FEISHU_ACCOUNTS_ORIGIN = 'https://accounts.feishu.cn';
const FEISHU_APP_ID = '12';
/** Headers the Feishu accounts API requires. `x-locale` and
 *  `x-terminal-type` are mandatory — omitting them returns 4401
 *  "请求无效" (validated live against accounts.feishu.cn). */
export const FEISHU_COMMON_HEADERS = {
    'x-api-version': '1.0.28',
    'x-device-info': 'device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;' +
        'channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false',
    'x-locale': 'zh-CN',
    'x-terminal-type': '2',
};
/** Terminal QR input payload: the console renders `{qrlogin:{token}}`. */
export function buildFeishuQrPayload(token) {
    return JSON.stringify({ qrlogin: { token } });
}
/** Human text for a QR polling status code. */
export function mapFeishuQrPollingStatus(status) {
    if (status === 2)
        return 'scanned — confirm on your phone';
    if (status === 5)
        return 'QR code expired';
    return 'waiting for the Feishu scan';
}
class FeishuWebSessionError extends Error {
    reason;
    constructor(message, reason) {
        super(message);
        this.reason = reason;
    }
}
function abortError() {
    const error = new Error('Feishu QR login was cancelled');
    error.name = 'AbortError';
    return error;
}
function throwIfAborted(signal) {
    if (signal?.aborted)
        throw abortError();
}
function sleep(ms, signal) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(abortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted)
            onAbort();
    });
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
    }
    return undefined;
}
function assertFeishuApiOk(payload, message) {
    const record = asRecord(payload);
    if (record.code === 0)
        return;
    const msg = pickString(record, ['message', 'msg']) ?? 'unknown error';
    throw new FeishuWebSessionError(`${message}: ${msg}`, 'login_failed');
}
async function initFeishuQrLogin(session, fetcher, authorizeUrl) {
    const endpoint = `${FEISHU_ACCOUNTS_ORIGIN}/accounts/qrlogin/init` +
        `?_r${10000 + Math.floor(Math.random() * 80000)}=${Date.now()}`;
    const { response } = await session.fetchRaw(fetcher, endpoint, {
        method: 'POST',
        headers: {
            ...FEISHU_COMMON_HEADERS,
            'x-app-id': FEISHU_APP_ID,
            accept: 'application/json',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ biz_type: null, redirect_uri: authorizeUrl }),
    });
    const data = (await response.json());
    assertFeishuApiOk(data, 'Feishu QR init failed');
    const stepInfo = asRecord(asRecord(asRecord(data).data).step_info);
    const token = pickString(stepInfo, ['token']);
    const flowKey = response.headers.get('x-flow-key') ?? '';
    if (!flowKey || !token) {
        throw new FeishuWebSessionError('Feishu QR init missing flow key or token', 'login_failed');
    }
    return { flowKey, token };
}
async function pollFeishuQrLogin(session, fetcher, flowKey) {
    const endpoint = `${FEISHU_ACCOUNTS_ORIGIN}/accounts/qrlogin/polling` +
        `?_r${10000 + Math.floor(Math.random() * 80000)}=${Date.now()}`;
    const { response } = await session.fetchRaw(fetcher, endpoint, {
        method: 'POST',
        headers: {
            ...FEISHU_COMMON_HEADERS,
            'x-app-id': FEISHU_APP_ID,
            'x-flow-key': flowKey,
            accept: 'application/json',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ biz_type: null }),
    });
    const data = (await response.json());
    assertFeishuApiOk(data, 'Feishu QR polling failed');
    const payload = asRecord(asRecord(data).data);
    const stepInfo = asRecord(payload.step_info);
    return {
        nextStep: pickString(payload, ['next_step']) ?? null,
        status: typeof stepInfo.status === 'number' ? stepInfo.status : null,
        crossLoginUri: pickString(stepInfo, ['cross_login_uri']) ?? null,
    };
}
/** Render a QR code as terminal text (small, compact). */
export function renderTerminalQr(payload) {
    return new Promise((resolve) => qrcode.generate(payload, { small: true }, (qr) => resolve(qr)));
}
/** Validate a freshly obtained cookie jar against the Feishu web. */
async function validateFeishuWebSession(cookies, fetcher) {
    if (cookies.length === 0)
        return false;
    const session = new MutableCookieJar(cookies);
    try {
        const { response } = await session.fetchRaw(fetcher, 'https://ask.feishu.cn/', {
            method: 'GET',
        });
        return response.ok;
    }
    catch {
        return false;
    }
}
function defaultPrintFeishuQrCode(info) {
    process.stderr.write('\nScan with the Feishu app to log in to the Open Platform:\n\n');
    process.stderr.write(`${info.qrText}\n`);
    process.stderr.write('If this environment cannot display a QR code, re-run with --no-open-platform-auto ' +
        'to configure manually.\n\n');
}
/**
 * Run the full QR login and return a validated cookie jar.
 * @returns cookies on success.
 * @throws {@link FeishuWebSessionError} with a classification reason.
 */
export async function loginFeishuWebSession(options = {}) {
    throwIfAborted(options.signal);
    const fetcher = options.fetchImpl ?? fetch;
    const session = new MutableCookieJar();
    const redirectUrl = 'https://ask.feishu.cn/';
    const qrInit = await initFeishuQrLogin(session, fetcher, redirectUrl);
    const qrPayload = buildFeishuQrPayload(qrInit.token);
    const qrText = await renderTerminalQr(qrPayload);
    const onQrCode = options.onQrCode ?? defaultPrintFeishuQrCode;
    await onQrCode({ qrText, qrPayload });
    const pollIntervalMs = options.pollIntervalMs ?? 1500;
    const maxWaitMs = options.maxWaitMs ?? 180_000;
    const start = Date.now();
    let lastStatusMessage = '';
    for (;;) {
        throwIfAborted(options.signal);
        if (Date.now() - start > maxWaitMs) {
            throw new FeishuWebSessionError('Timed out waiting for the Feishu scan', 'timeout');
        }
        const poll = await pollFeishuQrLogin(session, fetcher, qrInit.flowKey);
        if (poll.nextStep === 'enter_app') {
            if (poll.crossLoginUri) {
                await session.fetchRaw(fetcher, poll.crossLoginUri, { method: 'GET' });
            }
            await session.fetchRaw(fetcher, redirectUrl, { method: 'GET' });
            const cookies = session.toJSON();
            if (!(await validateFeishuWebSession(cookies, fetcher))) {
                throw new FeishuWebSessionError('Scan completed but no reusable Web session was obtained', 'invalid_session');
            }
            return cookies;
        }
        const statusMessage = mapFeishuQrPollingStatus(poll.status);
        if (options.onStatus && statusMessage !== lastStatusMessage) {
            lastStatusMessage = statusMessage;
            await options.onStatus(statusMessage);
        }
        if (poll.status === 5) {
            throw new FeishuWebSessionError('QR code expired', 'qr_expired');
        }
        await sleep(pollIntervalMs, options.signal);
    }
}
/** Classify an unexpected login error into a failure reason. */
export function classifyFeishuLoginError(err) {
    if (err instanceof FeishuWebSessionError)
        return err.reason;
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && err.name === 'AbortError')
        return 'cancelled';
    if (/timeout|timed out|超时/i.test(message))
        return 'timeout';
    if (/expired|过期/i.test(message))
        return 'qr_expired';
    if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network/i.test(message))
        return 'network';
    return 'login_failed';
}
