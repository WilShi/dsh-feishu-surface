import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { workspaceDirectoryStatus, workspaceMainDirectory } from '../src/workspace-compat.js';
import { listRegisteredWorkspaces } from '../src/workspaces.js';
import { Bridge } from '../src/bridge.js';
import { SessionMap } from '../src/session-map.js';
import { MemoryTransport } from '../src/memory-transport.js';
import { StreamingCardManager } from '../src/cards/streaming.js';
import { registerMobileSurface } from '../src/mobile-runtime.js';
import { WorkspaceRemoveConfirmAction } from '../src/panel/actions/WorkspaceActions.js';
import { setActiveLocale } from '../src/i18n/index.js';

const quiet = { info() {}, debug() {}, warn() {}, error() {} };

/** A minimal DSH 0.4 workspace registry: no Workspace.path, no status(). */
function v4Registry(directory) {
    const workspace = { id: 'ws-1', title: 'Workspace', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] };
    return {
        workspace,
        get: (id) => (id === 'ws-1' ? workspace : undefined),
        list: () => [workspace],
        create: async () => workspace,
        environments: {
            mainDirectory: (id) => {
                if (id === 'env-1') return directory;
                throw new Error('unknown environment');
            },
        },
    };
}

test('workspaceMainDirectory prefers the 0.4 environments API and falls back to the 0.3 path', () => {
    const envorinments = { mainDirectory: (id) => { if (id === 'env-1') return '/main'; throw new Error('unknown'); } };
    const registry = { environments: envorinments };
    assert.equal(workspaceMainDirectory(registry, { defaultEnvironmentId: 'env-1' }), '/main');
    assert.equal(workspaceMainDirectory(registry, { path: '/legacy' }), '/legacy');
    assert.equal(workspaceMainDirectory(registry, { defaultEnvironmentId: 'missing', path: '/legacy' }), '/legacy');
    assert.equal(workspaceMainDirectory(undefined, { path: '/legacy' }), '/legacy');
    assert.equal(workspaceMainDirectory(registry, {}), undefined);
});

