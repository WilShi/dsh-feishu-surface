import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { accessDeniedBy, cardActionDeniedBy } from '../src/interaction-routing.js';
import { SessionMap } from '../src/session-map.js';
import { MemoryTransport } from '../src/memory-transport.js';
import { StreamingCardManager } from '../src/cards/streaming.js';
import { registerMobileSurface } from '../src/mobile-runtime.js';
import { resolveAllowedChats, resolveAllowedUsers, resolveAllowAll } from '../src/plugin.js';

const quiet = { info() {}, debug() {}, warn() {}, error() {} };

/** A minimal Bridge whose card dispatch records whether the gate opened. */
function boundaryBridge(options = {}) {
    const bridge = Object.create(Bridge.prototype);
    bridge.options = { logger: quiet, transport: { getBotOpenId: () => 'bot' }, ...options };
    bridge.touchChatState = () => {};
    let handled = 0;
    bridge.streaming = { handleStreamingAction: async () => { handled += 1; } };
    return { bridge, handled: () => handled };
}

const inbound = (over = {}) => ({
    chatId: 'chat', senderOpenId: 'user', chatType: 'p2p', messageId: 'm', text: 'hi',
    mentions: [], attachments: [], ...over,
});

const card = (over = {}) => ({
    chatId: 'chat', operatorOpenId: 'user', messageId: 'm', value: { kind: 'copy' }, ...over,
});

test('no allowlists and allowAll unset: messages and card actions are denied by default', async () => {
    assert.equal(accessDeniedBy('chat', 'user', [], [], false), 'unconfigured');
    assert.equal(cardActionDeniedBy(card(), [], [], false), 'unconfigured');
    const { bridge, handled } = boundaryBridge();
    assert.equal(await bridge.shouldRespond(inbound()), false, 'empty allowlists must deny a p2p message');
    await bridge.handleCardActionNow(card());
    assert.equal(handled(), 0, 'empty allowlists must deny a card action');
    // An explicitly empty list is the same as an absent one (schemastery default).
    const empty = boundaryBridge({ allowedChats: [], allowedUsers: [] });
    assert.equal(await empty.bridge.shouldRespond(inbound()), false);
    await empty.bridge.handleCardActionNow(card());
    assert.equal(empty.handled(), 0);
});

test('allowedUsers allows a matching sender and denies an unlisted sender', async () => {
    const allowed = boundaryBridge({ allowedUsers: ['user'] });
    assert.equal(await allowed.bridge.shouldRespond(inbound()), true);
    assert.equal(await allowed.bridge.shouldRespond(inbound({ senderOpenId: 'intruder' })), false);
    await allowed.bridge.handleCardActionNow(card());
    assert.equal(allowed.handled(), 1);
    await allowed.bridge.handleCardActionNow(card({ operatorOpenId: 'intruder' }));
    assert.equal(allowed.handled(), 1, 'unlisted card operator must not be dispatched');
    assert.equal(cardActionDeniedBy(card(), [], ['user']), undefined);
    assert.equal(cardActionDeniedBy(card({ operatorOpenId: 'intruder' }), [], ['user']), 'user');
});

test('allowedChats allows a matching chat and denies an unlisted chat', async () => {
    const allowed = boundaryBridge({ allowedChats: ['chat'] });
    assert.equal(await allowed.bridge.shouldRespond(inbound()), true);
    assert.equal(await allowed.bridge.shouldRespond(inbound({ chatId: 'other' })), false);
    await allowed.bridge.handleCardActionNow(card());
    assert.equal(allowed.handled(), 1);
    await allowed.bridge.handleCardActionNow(card({ chatId: 'other' }));
    assert.equal(allowed.handled(), 1, 'unlisted chat card callback must not be dispatched');
    assert.equal(cardActionDeniedBy(card(), ['chat'], []), undefined);
    assert.equal(cardActionDeniedBy(card({ chatId: 'other' }), ['chat'], []), 'chat');
});

test('when both allowlists are set both the chat and the user must match', async () => {
    const both = boundaryBridge({ allowedChats: ['chat'], allowedUsers: ['user'] });
    assert.equal(await both.bridge.shouldRespond(inbound()), true);
    assert.equal(await both.bridge.shouldRespond(inbound({ senderOpenId: 'intruder' })), false);
    assert.equal(await both.bridge.shouldRespond(inbound({ chatId: 'other' })), false);
    await both.bridge.handleCardActionNow(card({ chatId: 'other' }));
    await both.bridge.handleCardActionNow(card({ operatorOpenId: 'intruder' }));
    assert.equal(both.handled(), 0);
    await both.bridge.handleCardActionNow(card());
    assert.equal(both.handled(), 1);
});

