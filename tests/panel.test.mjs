import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandAction } from '../src/panel/actions/CommandActions.js';
import { PanelRefreshAction } from '../src/panel/actions/NavigatorActions.js';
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
