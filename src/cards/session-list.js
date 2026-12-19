/**
 * Session-list card rendering: the `/sessions` picker — a dropdown of saved
 * sessions (each row: title · id, with ★ current / ● live badges) plus the
 * session detail sub-view (resume / rename / archive / export). Pure
 * rendering (no I/O): the bridge feeds the surface projection rows.
 *
 * Layout mirrors the repo picker's proven v1 pattern: `column_set` rows with
 * a `lark_md` div and an inline button, page nav buttons when the list
 * overflows one card.
 *
 * @module @dsh-feishu/dsh-feishu/cards/session-list
 */
import { t } from '../i18n/index.js';
import { actionValue, stripAngleBrackets } from './render.js';
import { sessionHistoryPage } from '../session-history.js';
/** Max sessions in the dropdown picker (Feishu's real select_static option
 *  cap — botmux measured 58 options failing, so 50 is the safe bound). */
export const SESSION_SELECT_MAX = 50;
/** Sessions shown per list page; a page still fits safely in one select_static. */
export const SESSION_PAGE_SIZE = 20;
/**
 * Relative age label for a `createdAt` timestamp, or `''` when unknown.
 * @param createdAt - epoch milliseconds (0 or negative = unknown).
 * @param now - current epoch milliseconds (injectable for tests).
 * @returns a short label like `3h ago`, or `''`.
 */
