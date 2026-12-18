import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandAction } from '../src/panel/actions/CommandActions.js';
import { PanelRefreshAction, SessionPageAction } from '../src/panel/actions/NavigatorActions.js';
import { SessionSwitchAction } from '../src/panel/actions/SessionActions.js';
import { MenuViewState } from '../src/panel/views/PanelViewStates.js';
import { buildSessionsCard } from '../src/cards/session-list.js';
import { Bridge } from '../src/bridge.js';
import { panelPages } from '../src/cards/render.js';
import { PanelController } from '../src/panel/PanelController.js';
import { buildPanelCard } from '../src/cards/render.js';
import { enMessages } from '../src/i18n/en-US.js';
import { zhMessages } from '../src/i18n/zh-CN.js';

test('the Agent mode button routes through the in-card agent-preset picker', async () => {
    const action = { chatId: 'c', value: { kind: 'command', name: 'mode' } };
    const commandAction = new CommandAction();
    assert.equal(commandAction.isTransition({}, action), true);
    const pushed = [];
    await commandAction.transition({ pushPanel: async (...args) => pushed.push(args) }, action);
    assert.deepEqual(pushed, [['c', { kind: 'picker', picker: 'agent-preset', page: 0 }]]);
});

test('async loading placeholders carry a Back button only when there is a parent', () => {
    const controller = new PanelController({});
    const child = controller.loadingPanelCard({ kind: 'sessions' }, true);
    const back = child.elements.at(-1);
    assert.equal(back.tag, 'action');
    assert.equal(back.actions[0].value.kind, 'panel-back');
    const root = controller.loadingPanelCard({ kind: 'sessions' }, false);
    assert.equal(root.elements.some((e) => e.tag === 'action'), false);
});

test('the menu card includes the refresh button', () => {
    const card = buildPanelCard('status', false, [], 0);
    const normal = card.elements.find((e) => e.tag === 'action');
    assert.ok(normal.actions.some((a) => a.value?.kind === 'panel-refresh'));
});

test('panel refresh re-renders the current view of that card', async () => {
    const calls = [];
    const view = { kind: 'menu', page: 1 };
    const action = new PanelRefreshAction();
    assert.equal(action.isTransition({}, { value: { kind: 'panel-refresh' } }), true);
    await action.transition({
        panelViewFor: (chatId) => view,
        replacePanel: async (chatId, next) => calls.push([chatId, next]),
    }, { chatId: 'c', value: { kind: 'panel-refresh' } });
    assert.deepEqual(calls, [['c', view]]);
});

test('all new panel i18n keys exist in both catalogs with matching placeholders', () => {
    const keys = ['card.panel.refresh', 'panel.context.model', 'panel.context.permission', 'panel.context.agentPreset', 'panel.context.contextUsage', 'panel.context.planOn', 'panel.context.queue', 'panel.context.pendingAttachments'];
    for (const key of keys) {
        assert.equal(typeof enMessages[key], 'string', 'missing en ' + key);
        assert.equal(typeof zhMessages[key], 'string', 'missing zh ' + key);
        const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
        assert.equal(placeholders(enMessages[key]), placeholders(zhMessages[key]), 'placeholder mismatch ' + key);
    }
});


test('session list pages 20 at a time and exposes both detail and one-tap switch selects', () => {
    const rows = Array.from({ length: 45 }, (_, i) => ({ sessionId: 's' + i, title: 'T' + i, cwd: '/w', createdAt: 1000 + i, lastActivityAt: 5000 - i, current: i === 0, live: false, persisted: true }));
    const card = buildSessionsCard(rows, false, undefined, { scope: 'all', page: 0 });
    const selects = card.elements.flatMap((e) => e.actions ?? []).filter((a) => a.tag === 'select_static');
    assert.equal(selects.length, 2);
    assert.equal(selects[0].options.length, 20);
    assert.equal(selects[1].options.length, 20);
    assert.equal(selects[0].value.kind, 'session-select');
    assert.equal(selects[1].value.kind, 'session-switch');
    const next = card.elements.flatMap((e) => e.actions ?? []).find((a) => a.value?.kind === 'session-page' && String(a.value.page) === '1');
    assert.ok(next);
    const last = buildSessionsCard(rows, false, undefined, { scope: 'all', page: 2 });
    const lastSelect = last.elements.flatMap((e) => e.actions ?? []).find((a) => a.tag === 'select_static');
    assert.equal(lastSelect.options.length, 5);
    assert.ok(last.elements.flatMap((e) => e.actions ?? []).some((a) => a.value?.kind === 'session-page' && String(a.value.page) === '1'));
});

