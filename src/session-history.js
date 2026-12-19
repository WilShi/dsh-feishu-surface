/**
 * Readable conversation history for a DSH session.
 *
 * The session log contains runtime context, skill catalogs, system reminders
 * and tool plumbing. For a user-facing history view we keep only real,
 * human-authored messages and assistant text, in log order. System-injected
 * user/message events (runtime-context, skill-catalog, time-context, plugin)
 * must not flood the history.
 */
/** Conversation messages shown per history page. */
export const SESSION_HISTORY_PAGE_SIZE = 4;
/** Plain text from a message content block list. */
export function sessionMessageText(content) {
    if (!Array.isArray(content))
        return '';
    return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('');
}
/**
 * Extract the user/assistant conversation from raw session events.
 * @param events - raw sessionQuery.readSession events.
 * @returns ordered [{ role: 'user'|'assistant', text, time }] entries.
 */
export function sessionHistoryMessages(events) {
    const messages = [];
    for (const event of events ?? []) {
        if (event === null || typeof event !== 'object')
            continue;
        if (event.type === 'user/message') {
            const source = event.data?.source;
            if (source?.kind !== undefined && source.kind !== 'user')
                continue;
            const text = sessionMessageText(event.data?.content ?? event.data?.message?.content).trim();
            if (text !== '')
                messages.push({ role: 'user', text, ...(typeof event.time === 'number' ? { time: event.time } : {}) });
        }
        else if (event.type === 'assistant/message') {
            const text = sessionMessageText(event.data?.message?.content ?? event.data?.content).trim();
            if (text !== '')
                messages.push({ role: 'assistant', text, ...(typeof event.time === 'number' ? { time: event.time } : {}) });
        }
        else if (event.type === 'message') {
            const message = event.data?.message;
            const role = message?.role ?? event.data?.role;
            if (role !== 'user' && role !== 'assistant')
                continue;
            const source = message?.source ?? event.data?.source;
            if (role === 'user' && source?.kind !== undefined && source.kind !== 'user')
                continue;
            const text = sessionMessageText(message?.content ?? event.data?.content).trim();
            if (text !== '')
                messages.push({ role, text, ...(typeof event.time === 'number' ? { time: event.time } : {}) });
        }
    }
    return messages;
}
/**
 * Page through conversation messages, newest page first. Page 0 is the most
 * recent window; within one page messages stay in chronological order.
 * @param messages - full conversation in log order.
 * @param requestedPage - zero-based page index; clamped to the valid range.
 */
export function sessionHistoryPage(messages, requestedPage = 0) {
    const total = messages.length;
    const pageCount = Math.max(1, Math.ceil(total / SESSION_HISTORY_PAGE_SIZE));
    const page = Math.min(Math.max(Number.isInteger(requestedPage) ? requestedPage : 0, 0), pageCount - 1);
    const end = total - page * SESSION_HISTORY_PAGE_SIZE;
    const start = Math.max(0, end - SESSION_HISTORY_PAGE_SIZE);
    return { page, pageCount, total, messages: messages.slice(start, end) };
}
