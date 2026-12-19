import test from 'node:test';
import assert from 'node:assert/strict';
import { registerFeishuMessageTool } from '../src/outbound-message.js';

function register(hostOverrides = {}) {
    const sent = [];
    let definition;
    const ctx = { get(name) { if (name !== 'tools') return undefined; return { register(def) { definition = def; return () => {}; } }; } };
    const host = {
        logger: { warn() {}, debug() {} },
        transport: { async sendText(chatId, text) { sent.push([chatId, text]); } },
        sessionMap: { chatFor: () => undefined, chats: () => ['oc_a', 'oc_b'], ...hostOverrides.sessionMap },
        recentChatIds: () => ['oc_b', 'oc_a'],
        ...hostOverrides,
    };
    registerFeishuMessageTool(ctx, host);
    return { definition, sent };
}

test('send_feishu_message sends to the most recent chat from an unmapped session', async () => {
    const { definition, sent } = register();
    assert.equal(definition.name, 'send_feishu_message');
    const result = await definition.execute({ text: 'hello from web' }, { agent: { session: { id: 'unmapped-session' } } });
    assert.deepEqual(result, { chatId: 'oc_b', sent: true });
    assert.deepEqual(sent, [['oc_b', 'hello from web']]);
});

test('send_feishu_message accepts an explicit chatId and honors a bound chat', async () => {
    const { definition, sent } = register({ sessionMap: { chatFor: (id) => id === 'mapped' ? 'oc_bound' : undefined, chats: () => ['oc_a', 'oc_b'] } });
    await definition.execute({ text: 'targeted', chatId: 'oc_a' }, { agent: { session: { id: 'x' } } });
    await definition.execute({ text: 'same chat' }, { agent: { session: { id: 'mapped' } } });
    assert.deepEqual(sent, [['oc_a', 'targeted'], ['oc_bound', 'same chat']]);
});

test('send_feishu_message rejects empty text and missing chats clearly', async () => {
    const { definition } = register({ recentChatIds: () => [], sessionMap: { chats: () => [], chatFor: () => undefined } });
    await assert.rejects(() => definition.execute({}, { agent: { session: { id: 'x' } } }), /text is required/);
    await assert.rejects(() => definition.execute({ text: 'hello' }, { agent: { session: { id: 'x' } } }), /no Feishu chat/);
});
