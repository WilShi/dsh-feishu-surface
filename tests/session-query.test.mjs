import test from 'node:test';
import assert from 'node:assert/strict';
import { listSessions, clearSessionQueryCache } from '../src/session-query.js';
import { Bridge } from '../src/bridge.js';

function makeRecord(id, overrides = {}) {
    return { header: { id, createdAt: 1000, cwd: '/work', ...overrides }, live: false, persisted: true };
}
function makeCtx(records, { titles = {}, projections, failList = false, failTitles = false } = {}) {
    const calls = { list: 0, titles: 0, titleIds: [] };
    const listeners = [];
    let listFailure = failList;
    let titleFailure = failTitles;
    const query = {
        async listSessions() { calls.list++; if (listFailure) throw new Error('list boom'); return records; },
        async readTitleSnapshots(ids) { calls.titles++; calls.titleIds.push([...ids]); if (titleFailure) throw new Error('titles boom'); return ids.map((sessionId) => ({ sessionId, status: 'fulfilled', value: { ...(titles[sessionId] === undefined ? {} : { title: { title: titles[sessionId] } }) } })); },
    };
    const ctx = {
        logger: { warn() {}, debug() {}, info() {} },
        get(name) {
            if (name === 'sessionQuery') return query;
            if (name === 'sessionProjections') return projections;
            return undefined;
        },
        on(event, callback) { if (event === 'session/event') listeners.push(callback); return () => {}; },
    };
    return { ctx, calls, listeners, setListFailure(v) { listFailure = v; }, setTitleFailure(v) { titleFailure = v; } };
}

test('listSessions caches and single-flights both records and titles', async () => {
    const records = [makeRecord('a'), makeRecord('b')];
    const h = makeCtx(records, { titles: { a: 'Alpha', b: 'Beta' } });
    const [first, second] = await Promise.all([listSessions(h.ctx), listSessions(h.ctx)]);
    assert.equal(first.length, 2);
    assert.equal(second[0].title, 'Alpha');
    assert.equal(h.calls.list, 1);
    assert.equal(h.calls.titles, 1);
    const third = await listSessions(h.ctx);
    assert.equal(third[1].title, 'Beta');
    assert.equal(h.calls.list, 1);
    assert.equal(h.calls.titles, 1);
});

test('projection cache hits skip the expensive title read', async () => {
    const records = [makeRecord('a'), makeRecord('b'), makeRecord('c')];
    const projections = {
        getProjectionsFromCache(header) {
            if (header.id === 'a') return { values: { title: 'Projected A' } };
            if (header.id === 'b') return { values: { title: null } };
            return undefined;
        },
    };
    const h = makeCtx(records, { titles: { c: 'From log' }, projections });
    const rows = await listSessions(h.ctx);
    assert.deepEqual(rows.map((r) => r.title), ['Projected A', undefined, 'From log']);
    assert.deepEqual(h.calls.titleIds, [['c']]);
    assert.equal(h.calls.titles, 1);
});

test('session/title invalidates the cached title without rereading logs', async () => {
    const h = makeCtx([makeRecord('a')], { titles: { a: 'Old' } });
    assert.equal((await listSessions(h.ctx))[0].title, 'Old');
    assert.equal(h.calls.titles, 1);
    assert.equal(h.listeners.length, 1);
    h.listeners[0]({ id: 'a' }, { type: 'session/title', data: { title: 'New' } });
    assert.equal((await listSessions(h.ctx))[0].title, 'New');
    assert.equal(h.calls.titles, 1);
});

test('includeTitles false does not read title snapshots', async () => {
    const h = makeCtx([makeRecord('a')], { titles: { a: 'Alpha' } });
    const rows = await listSessions(h.ctx, { includeTitles: false });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, undefined);
    assert.equal(h.calls.titles, 0);
});

test('a failed list is not cached and a later call can succeed', async () => {
    const h = makeCtx([makeRecord('a')], { titles: { a: 'Alpha' }, failList: true });
    await assert.rejects(listSessions(h.ctx), /list boom/);
    h.setListFailure(false);
    const rows = await listSessions(h.ctx);
    assert.equal(rows[0].title, 'Alpha');
    assert.equal(h.calls.list, 2);
});