test('session page action keeps the rest of the view and clamps nothing itself', async () => {
    const view = { kind: 'sessions', archived: false, scope: 'all', query: 'x', page: 0 };
    const calls = [];
    const ctx = { panelViewFor: () => view, replacePanel: async (chatId, next) => calls.push([chatId, next]) };
    await new SessionPageAction().transition(ctx, { chatId: 'c', value: { page: 2 } });
    assert.deepEqual(calls[0][1], { ...view, page: 2 });
});

test('session switch action calls resumeSession for an accessible selection', async () => {
    const resumed = [];
    const ctx = {
        canAccessSession: async () => true,
        resumeSession: async (...args) => { resumed.push(args); return { kind: 'success', text: 'ok' }; },
        popToMenu: async () => {},
    };
    const action = { chatId: 'c', value: { kind: 'session-switch', sessionId: 's1', cwd: '/w' } };
    const result = await new SessionSwitchAction().work(ctx, action);
    assert.equal(result.kind, 'success');
    assert.deepEqual(resumed, [['c', 's1', '/w']]);
});

test('dashboard card shows current session and recent one-tap switch buttons', () => {
    const card = buildPanelCard('status', false, [], 0, {
        current: { sessionId: 's1', title: 'Current work' },
        recent: [{ sessionId: 's2', title: 'Older chat', cwd: '/work' }],
    });
    const text = JSON.stringify(card);
    assert.match(text, /Current session/);
    assert.match(text, /Recent sessions/);
    assert.match(text, /Older chat/);
    assert.match(text, /"kind":"session-switch"/);
    assert.match(text, /"sessionId":"s2"/);
});

test('menu view state is async, loads rows in the same scope, and passes them to the builder', async () => {
    const state = new MenuViewState();
    assert.equal(state.asyncData, true);
    const calls = [];
    const rows = [{ sessionId: 's1', title: 'x' }];
    const ctx = {
        sessionVisibility: 'workspace',
        loadSessions: async (...args) => { calls.push(args); return rows; },
        buildMenuCard: (chatId, page, received) => { calls.push([chatId, page, received]); return {}; },
    };
    await state.render(ctx, 'chat1', { kind: 'menu', page: 2 });
    assert.deepEqual(calls[0], ['chat1', false, 'workspace']);
    assert.deepEqual(calls[1], ['chat1', 2, rows]);
});

test('panel stacks survive a snapshot/restore roundtrip', () => {
    const a = new PanelController({});
    const stack = a.stackFor('c', 'm');
    stack.push({ kind: 'sessions', archived: false, page: 2, query: 'x' });
    a.panelMessageIds.set('c', 'm');
    a.panelMessageRoots.set('c', { kind: 'menu', page: 1 });
    const snap = JSON.parse(JSON.stringify(a.snapshotState()));
    const b = new PanelController({});
    b.restoreState(snap);
    assert.deepEqual(b.panelViewFor('c', 'm'), stack[stack.length - 1]);
    assert.equal(b.latestPanelCardId('c'), 'm');
    assert.deepEqual(b.panelMessageRoots.get('c'), { kind: 'menu', page: 1 });
});

test('the split System palette fits every page within the 8-button budget', () => {
    const names = ['cancel', 'cd', 'repo', 'workspaces', 'sessions', 'new', 'group', 'help', 'log', 'status', 'feishu-status', 'schedule', 'model', 'mode', 'export', 'permission', 'plan'];
    const commands = names.map((name) => ({ name, category: ['group'].includes(name) ? 'chat' : ['cancel','cd','repo','workspaces','sessions','new'].includes(name) ? 'session' : 'system', hiddenFromPanel: false }));
    const bridge = Object.create(Bridge.prototype);
    bridge.commands = { list: () => commands };
    const pages = panelPages(bridge.panelCommands().map((c) => ({ ...c, buttonLabel: c.name })));
    assert.ok(pages.length >= 2);
    for (const page of pages) {
        const buttons = page.filter((e) => e.type === 'button').length;
        assert.ok(buttons <= 8, 'page has ' + buttons + ' buttons');
    }
    const labels = pages.flat().filter((e) => e.type === 'header').map((e) => e.label);
    assert.ok(labels.includes('config'));
    assert.ok(labels.includes('diagnostics'));
});
