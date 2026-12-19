import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFeishuProxyUrl, createDisposableProxyFetch, createProxyNetwork, installGlobalFetchProxy, DEFAULT_FEISHU_PROXY_URL } from '../src/proxy.js';

test('a blank proxy URL means direct by default and explicit proxy URLs are kept', () => {
    assert.equal(DEFAULT_FEISHU_PROXY_URL, '');
    assert.equal(resolveFeishuProxyUrl({}), '');
    assert.equal(resolveFeishuProxyUrl({ proxyUrl: '' }), '');
    assert.equal(resolveFeishuProxyUrl({ proxyUrl: 'http://127.0.0.1:7890' }), 'http://127.0.0.1:7890');
    assert.throws(() => resolveFeishuProxyUrl({ proxyUrl: 'not a url' }));
});

test('direct disposable fetch calls global-like fetch without a proxy dispatcher', async () => {
    let seen;
    const fetchImpl = async (input, init) => { seen = init; return new Response('ok'); };
    const net = createDisposableProxyFetch('', { fetch: fetchImpl });
    const response = await net.fetch('https://open.feishu.cn/', { method: 'GET' });
    assert.equal(await response.text(), 'ok');
    assert.equal(seen.dispatcher, undefined);
    await net.dispose();
});

test('direct proxy network uses axios without an agent; proxy mode still builds agent options', () => {
    let captured;
    const instance = { interceptors: { request: { use() {} }, response: { use() {} } } };
    const fakeAxios = { create(options) { captured = options; return instance; } };
    const direct = createProxyNetwork('', { axios: fakeAxios });
    assert.equal(direct.httpInstance, instance);
    assert.equal(direct.agent, undefined);
    assert.deepEqual(captured, { proxy: false });
    const proxy = createProxyNetwork('http://127.0.0.1:7890', { axios: fakeAxios, HttpsProxyAgent: class { constructor(url) { this.url = url; } } });
    assert.equal(captured.httpAgent.url, 'http://127.0.0.1:7890');
    assert.equal(proxy.agent.url, 'http://127.0.0.1:7890');
});

test('direct global fetch install is a no-op handle with a dispose', async () => {
    const handle = installGlobalFetchProxy('');
    assert.equal(handle.dispatcher, undefined);
    await handle.dispose();
});