test('a failed title read still returns rows and caches the miss', async () => {
    const h = makeCtx([makeRecord('a')], { failTitles: true });
    const rows = await listSessions(h.ctx);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, undefined);
    assert.equal(h.calls.titles, 1);
    h.setTitleFailure(false);
    await listSessions(h.ctx);
    assert.equal(h.calls.titles, 1);
});

test('loadSessions degrades to bound sessions when the query throws', async () => {
    const bridge = Object.create(Bridge.prototype);
    const chatMap = new Map([['c1', 's1']]);
    bridge.options = {
        sessionVisibility: 'workspace',
        sessionMap: {
            get: (chatId) => chatMap.get(chatId),
            cwdFor: () => '/work',
            chats: () => ['c1'],
            sessionsFor: () => ['s1'],
        },
        agentStore: { get: () => undefined },
        listSessions: async () => { throw new Error('boom'); },
        getWorkspaceRegistry: () => undefined,
        logger: { warn() {}, debug() {}, info() {} },
    };
    bridge.loadArchivedSessionIds = async () => new Set();
    const rows = await bridge.loadSessions('c1', false, 'workspace');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sessionId, 's1');
    assert.equal(rows[0].current, true);
});


test('projection lastPromptAt drives lastActivityAt and sorted order', async () => {
    const records = [makeRecord('old', { createdAt: 1000 }), makeRecord('new', { createdAt: 2000 })];
    const projections = { getProjectionsFromCache(header) {
        return { values: { title: header.id, sessionListMetadata: { blank: false, lastPromptAt: header.id === 'old' ? 9000 : 3000 } } };
    } };
    const h = makeCtx(records, { projections });
    const rows = await listSessions(h.ctx);
    assert.deepEqual(rows.map((r) => r.sessionId), ['old', 'new']);
    assert.deepEqual(rows.map((r) => r.lastActivityAt), [9000, 3000]);
    assert.equal(h.calls.titles, 0);
});

test('query filters by session id, title and cwd after title resolution', async () => {
    const records = [makeRecord('a', { cwd: '/alpha' }), makeRecord('b', { cwd: '/beta' })];
    const h = makeCtx(records, { titles: { a: 'Alpha chat', b: 'Beta chat' } });
    const byTitle = await listSessions(h.ctx, { query: 'alpha' });
    assert.deepEqual(byTitle.map((r) => r.sessionId), ['a']);
    const byCwd = await listSessions(h.ctx, { query: '/beta' });
    assert.deepEqual(byCwd.map((r) => r.sessionId), ['b']);
    const byId = await listSessions(h.ctx, { query: 'b' });
    assert.deepEqual(byId.map((r) => r.sessionId), ['b']);
});

test('a hung query aborts via the timeout signal and the next call can retry', async () => {
    const h = makeCtx([makeRecord('a')], { titles: { a: 'Alpha' } });
    const query = h.ctx.get('sessionQuery');
    const original = query.listSessions;
    let sawSignal = false;
    query.listSessions = (signal) => {
        sawSignal = signal !== undefined;
        return new Promise(() => {});
    };
    await assert.rejects(listSessions(h.ctx, { timeoutMs: 20 }), /timed out/);
    assert.equal(sawSignal, true);
    query.listSessions = original;
    const rows = await listSessions(h.ctx, { timeoutMs: 5000 });
    assert.equal(rows[0].title, 'Alpha');
});
test('listSessions preserves origin so session management can hide background subagent tasks', async()=>{
    const h=makeCtx([makeRecord('main'),makeRecord('child',{origin:'subagent',parentSession:'main'})]);
    const rows=await listSessions(h.ctx,{includeTitles:false});
    assert.equal(rows.length,2);assert.equal(rows[0].origin,undefined);assert.equal(rows[1].origin,'subagent');
    assert.equal(h.calls.titles,0);
});
