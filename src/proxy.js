import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Default networking mode: direct. An explicit config or env proxy enables proxying. */
export const DEFAULT_FEISHU_PROXY_URL = '';

const INVALID_PROXY_MESSAGE = 'Invalid Feishu proxy URL configuration.';
const INITIALIZATION_ERROR_MESSAGE = 'Feishu proxy networking initialization failed.';

/** A safe, redacted proxy validation or initialization failure. */
export class ProxyConfigurationError extends Error {
    constructor(message = INVALID_PROXY_MESSAGE) {
        super(message);
        this.name = 'ProxyConfigurationError';
    }
}

function validateProxyUrl(candidate) {
    if (typeof candidate !== 'string' || candidate.trim() === '') {
        throw new ProxyConfigurationError();
    }
    const proxyUrl = candidate.trim();
    const schemeSeparator = proxyUrl.indexOf('://');
    const authority = schemeSeparator === -1
        ? ''
        : proxyUrl.slice(schemeSeparator + 3).split(/[/?#]/, 1)[0];
    if (authority === '' || authority.includes('@') || proxyUrl.includes('#')) {
        throw new ProxyConfigurationError();
    }
    let parsed;
    try {
        parsed = new URL(proxyUrl);
    }
    catch {
        throw new ProxyConfigurationError();
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.hostname === '' ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.hash !== '') {
        throw new ProxyConfigurationError();
    }
    return proxyUrl;
}

/** Resolve and validate the Feishu proxy URL without exposing its contents in errors. */
export function resolveFeishuProxyUrl(config = {}) {
    const candidate = config.proxyUrl ?? process.env.FEISHU_PROXY_URL ?? DEFAULT_FEISHU_PROXY_URL;
    if (candidate === undefined || candidate === null || String(candidate).trim() === '')
        return '';
    return validateProxyUrl(String(candidate));
}

function loadAxios() {
    const loaded = require('axios');
    return loaded.default ?? loaded;
}

function loadHttpsProxyAgent() {
    const loaded = require('https-proxy-agent');
    return loaded.HttpsProxyAgent ?? loaded.default ?? loaded;
}

function loadUndici() {
    return require('undici');
}

/** Create a fetch implementation whose requests always use one proxy dispatcher. */
export function createProxyFetch(proxyUrl, deps = {}) {
    return createDisposableProxyFetch(proxyUrl, deps).fetch;
}

/** Create a proxy-backed fetch implementation with explicit dispatcher cleanup. */
export function createDisposableProxyFetch(proxyUrl, deps = {}) {
    if (proxyUrl === undefined || proxyUrl === null || String(proxyUrl).trim() === '') {
        const fetchImpl = deps.fetch ?? globalThis.fetch;
        if (typeof fetchImpl !== 'function')
            throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
        return { fetch: (input, init) => fetchImpl(input, init), dispose: async () => { } };
    }
    const validatedProxyUrl = validateProxyUrl(proxyUrl);
    try {
        const loaded = deps.ProxyAgent === undefined || deps.fetch === undefined ? loadUndici() : undefined;
        const ProxyAgent = deps.ProxyAgent ?? loaded?.ProxyAgent;
        const fetchImpl = deps.fetch ?? loaded?.fetch;
        if (typeof ProxyAgent !== 'function' || typeof fetchImpl !== 'function') {
            throw new TypeError('invalid Undici proxy dependency');
        }
        const dispatcher = new ProxyAgent(validatedProxyUrl);
        let disposalPromise;
        return {
            fetch: (input, init) => fetchImpl(input, { ...init, dispatcher }),
            dispose: () => {
                disposalPromise ??= closeProxyDispatcher(dispatcher);
                return disposalPromise;
            },
        };
    }
    catch {
        throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
    }
}

/** Close a proxy dispatcher gracefully, falling back to destroy when needed. */
async function closeProxyDispatcher(dispatcher) {
    if (typeof dispatcher?.close === 'function') {
        await dispatcher.close();
    }
    else if (typeof dispatcher?.destroy === 'function') {
        await dispatcher.destroy();
    }
}

/** Install one proxy dispatcher used by Node's global fetch implementation. */
export function installGlobalFetchProxy(proxyUrl, deps = {}) {
    if (proxyUrl === undefined || proxyUrl === null || String(proxyUrl).trim() === '') {
        return { dispatcher: undefined, dispose: async () => { } };
    }
    const validatedProxyUrl = validateProxyUrl(proxyUrl);
    try {
        const loaded = deps.ProxyAgent === undefined ||
            deps.getGlobalDispatcher === undefined ||
            deps.setGlobalDispatcher === undefined
            ? loadUndici()
            : undefined;
        const ProxyAgent = deps.ProxyAgent ?? loaded?.ProxyAgent;
        const getGlobalDispatcher = deps.getGlobalDispatcher ?? loaded?.getGlobalDispatcher;
        const setGlobalDispatcher = deps.setGlobalDispatcher ?? loaded?.setGlobalDispatcher;
        if (typeof ProxyAgent !== 'function' ||
            typeof getGlobalDispatcher !== 'function' ||
            typeof setGlobalDispatcher !== 'function') {
            throw new TypeError('invalid Undici proxy dependency');
        }
        const previousDispatcher = getGlobalDispatcher();
        const dispatcher = new ProxyAgent(validatedProxyUrl);
        try {
            setGlobalDispatcher(dispatcher);
        }
        catch {
            void closeProxyDispatcher(dispatcher).catch(() => { });
            throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
        }
        let disposalPromise;
        const dispose = () => {
            if (disposalPromise === undefined) {
                disposalPromise = (async () => {
                    let failed = false;
                    try {
                        setGlobalDispatcher(previousDispatcher);
                    }
                    catch {
                        failed = true;
                    }
                    try {
                        await closeProxyDispatcher(dispatcher);
                    }
                    catch {
                        failed = true;
                    }
                    if (failed) {
                        throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
                    }
                })();
            }
            return disposalPromise;
        };
        return { dispatcher, dispose };
    }
    catch {
        throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
    }
}

/**
 * Build the only HTTP path used for Feishu REST and WebSocket discovery.
 * Initialization is fail-closed: dependency, agent, Axios, or interceptor
 * failures throw a redacted error rather than returning a direct client.
 */
export function createProxyNetwork(proxyUrl, deps = {}) {
    const direct = proxyUrl === undefined || proxyUrl === null || String(proxyUrl).trim() === '';
    const validatedProxyUrl = direct ? '' : validateProxyUrl(proxyUrl);
    try {
        const axios = deps.axios ?? loadAxios();
        const HttpsProxyAgent = direct ? undefined : (deps.HttpsProxyAgent ?? loadHttpsProxyAgent());
        if (typeof axios?.create !== 'function' || (!direct && typeof HttpsProxyAgent !== 'function')) {
            throw new TypeError('invalid proxy networking dependency');
        }
        const agent = direct ? undefined : new HttpsProxyAgent(validatedProxyUrl);
        const httpInstance = axios.create(direct
            ? { proxy: false }
            : { proxy: false, httpAgent: agent, httpsAgent: agent });
        httpInstance.interceptors.request.use((request) => {
            if (request.headers && !request.headers['User-Agent']) {
                request.headers['User-Agent'] = 'dsh-feishu';
            }
            return request;
        }, undefined, { synchronous: true });
        httpInstance.interceptors.response.use((response) => {
            if (response.config.$return_headers) {
                return { data: response.data, headers: response.headers };
            }
            return response.data;
        });
        return { httpInstance, agent };
    }
    catch {
        throw new ProxyConfigurationError(INITIALIZATION_ERROR_MESSAGE);
    }
}