test('allowAll=true is the explicit opt-in that opens an empty boundary', async () => {
    const { bridge, handled } = boundaryBridge({ allowAll: true });
    assert.equal(await bridge.shouldRespond(inbound()), true);
    await bridge.handleCardActionNow(card());
    assert.equal(handled(), 1);
    assert.equal(cardActionDeniedBy(card(), [], [], true), undefined);
    // allowAll bypasses configured lists too: it is an explicit unrestricted mode.
    const bypass = boundaryBridge({ allowAll: true, allowedUsers: ['someone-else'], allowedChats: ['other'] });
    assert.equal(await bypass.bridge.shouldRespond(inbound()), true);
    await bypass.bridge.handleCardActionNow(card());
    assert.equal(bypass.handled(), 1);
});

test('environment fallback allowlists follow the same default-deny semantics', () => {
    const previous = { users: process.env.FEISHU_ALLOWED_USERS, chats: process.env.FEISHU_ALLOWED_CHATS, all: process.env.FEISHU_ALLOW_ALL };
    try {
        delete process.env.FEISHU_ALLOWED_USERS;
        delete process.env.FEISHU_ALLOWED_CHATS;
        delete process.env.FEISHU_ALLOW_ALL;
        assert.equal(resolveAllowedUsers({}), undefined);
        assert.equal(resolveAllowedChats({}), undefined);
        assert.equal(resolveAllowAll({}), false);

        process.env.FEISHU_ALLOWED_USERS = 'user, second';
        assert.deepEqual(resolveAllowedUsers({}), ['user', 'second']);
        assert.deepEqual(resolveAllowedUsers({ allowedUsers: ['config-user'] }), ['config-user'], 'config allowlist wins over env');
        assert.equal(resolveAllowAll({}), false);

        process.env.FEISHU_ALLOWED_CHATS = 'chat';
        assert.deepEqual(resolveAllowedChats({}), ['chat']);

        process.env.FEISHU_ALLOW_ALL = 'true';
        assert.equal(resolveAllowAll({}), true);
        process.env.FEISHU_ALLOW_ALL = '1';
        assert.equal(resolveAllowAll({}), true);
        process.env.FEISHU_ALLOW_ALL = '0';
        assert.equal(resolveAllowAll({}), false);

        // Whitespace-only variables do not become an allowlist.
        process.env.FEISHU_ALLOWED_USERS = '   ';
        assert.equal(resolveAllowedUsers({}), undefined);
    } finally {
        if (previous.users === undefined) delete process.env.FEISHU_ALLOWED_USERS; else process.env.FEISHU_ALLOWED_USERS = previous.users;
        if (previous.chats === undefined) delete process.env.FEISHU_ALLOWED_CHATS; else process.env.FEISHU_ALLOWED_CHATS = previous.chats;
        if (previous.all === undefined) delete process.env.FEISHU_ALLOW_ALL; else process.env.FEISHU_ALLOW_ALL = previous.all;
    }
});

test('mobile-runtime card gate applies default deny and honors allowAll', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-access-mobile-')));
    const tr = new MemoryTransport({ dir: root, pollIntervalMs: 60000 });
    await tr.start();
    try {
        const map = new SessionMap(join(root, 'map.json'));
        map.set('chat', 's1');
        const bridge = new Bridge({ transport: tr, sessionMap: map, logger: quiet, defaultCwd: root,
            cards: new StreamingCardManager(tr, { logger: quiet }), listSessions: async () => [],
            agentStore: { get: () => undefined }, onSessionEvent: () => () => {}, onAssistantStream: () => () => {} });
        registerMobileSurface(bridge, tr);
        const action = { chatId: 'chat', messageId: 'm1', operatorOpenId: 'user', value: { kind: 'workspace-browser' } };
        await bridge.handleCardAction(action);
        assert.equal(tr.outbox().length, 0, 'mobile card callback is denied before the runtime sees it');
        bridge.options.allowAll = true;
        await bridge.handleCardAction(action);
        assert.ok(tr.outbox().length > 0, 'allowAll lets the mobile runtime answer the card callback');
        await bridge.dispose();
    } finally {
        await tr.stop();
        rmSync(root, { recursive: true, force: true });
    }
});
