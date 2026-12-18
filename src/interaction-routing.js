/** Return the Feishu chat that owns an interactive Agent request, if any. */
export function feishuChatForRequest(sessionMap, request) {
    const sessionId = request?.agent?.session?.id;
    if (sessionId === undefined || sessionId === null) return undefined;
    return sessionMap.chatFor(String(sessionId));
}

/**
 * Return the allowlist that rejects a card callback, if any. Card buttons are
 * commands, so they must pass the same chat and user boundaries as messages.
 */
export function cardActionDeniedBy(action, allowedChats = [], allowedUsers = []) {
    if (allowedUsers.length > 0 && !allowedUsers.includes(action.operatorOpenId)) {
        return 'user';
    }
    if (allowedChats.length > 0 && !allowedChats.includes(action.chatId)) {
        return 'chat';
    }
    return undefined;
}
