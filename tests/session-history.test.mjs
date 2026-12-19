import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.js';
import { sessionHistoryMessages, sessionHistoryPage, SESSION_HISTORY_PAGE_SIZE } from '../src/session-history.js';
import { buildSessionHistoryCard, buildSessionDetailCard } from '../src/cards/session-list.js';
import { SessionHistoryAction, SessionHistoryPageAction } from '../src/panel/actions/SessionActions.js';

const events = [
    { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } } },
    { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: '<system-reminder>' }], source: { kind: 'runtime-context' } } },
    { type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'text', text: '你好！' }] } } },
    { type: 'tool/call', time: 4, data: { name: 'bash' } },
    { type: 'user/message', time: 5, data: { content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } } },
    { type: 'assistant/message', time: 6, data: { message: { content: [{ type: 'text', text: '好的' }] } } },
];

test('session history filters runtime-context user messages and keeps conversation order', () => {
    const messages = sessionHistoryMessages(events);
    assert.deepEqual(messages.map((m) => [m.role, m.text]), [['user', '你好'], ['assistant', '你好！'], ['user', '继续'], ['assistant', '好的']]);
});

test('session history pages newest first but keeps one page chronological', () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'm' + i }));
    assert.equal(SESSION_HISTORY_PAGE_SIZE, 4);
    const first = sessionHistoryPage(messages, 0);
    assert.equal(first.pageCount, 3);
    assert.deepEqual(first.messages.map((m) => m.text), ['m6', 'm7', 'm8', 'm9']);
    const last = sessionHistoryPage(messages, 2);
    assert.deepEqual(last.messages.map((m) => m.text), ['m0', 'm1']);
    assert.equal(sessionHistoryPage(messages, 99).page, 2);
});

test('session history card renders a page with older/newer navigation', () => {
    const detail = { sessionId: 's1', title: 'history title', messages: Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'message ' + i })) };
    const card = buildSessionHistoryCard(detail, 0);
    const text = JSON.stringify(card);
    assert.match(text, /history title/);
    assert.match(text, /message 8/);
    assert.match(text, /session-history-page/);
    const pageAction = card.elements.flatMap((e) => e.actions ?? []).find((a) => a.value?.kind === 'session-history-page');
    assert.equal(Number(pageAction.value.page), 1);
    assert.match(text, /Page 1\/3/);
});

test('session detail exposes View history only for a non-empty conversation', () => {
    const view = { sessionId: 's1', title: 't', cwd: '/w', createdAt: 1, lastActivityAt: 2, messageCount: 2, lastSummary: 'ok', live: false, current: false, archived: false };
    const withHistory = JSON.stringify(buildSessionDetailCard(view, false, false));
    assert.match(withHistory, /session-history/);
    const empty = JSON.stringify(buildSessionDetailCard({ ...view, messageCount: 0 }, false, false));
    assert.doesNotMatch(empty, /session-history/);
});

test('sessionVisibility all allows every session regardless of its origin', async () => {
    const bridge = Object.create(Bridge.prototype);
    bridge.options = { sessionVisibility: 'all' };
    assert.equal(await bridge.canAccessSession('chat-a', 'anything'), true);
});

test('a session last bound to another Feishu chat can be switched to this chat', async () => {
    const bridge = Object.create(Bridge.prototype);
    const entries = new Map([['chat-a', 's1']]);
    const sessionMap = {
        get: (chatId) => entries.get(chatId),
        chatFor: (sessionId) => [...entries].find(([, id]) => id === sessionId)?.[0],
        set: (chatId, sessionId) => { for (const [c, s] of entries) if (s === sessionId) entries.delete(c); entries.set(chatId, sessionId); },
        setCwd: async () => {},
        cwdFor: () => '/w',
        setAgentPreset: async () => {},
        persist: async () => {},
    };
    bridge.options = { sessionVisibility: 'all', sessionMap, agentStore: { get: () => undefined, resume: async () => ({ ctx: {} }) }, logger: { warn() {}, info() {}, debug() {} } };
    bridge.refuseWhileWorking = () => false;
    bridge.agentPresetsService = () => undefined;
    bridge.resetChatState = () => {};
    const result = await bridge.resumeSession('chat-b', 's1', '/w');
    assert.equal(result.kind, 'success');
    assert.equal(sessionMap.get('chat-b'), 's1');
    assert.equal(sessionMap.get('chat-a'), undefined);
});

test('session-history action opens the history view and page action stays on that view', async () => {
    const pushes = [];
    const transitions = [];
    const ctx = {
        panelViewFor: () => ({ kind: 'session-detail', sessionId: 's1' }),
        canAccessSession: async () => true,
        pushPanel: async (...args) => pushes.push(args),
        replacePanel: async (...args) => transitions.push(args),
    };
    await new SessionHistoryAction().transition(ctx, { chatId: 'c', value: { kind: 'session-history', sessionId: 's1' } });
    assert.deepEqual(pushes, [['c', { kind: 'session-history', sessionId: 's1', page: 0 }]]);
    ctx.panelViewFor = () => ({ kind: 'session-history', sessionId: 's1', page: 0 });
    await new SessionHistoryPageAction().transition(ctx, { chatId: 'c', value: { kind: 'session-history-page', sessionId: 's1', page: 1 } });
    assert.deepEqual(transitions, [['c', { kind: 'session-history', sessionId: 's1', page: 1 }]]);
});