export function ageLabel(createdAt, now = Date.now()) {
    if (createdAt <= 0)
        return '';
    const minutes = Math.floor(Math.max(0, now - createdAt) / 60_000);
    if (minutes < 1)
        return t('sessions.age.justNow');
    if (minutes < 60)
        return t('sessions.age.minutes', { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return t('sessions.age.hours', { count: hours });
    return t('sessions.age.days', { count: Math.floor(hours / 24) });
}
/** Line 1 of a session row: `**title** · age · badges` (badges include the
 *  ★ current marker, inline — not on its own line). */
export function sessionTitleLine(row) {
    const title = row.title === undefined || row.title.trim() === '' ? t('common.untitled') : row.title.trim();
    const badges = [
        row.current ? t('sessions.badge.current') : undefined,
        row.live ? t('sessions.badge.live') : undefined,
        row.persisted ? t('sessions.badge.saved') : undefined,
    ].filter((badge) => badge !== undefined);
    const parts = [`**${stripAngleBrackets(title)}**`];
    const age = ageLabel(row.lastActivityAt ?? row.createdAt);
    if (age !== '')
        parts.push(age);
    if (badges.length > 0)
        parts.push(badges.join(' '));
    return parts.join(' · ');
}
/** Line 2 of a session row: `\`id\`` · cwd (the stable identity, quiet). */
export function sessionMetaLine(row) {
    const parts = [`\`${row.sessionId}\``];
    if (row.cwd !== undefined)
        parts.push(row.cwd);
    return parts.join(' · ');
}
/** The single-line form (used by tests and compact contexts). */
export function sessionRowLine(row) {
    return `${sessionTitleLine(row)} · ${sessionMetaLine(row)}`;
}
/**
 * Build the `/sessions` picker card: a dropdown of saved sessions (title, id,
 * current/live badges) — pick one to open its detail sub-view (Resume/
 * Rename/Archive/Export); the current session's option is marked ★. Archived
 * sessions are hidden unless `archived` (then only archived ones show).
 * `query` filters by title or id substring so ANY session is reachable even
 * when the corpus exceeds the dropdown cap (Feishu caps select_static at
 * {@link SESSION_SELECT_MAX}) — the 🔎 Find session input opens that filter.
 * @param sessions - the session rows, newest-first.
 * @param archived - whether to show the archived view instead of active.
 * @param query - optional id/title substring filter (case-insensitive).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildSessionsCard(sessions, archived = false, query, options = {}) {
    const scope = options.scope ?? 'all';
    const availableScopes = options.availableScopes ?? ['all', 'workspace', 'chat'];
    const scopeLabels = {
        all: 'sessions.scope.all',
        workspace: 'sessions.scope.workspace',
        chat: 'sessions.scope.chat',
    };
    const scopeHint = scope === 'all'
        ? t('sessions.scope.activeAll')
        : scope === 'chat'
            ? t('sessions.scope.activeChat')
            : options.workspacePath === undefined
                ? t('sessions.scope.workspaceFallback')
                : t('sessions.scope.activeWorkspace', { path: options.workspacePath });
    const elements = [
        {
            tag: 'markdown',
            content: archived ? t('sessions.list.archivedIntro') : t('sessions.list.intro'),
        },
        { tag: 'hr' },
        {
            tag: 'markdown',
            content: t('sessions.scope.title'),
        },
        {
            tag: 'action',
            actions: availableScopes.map((candidate) => ({
                tag: 'button',
                text: {
                    tag: 'plain_text',
                    content: `${candidate === scope ? '✓ ' : ''}${t(scopeLabels[candidate])}`,
                },
                ...(candidate === scope ? { type: 'primary' } : {}),
                value: actionValue({ kind: 'session-scope', scope: candidate }),
            })),
        },
        {
            tag: 'note',
            elements: [{ tag: 'plain_text', content: scopeHint }],
        },
        {
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: {
                        tag: 'plain_text',
                        content: archived ? t('sessions.list.toggleActive') : t('sessions.list.toggleArchived'),
                    },
                    value: actionValue({ kind: 'sessions-archived-toggle' }),
                },
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('sessions.list.find') },
                    value: actionValue({ kind: 'session-find' }),
                },
            ],
        },
        { tag: 'hr' },
    ];
    const filtered = query === undefined || query.trim() === ''
        ? sessions
        : sessions.filter((row) => row.sessionId.toLowerCase().includes(query.trim().toLowerCase()) ||
            (row.title ?? '').toLowerCase().includes(query.trim().toLowerCase()) ||
            (row.cwd ?? '').toLowerCase().includes(query.trim().toLowerCase()));
    if (filtered.length === 0) {
        elements.push({
            tag: 'markdown',
            content: query === undefined || query.trim() === ''
                ? archived
                    ? t('sessions.list.emptyArchived')
                    : t('sessions.list.empty')
                : t('sessions.list.noMatch', { query }),
        });
        return {
            config: { wide_screen_mode: true },
            header: {
                title: { tag: 'plain_text', content: t('sessions.list.title') },
                template: 'wathet',
            },
            elements,
        };
    }
    const pageCount = Math.max(1, Math.ceil(filtered.length / SESSION_PAGE_SIZE));
    const requestedPage = Number.isInteger(options.page) ? options.page : 0;
    const pageIndex = Math.min(Math.max(requestedPage, 0), pageCount - 1);
    const pageSessions = filtered.slice(pageIndex * SESSION_PAGE_SIZE, (pageIndex + 1) * SESSION_PAGE_SIZE);
    const optionFor = (row) => ({
        text: {
            tag: 'plain_text',
            content: `${stripAngleBrackets(row.title === undefined || row.title.trim() === '' ? t('common.untitled') : row.title.trim())}${row.current ? ` ${t('sessions.badge.currentMark')}` : ''}${row.live ? ` ${t('sessions.badge.liveMark')}` : ''} · ${row.sessionId}`,
        },
        value: row.sessionId,
    });
    // A dropdown opens the session detail sub-view (rename / archive / export).
    elements.push({
        tag: 'action',
        actions: [
            {
                tag: 'select_static',
                placeholder: { tag: 'plain_text', content: t('sessions.list.placeholder') },
                options: pageSessions.map(optionFor),
                value: actionValue({ kind: 'session-select' }),
            },
        ],
    });
    // One-tap switch: choosing here rebinds the chat immediately, without the
    // detail stop. Sessions outside this page are reached with the page arrows.
    elements.push({
        tag: 'action',
        actions: [
            {
                tag: 'select_static',
                placeholder: { tag: 'plain_text', content: t('sessions.list.switchPlaceholder') },
                options: pageSessions.map(optionFor),
                value: actionValue({ kind: 'session-switch' }),
            },
        ],
    });
    if (pageCount > 1) {
        const nav = [];
        if (pageIndex > 0) {
            nav.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('card.page.prev') },
                value: actionValue({ kind: 'session-page', page: pageIndex - 1 }),
            });
        }
        if (pageIndex < pageCount - 1) {
            nav.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('card.page.next') },
                value: actionValue({ kind: 'session-page', page: pageIndex + 1 }),
            });
        }
        elements.push({ tag: 'action', actions: nav });
        elements.push({
            tag: 'note',
            elements: [{ tag: 'plain_text', content: t('sessions.list.page', { current: pageIndex + 1, total: pageCount, count: filtered.length }) }],
        });
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('sessions.list.title') }, template: 'wathet' },
        elements,
    };
}
/**
 * Build the session detail card: the session's info plus action buttons —
 * Resume / Rename / Archive / Fork / Export. Archived sessions stay
 * read-only because DSH 0.1.5 RC2 has no unarchive operation. Rename and
 * Archive are hidden when the host seam is unavailable (the bridge decides
 * and passes `canMutate`).
 */
export function buildSessionDetailCard(view, canMutate, canFork = false) {
    const rows = [
        `**${stripAngleBrackets(view.title ?? t('common.untitled'))}**`,
        `\`${view.sessionId}\``,
        view.cwd !== undefined
            ? t('sessions.detail.cwd', { cwd: view.cwd })
            : t('sessions.detail.cwdNone'),
        view.createdAt > 0
            ? t('sessions.detail.created', { age: ageLabel(view.createdAt) })
            : t('sessions.detail.createdNone'),
        view.lastActivityAt !== undefined && view.lastActivityAt > 0
            ? t('sessions.detail.lastActivity', { age: ageLabel(view.lastActivityAt) })
            : t('sessions.detail.lastActivityNone'),
        t('sessions.detail.messages', { count: view.messageCount }),
        ...(view.lastSummary !== undefined && view.lastSummary !== ''
            ? ['', t('sessions.detail.lastAnswer'), view.lastSummary.slice(0, 200)]
            : []),
        ...(view.archived ? ['', t('sessions.detail.archived')] : []),
    ];
    const actions = [];
    if (!view.current && !view.archived) {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('sessions.action.resume') },
            type: 'primary',
            value: actionValue({
                kind: 'resume-session',
                sessionId: view.sessionId,
                ...(view.cwd !== undefined ? { cwd: view.cwd } : {}),
            }),
        });
    }
    if (canMutate && !view.archived) {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('sessions.action.rename') },
            value: actionValue({ kind: 'session-rename', sessionId: view.sessionId }),
        });
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('sessions.action.archive') },
            value: actionValue({ kind: 'session-archive', sessionId: view.sessionId }),
        });
    }
    if (canFork && !view.archived) {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('sessions.action.fork') },
            value: actionValue({
                kind: 'session-fork',
                sessionId: view.sessionId,
                ...(view.cwd !== undefined ? { cwd: view.cwd } : {}),
            }),
        });
    }
    if (view.messageCount > 0) {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('sessions.action.history') },
            value: actionValue({ kind: 'session-history', sessionId: view.sessionId }),
        });
    }
    actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: t('sessions.action.export') },
        value: actionValue({ kind: 'session-export', sessionId: view.sessionId }),
    });
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('sessions.detail.title') },
            template: 'wathet',
        },
        elements: [
            { tag: 'markdown', content: rows.join('\n') },
            { tag: 'hr' },
            { tag: 'action', actions },
        ],
    };
}