test('listRegisteredWorkspaces projects 0.4 environments and derives status from the filesystem', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-compat-')));
    const missing = join(root, 'gone');
    try {
        const registry = {
            list: () => [
                { id: 'ws-1', defaultEnvironmentId: 'env-1', title: 'Primary', sessionIds: ['a', 'b'] },
                { id: 'ws-2', defaultEnvironmentId: 'env-2', title: '', sessionIds: [] },
            ],
            environments: { mainDirectory: (id) => (id === 'env-1' ? root : missing) },
        };
        const rows = await listRegisteredWorkspaces(registry);
        assert.equal(rows[0].workspaceId, 'ws-1');
        assert.equal(rows[0].name, 'Primary');
        assert.equal(rows[0].path, root);
        assert.equal(rows[0].root, dirname(root));
        assert.equal(rows[0].status, 'ok');
        assert.equal(rows[0].sessionCount, 2);
        assert.equal(rows[1].name, basename(missing));
        assert.equal(rows[1].path, missing);
        assert.equal(rows[1].status, 'missing-dir');
        // Optional explicit rows (bridge workspaceDetail) use the same projection.
        const [only] = await listRegisteredWorkspaces(registry, [registry.list()[0]]);
        assert.equal(only.path, root);
        assert.equal(await workspaceDirectoryStatus({}, root), 'ok');
        assert.equal(await workspaceDirectoryStatus({}, missing), 'missing-dir');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('listRegisteredWorkspaces keeps the 0.3 path and status() contract', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-legacy-')));
    try {
        const legacy = {
            list: () => [{ id: 'legacy', title: 'Legacy', path: root, sessionIds: [], status: async () => 'missing-dir' }],
        };
        const [row] = await listRegisteredWorkspaces(legacy);
        assert.equal(row.path, root);
        assert.equal(row.status, 'missing-dir', 'legacy status() is still honored');
        assert.equal(row.name, 'Legacy');
        const denied = { list: () => [{ id: 'legacy-2', path: root, sessionIds: [] }] };
        const [statRow] = await listRegisteredWorkspaces(denied);
        assert.equal(statRow.status, 'ok', 'without status() the directory is stat-ed');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('mobile workspace views and detail use 0.4 environment directories', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-mobile-v4-')));
    const tr = new MemoryTransport({ dir: root, pollIntervalMs: 60000 });
    await tr.start();
    try {
        setActiveLocale('zh-CN');
        const map = new SessionMap(join(root, 'map.json'));
        map.set('chat', 's1');
        const rows = [{ sessionId: 's1', title: 'Current session', cwd: root }];
        const registry = v4Registry(root);
        const bridge = new Bridge({allowAll:true, transport: tr, sessionMap: map, logger: quiet, defaultCwd: root,
            cards: new StreamingCardManager(tr, { logger: quiet }), listSessions: async () => rows,
            readSession: async () => ({ events: [] }), agentStore: { get: () => undefined },
            getWorkspaceRegistry: () => registry, onSessionEvent: () => () => {}, onAssistantStream: () => () => {} });
        bridge.loadSessions = async (_c, _a, _scope, _q, list = () => rows) => list();
        const rt = registerMobileSurface(bridge, tr);
        await rt.workspaces('chat');
        assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes(root), 'workspace list shows the main directory');
        await rt.workspace('chat', root, 'ws-1');
        assert.ok(JSON.stringify(tr.outbox().at(-1).card).includes(root), 'workspace detail uses the main directory');
        await rt.workspaceDetail('chat', 'ws-1');
        const detailCard = JSON.stringify(tr.outbox().at(-1).card);
        assert.ok(detailCard.includes(root), 'detail card path comes from environments.mainDirectory');
        assert.match(detailCard, /Workspace/);
        const view = await bridge.panelViewContext().workspaceDetail('ws-1');
        assert.equal(view.path, root);
        assert.equal(view.status, 'ok');
        await rt.addWorkspace('chat', root);
        assert.equal(map.cwdFor('chat'), root, 'adding a 0.4 workspace switches to its main directory');
    } finally {
        await tr.stop();
        rmSync(root, { recursive: true, force: true });
    }
});

test('workspace removal reads the main directory before DSH 0.4 deletes its environment', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-remove-')));
    let deleted = false;
    let cleared = false;
    const workspace = { id: 'ws-1', title: 'Workspace', defaultEnvironmentId: 'env-1' };
    const registry = {
        get: (id) => (id === 'ws-1' && !deleted ? workspace : undefined),
        environments: { mainDirectory: () => { if (deleted) throw new Error('environment deleted'); return root; } },
        delete: async () => { deleted = true; return true; },
    };
    const ctx = {
        services: { getWorkspaceRegistry: () => registry, sessionMap: { cwdFor: () => root, clearCwd: async () => { cleared = true; } }, logger: quiet },
        resetChat: () => {},
    };
    try {
        const result = await new WorkspaceRemoveConfirmAction().work(ctx, { chatId: 'chat', value: { workspaceId: 'ws-1' } });
        assert.equal(result.kind, 'success');
        assert.equal(cleared, true, 'the chat cwd is cleared when it matches the removed workspace directory');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('mobile workspace list keeps two 0.4 workspaces that share a main directory', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-ws-dupe-')));
    const tr = new MemoryTransport({ dir: root, pollIntervalMs: 60000 });
    await tr.start();
    try {
        setActiveLocale('zh-CN');
        const map = new SessionMap(join(root, 'map.json'));
        map.set('chat', 's1');
        const workspaces = [
            { id: 'ws-1', title: 'First', defaultEnvironmentId: 'env-1', sessionIds: [] },
            { id: 'ws-2', title: 'Second', defaultEnvironmentId: 'env-2', sessionIds: [] },
        ];
        const registry = {
            list: () => workspaces,
            get: (id) => workspaces.find((entry) => entry.id === id),
            environments: { mainDirectory: () => root },
        };
        const bridge = new Bridge({allowAll:true, transport: tr, sessionMap: map, logger: quiet, defaultCwd: root,
            cards: new StreamingCardManager(tr, { logger: quiet }), listSessions: async () => [],
            agentStore: { get: () => undefined }, getWorkspaceRegistry: () => registry,
            onSessionEvent: () => () => {}, onAssistantStream: () => () => {} });
        bridge.loadSessions = async () => [];
        const rt = registerMobileSurface(bridge, tr);
        await rt.workspaces('chat');
        const text = JSON.stringify(tr.outbox().at(-1).card);
        assert.match(text, /First/);
        assert.match(text, /Second/, 'duplicate main directories must not collapse workspaces');
    } finally {
        await tr.stop();
        rmSync(root, { recursive: true, force: true });
    }
});
