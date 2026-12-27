/** Viewport history over the durable DSH event log; navigation does not resume an Agent. */
import { sessionHistoryMessages, sessionHistoryPage } from './session-history.js';
import { sessionPage } from './mobile-navigation.js';
import { mobileButton } from './cards/mobile.js';

export const MOBILE_HISTORY_PAGE_SIZE = 3;
export const MOBILE_HISTORY_MESSAGE_MAX = 6000;

/** Keep the opening and closing text when a single message exceeds the platform budget. */
export function historyViewport(text, max = MOBILE_HISTORY_MESSAGE_MAX) {
    if (text.length <= max) return { text, chars: text.length, omitted: 0 };
    const head = Math.floor(max * 0.72);
    const tail = max - head - 1;
    return { text: text.slice(0, head) + '\n…\n' + text.slice(-tail), chars: text.length, omitted: text.length - head - tail };
}

/** Page from the live host's log, without fabricate a fake empty history. */
export async function readHistoryPage(readSession, sessionId, requested = 0) {
    if (typeof readSession !== 'function') return undefined;
    try {
        const log = await readSession(sessionId);
        if (!log || !Array.isArray(log.events)) return undefined;
        const messages = sessionHistoryMessages(log.events);
        const pageView = sessionHistoryPage(messages, requested);
        const page = pageView.page;
        const count = pageView.pageCount;
        const selected = messages
            .slice((count - page - 1) * MOBILE_HISTORY_PAGE_SIZE, (count - page) * MOBILE_HISTORY_PAGE_SIZE)
            .map((m) => ({ ...m, ...historyViewport(m.text) }));
        return { page, pageCount: count, total: messages.length, messages: selected };
    }
    catch { return undefined; }
}

export function sessionDetailProjection({ row, messages, archived = false, readFailed = false, live = false }) {
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.text.trim() !== '');
    return {
        sessionId: row.sessionId, title: row.title, cwd: row.cwd, createdAt: row.createdAt,
        lastActivityAt: row.lastActivityAt ?? row.createdAt, messageCount: messages.length,
        lastSummary: lastAssistant?.text, live: live || row.live === true, current: row.current === true,
        archived, ...(readFailed ? { historyUnavailable: true } : {}),
    };
}

/** Never use a path included in one branch's results as a privilege for another branch. */
export function replaceMobilePage(view, page) {
    if (view === undefined || !Array.isArray(view.rows)) return undefined;
    const header = view.card.elements.slice(0, view.card.elements.findIndex((e) => e.tag === 'hr') + 1);
    const current = sessionPage(view.rows, page);
    const options = current.rows.flatMap((r) => [
        { text: { tag: 'plain_text', content: `${r.title || r.sessionId} · 查看` }, value: { kind: 'session-open', digest: view.label, sessionId: r.sessionId } },
        ...(!r.live && !r.current ? [{ text: { tag: 'plain_text', content: `${r.title || r.sessionId} · 切换` }, value: { kind: 'session-switch', sessionId: r.sessionId, ...(r.cwd ? { cwd: r.cwd } : {}) } }] : []),
    ]);
    const elements = [...header, { tag: 'action', actions: [{ tag: 'select_static', placeholder: { tag: 'plain_text', content: '选择要查看或切换的会话…' }, options, value: { kind: 'mobile-session-pick', digest: view.label } }] }, { tag: 'hr' }];
    for (const row of current.rows) {
        const strong = `**${row.title ?? row.sessionId}**`;
        elements.push({ tag: 'column_set', flex_mode: 'flow', columns: [
            { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', content: `${strong}\n\`${row.sessionId}\`` }] },
            { tag: 'column', width: 'auto', vertical_align: 'center', elements: [mobileButton('查看', 'session-open', { sessionId: row.sessionId })] },
        ] });
    }
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `第 ${current.page + 1}/${current.count} 页 · ${current.total} 个` }] });
    const nav = [];
    if (current.page > 0) nav.push(mobileButton('上一页', 'session-directory-page', { page: current.page - 1, digest: view.label }));
    if (current.page + 1 < current.count) nav.push(mobileButton('下一页', 'session-directory-page', { page: current.page + 1, digest: view.label }));
    if (nav.length) elements.push({ tag: 'action', actions: nav });
    return view.card;
}

/** Never use a path included in one branch's results as a privilege for another branch. */
class SessionBrowser {
    invalidate() {
        this.generation = (this.generation ?? 0) + 1;
        this.query = undefined;
        this.source = undefined;
    }

    async loadRows(source, ctx, query) {
        if (this.sessionSource !== source || this.runQuery !== ctx.options.listSessions) {
            this.sessionSource = source;
            this.runQuery = ctx.options.listSessions;
            this.invalidate();
            this.source = source;
        }
        if (query !== undefined && (query !== this.query || this.generation !== this.lastGeneration)) {
            const generation = this.generation;
            const all = typeof ctx.options.listSessions === 'function' ? await ctx.options.listSessions({}) : undefined;
            if (generation !== this.generation) return undefined;
            this.fresh = all === undefined ? undefined : (all ?? []);
            this.query = query;
            this.lastGeneration = generation;
        }
        return this.fresh;
    }
}