/** Max characters of one message shown in a Feishu card. */
const SESSION_HISTORY_MESSAGE_MAX = 1400;
/**
 * Build the readable conversation-history card for one session. Page 0 is the
 * newest window; page buttons walk backward through older messages.
 * @param detail - session detail with a `messages` array.
 * @param requestedPage - zero-based page index, clamped by sessionHistoryPage.
 */
export function buildSessionHistoryCard(detail, requestedPage = 0) {
    const messages = Array.isArray(detail.messages) ? detail.messages : [];
    const page = sessionHistoryPage(messages, requestedPage);
    const title = detail.title === undefined || detail.title === '' ? t('common.untitled') : detail.title;
    const elements = [
        { tag: 'markdown', content: '**' + stripAngleBrackets(title) + '** · ' + detail.sessionId },
        { tag: 'note', elements: [{ tag: 'plain_text', content: t('sessions.history.page', { current: page.page + 1, total: page.pageCount, count: page.total }) }] },
        { tag: 'hr' },
    ];
    if (page.total === 0) {
        elements.push({ tag: 'markdown', content: t('sessions.history.empty') });
    }
    page.messages.forEach((message, index) => {
        let text = message.text;
        if (text.length > SESSION_HISTORY_MESSAGE_MAX)
            text = text.slice(0, SESSION_HISTORY_MESSAGE_MAX) + t('sessions.history.truncated');
        elements.push({
            tag: 'markdown',
            content: `**${message.role === 'user' ? t('sessions.history.user') : t('sessions.history.assistant')}**\n\n${text}`,
        });
        if (index < page.messages.length - 1)
            elements.push({ tag: 'hr' });
    });
    if (page.pageCount > 1) {
        const navigation = [];
        if (page.page > 0)
            navigation.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('sessions.history.newer') },
                value: actionValue({ kind: 'session-history-page', sessionId: detail.sessionId, page: page.page - 1 }),
            });
        if (page.page < page.pageCount - 1)
            navigation.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('sessions.history.older') },
                value: actionValue({ kind: 'session-history-page', sessionId: detail.sessionId, page: page.page + 1 }),
            });
        elements.push({ tag: 'action', actions: navigation });
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('sessions.history.title') }, template: 'wathet' },
        elements,
    };
}
