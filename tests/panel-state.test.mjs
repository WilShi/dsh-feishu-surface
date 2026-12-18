import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.js';

function textOf(card) { return JSON.stringify(card); }

test('the menu card exposes current model, permission, mode and context usage', () => {
    const bridge = Object.create(Bridge.prototype);
    const agent = { status: 'running', session: {}, ctx: {} };
    bridge.liveAgent = () => agent;
    bridge.queued = new Map();
    bridge.pendingInbound = new Map();
    bridge.options = {
        sessionMap: { get: () => 'sess-1', cwdFor: () => '/work', agentPresetFor: () => 'standard' },
        defaultCwd: '/work', requireWorkingDir: true, defaultAgentPreset: 'standard',
        logger: { warn() {}, debug() {}, info() {} },
    };
    bridge.streaming = {
        state: () => ({ status: 'working' }),
        lastOutput: () => undefined,
        sessionStatsFor: () => ({ contextWindow: 1000, currentContextTokens: 250 }),
    };
    bridge.currentModelSelection = () => 'deepseek-official/deepseek-flash';
    bridge.permissionPresetsService = () => ({ current: () => 'workspace-write', optionOf: () => ({ name: 'workspace-write' }) });
    bridge.agentPresetsService = () => ({ composedPreset: () => 'standard', defaultId: 'standard' });
    bridge.panelCommands = () => [
        { name: 'plan', category: 'system', buttonLabel: 'Plan' },
        { name: 'model', category: 'system', buttonLabel: 'Model' },
        { name: 'permission', category: 'system', buttonLabel: 'Permission' },
        { name: 'mode', category: 'system', buttonLabel: 'Mode' },
    ];
    bridge.planModeButtonLabel = () => 'Plan / Leave';
    const card = bridge.buildPanelCardFor('c1', 0);
    const data = textOf(card);
    assert.match(data, /deepseek-official\/deepseek-flash/);
    assert.match(data, /context 25%/);
    assert.match(data, /Model · deepseek-flash/);
    assert.match(data, /Permission · /);
    assert.match(data, /Mode · standard/);
});

test('schedulePanelRefresh coalesces and re-renders the latest panel', async () => {
    const bridge = Object.create(Bridge.prototype);
    bridge.disposed = false;
    bridge.panelRefreshTimers = new Map();
    bridge.options = { logger: { warn() {}, debug() {}, info() {} } };
    const calls = [];
    bridge.panel = { latestPanelCardId: () => 'm1', showPanel: async (chatId, messageId) => calls.push([chatId, messageId]) };
    bridge.enqueueChat = (chatId, task) => (task(), Promise.resolve());
    bridge.schedulePanelRefresh('c1', 1);
    bridge.schedulePanelRefresh('c1', 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls, [['c1', 'm1']]);
    assert.equal(bridge.panelRefreshTimers.size, 0);
});
