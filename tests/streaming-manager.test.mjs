import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamingCardManager } from '../src/cards/streaming.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const snapshot = (title, status = 'working', content = title) => ({ title, content, rows: [], status, collapsed: true });

function fakeTransport(update) {
    let updateCalls = 0;
    return {
        get updateCalls() { return updateCalls; },
        async sendCard() { return { messageId: 'm1' }; },
        async updateCard(messageId, card) { updateCalls += 1; return update(messageId, card); },
    };
}

async function settle(manager, chatId) {
    for (let i = 0; i < 200; i += 1) {
        const card = manager.active.get(chatId);
        if (card === undefined || !card.flushing) return;
        await sleep(5);
    }
    throw new Error('streaming manager did not settle');
}

test('throttle applies after the first patch and does not drain back-to-back', async () => {
    const times = [];
    let active = 0; let maxActive = 0; let lastTitle = '';
    const tr = fakeTransport(async (_id, card) => {
        active += 1; maxActive = Math.max(maxActive, active);
        times.push(Date.now()); lastTitle = card.header.title.content;
        await sleep(5); active -= 1;
    });
    const m = new StreamingCardManager(tr, { throttleMs: 40 });
    await m.open('c', 'turn');
    const start = Date.now();
    for (let i = 0; i < 30; i += 1) {
        m.patch('c', snapshot('p' + i));
        await sleep(5);
    }
    m.patch('c', snapshot('FINAL', 'done'));
    await m.finalize('c', 'done');
    const elapsed = Date.now() - start;
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(times.length <= 10, 'expected throttled update count, got ' + times.length);
    assert.ok(gaps.every((gap) => gap >= 30), 'gaps below throttle: ' + JSON.stringify(gaps));
    assert.equal(maxActive, 1, 'only one updateCard may be in flight');
    assert.equal(lastTitle, 'FINAL');
    assert.equal(m.isActive('c'), false);
    assert.ok(elapsed < 1000);
});

test('finalize waits for an in-flight final snapshot', async () => {
    const seen = [];
    const tr = fakeTransport(async (_id, card) => {
        seen.push(card.header.title.content);
        await sleep(20);
    });
    const m = new StreamingCardManager(tr, { throttleMs: 40 });
    await m.open('c', 'turn');
    m.patch('c', snapshot('working'));
    m.patch('c', snapshot('DONE', 'done'));
    await m.finalize('c', 'done');
    assert.equal(seen.at(-1), 'DONE');
    assert.equal(seen.filter((x) => x === 'DONE').length, 1);
});

test('a transient update failure is retried and the terminal snapshot lands', async () => {
    let calls = 0;
    const titles = [];
    const tr = fakeTransport(async (_id, card) => {
        calls += 1; titles.push(card.header.title.content);
        if (calls === 1) throw new Error('429 rate limited');
    });
    const m = new StreamingCardManager(tr, { throttleMs: 20, maxRetries: 3, maxRetryDelayMs: 200 });
    await m.open('c', 'turn');
    m.patch('c', snapshot('FINAL', 'done'));
    await m.finalize('c', 'done');
    assert.ok(calls >= 2);
    assert.equal(titles.at(-1), 'FINAL');
});

test('a permanently failing card gives up after maxRetries and finalize resolves', async () => {
    let calls = 0;
    const tr = fakeTransport(async () => { calls += 1; throw new Error('400 bad card'); });
    const m = new StreamingCardManager(tr, { throttleMs: 10, maxRetries: 2, maxRetryDelayMs: 50 });
    await m.open('c', 'turn');
    m.patch('c', snapshot('FINAL', 'done'));
    await m.finalize('c', 'done');
    assert.equal(calls, 3); // one initial + two retries
    assert.equal(m.isActive('c'), false);
});

test('identical sequential payloads are not sent twice', async () => {
    const tr = fakeTransport(async () => {});
    const m = new StreamingCardManager(tr, { throttleMs: 20 });
    await m.open('c', 'turn');
    m.patch('c', snapshot('same'));
    await settle(m, 'c');
    assert.equal(tr.updateCalls, 1);
    m.patch('c', snapshot('same'));
    await settle(m, 'c');
    assert.equal(tr.updateCalls, 1);
});


test('global interval spaces updates across chats', async () => {
    const times = [];
    const tr = fakeTransport(async () => { times.push(Date.now()); await sleep(2); });
    const m = new StreamingCardManager(tr, { throttleMs: 0, globalIntervalMs: 30, maxRetries: 0 });
    await m.open('a', 'ta');
    await m.open('b', 'tb');
    m.patch('a', snapshot('A'));
    m.patch('b', snapshot('B'));
    await Promise.all([m.active.get('a').flushPromise, m.active.get('b').flushPromise]);
    assert.equal(times.length, 2);
    assert.ok(Math.max(...times) - Math.min(...times) >= 20, 'cross-chat patches were not spaced');
});

test('the streaming content buffer keeps a bounded tail', async () => {
    const { capStreamContent, MAX_STREAM_CONTENT_CHARS } = await import('../src/cards/StreamingCardController.js');
    const capped = capStreamContent('x'.repeat(MAX_STREAM_CONTENT_CHARS + 20) + 'TAIL');
    assert.equal(capped.length, MAX_STREAM_CONTENT_CHARS);
    assert.ok(capped.endsWith('TAIL'));
    assert.ok(capped.startsWith('…'));
});
