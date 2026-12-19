/**
 * Cross-session Feishu text messaging: a send_feishu_message tool usable from
 * ANY DSH session, even when that session is not mapped to a Feishu chat.
 * Without chatId it targets the session's bound chat (if any), then the most
 * recently active Feishu chat.
 */
/**
 * Resolve a target Feishu chat from any DSH session: an explicit id wins, then
 * this session's mapped chat, then the most recently active chat, then any
 * known chat. Shared by send_feishu_message and send_file.
 */
export function resolveFeishuChatId(host, sessionId, provided) {
    const explicit = typeof provided === 'string' ? provided.trim() : '';
    if (explicit !== '')
        return explicit;
    if (sessionId !== undefined) {
        const mapped = host.sessionMap.chatFor(sessionId);
        if (typeof mapped === 'string' && mapped !== '')
            return mapped;
    }
    const recent = (host.recentChatIds?.() ?? []).find((id) => typeof id === 'string' && id !== '');
    if (recent !== undefined)
        return recent;
    const chats = host.sessionMap.chats?.() ?? [];
    return chats.length > 0 ? chats[chats.length - 1] : '';
}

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
            const sessionId = exec?.agent?.session?.id;
            const chatId = resolveFeishuChatId(host, sessionId, args.chatId);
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
