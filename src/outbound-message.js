/**
 * Cross-session Feishu text messaging: a send_feishu_message tool usable from
 * ANY DSH session, even when that session is not mapped to a Feishu chat.
 * Without chatId it targets the session's bound chat (if any), then the most
 * recently active Feishu chat.
 */
export function registerFeishuMessageTool(ctx, host) {
    const tools = ctx.get('tools');
    if (tools === undefined) {
        host.logger.warn('outbound send_feishu_message: tools service absent, tool not registered');
        return undefined;
    }
    return tools.register({
        name: 'send_feishu_message',
        description: 'Send a plain-text message to a Feishu chat from ANY DSH session. ' +
            'Use this when the user asks you to message or notify them on Feishu from the current DSH conversation. ' +
            'When chatId is omitted it targets the session\'s bound chat if one exists, otherwise the most recently active Feishu chat. ' +
            'The message is sent as a standalone Feishu text message (not an in-session reply).',
        parameters: {
            type: 'object',
            properties: {
                text: {
                    type: 'string',
                    description: 'Message text to send to the Feishu chat.',
                },
                chatId: {
                    type: 'string',
                    description: 'Optional Feishu chat id (oc_...) to target; omit for the bound/recent Feishu chat.',
                },
            },
            required: ['text'],
        },
        output: {
            schema: {},
            render(_args, value) {
                const chatId = value && typeof value === 'object' && 'chatId' in value ? String(value.chatId ?? '') : '';
                return [{ type: 'text', text: chatId === '' ? 'Sent the Feishu message.' : 'Sent the Feishu message to ' + chatId + '.' }];
            },
        },
        async execute(args, exec) {
            if (args === null || typeof args !== 'object' || Array.isArray(args))
                throw new Error('send_feishu_message: arguments must be an object');
            const text = args.text;
            if (typeof text !== 'string' || text.trim() === '')
                throw new Error('send_feishu_message: text is required');
            if (text.length > 20000)
                throw new Error('send_feishu_message: text is too long (max 20000 characters)');
            const provided = typeof args.chatId === 'string' ? args.chatId.trim() : '';
            const sessionId = exec?.agent?.session?.id;
            let chatId = provided;
            if (chatId === '' && sessionId !== undefined)
                chatId = host.sessionMap.chatFor(sessionId) ?? '';
            if (chatId === '')
                chatId = (host.recentChatIds?.() ?? []).find((id) => typeof id === 'string' && id !== '') ?? '';
            if (chatId === '') {
                const chats = host.sessionMap.chats();
                chatId = chats.length > 0 ? chats[chats.length - 1] : '';
            }
            if (chatId === '')
                throw new Error('send_feishu_message: no Feishu chat is known yet — message the bot once before using this tool');
            try {
                await host.transport.sendText(chatId, text);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                host.logger.warn('outbound send_feishu_message: send failed: ' + message);
                throw new Error('send_feishu_message: failed to send (' + message + ')');
            }
            host.logger.debug('outbound send_feishu_message -> chat ' + chatId + ': ' + text.slice(0, 80));
            return { chatId, sent: true };
        },
    });
}
