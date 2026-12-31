/** Return the Feishu chat that owns an interactive Agent request, if any. */
export function feishuChatForRequest(sessionMap, request) {
    const sessionId = request?.agent?.session?.id;
    if (sessionId === undefined || sessionId === null) return undefined;
    return sessionMap.chatFor(String(sessionId));
}

/**
 * Return why the inbound access boundary rejects an event, or undefined when it
 * is allowed. The Feishu surface defaults to deny: with neither allowedChats
 * nor allowedUsers configured (both empty) and allowAll not explicitly true,
 * every inbound message and card callback is rejected. A non-empty allowlist
 * is enforced on its own dimension: when both lists are set both must match.
 *
 * @param chatId - the chat that sent the event.
 * @param userId - the open id of the user who sent it.
 * @param allowedChats - allowed chat ids; empty means not restricted by chat.
 * @param allowedUsers - allowed user open ids; empty means not restricted by user.
 * @param allowAll - explicit opt-in to bypass the boundary (unsafe).
 * @returns 'unconfigured' when no allowlist exists, 'user' or 'chat' when one
 *   does not match, otherwise undefined.
 */
export function accessDeniedBy(chatId, userId, allowedChats = [], allowedUsers = [], allowAll = false) {
    if (allowAll === true) return undefined;
    const chats = Array.isArray(allowedChats) ? allowedChats : [];
    const users = Array.isArray(allowedUsers) ? allowedUsers : [];
    if (chats.length === 0 && users.length === 0) return 'unconfigured';
    if (users.length > 0 && !users.includes(userId)) return 'user';
    if (chats.length > 0 && !chats.includes(chatId)) return 'chat';
    return undefined;
}

/**
 * Return why a card callback is rejected, if any. Card buttons are commands,
 * so they must pass the same chat and user boundaries as messages.
 */
export function cardActionDeniedBy(action, allowedChats = [], allowedUsers = [], allowAll = false) {
    return accessDeniedBy(action.chatId, action.operatorOpenId, allowedChats, allowedUsers, allowAll);
}
