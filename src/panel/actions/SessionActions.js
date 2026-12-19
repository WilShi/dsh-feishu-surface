/**
 * Session-operation panel actions: rename, archive, export, resume — the
 * async mutations inside the session detail/list views. Each goes through
 * the base-class template (busy placeholder → work → result → exit), so the
 * callback-patch guarantee is structural.
 *
 * @module @dsh-feishu/dsh-feishu/panel/actions/SessionActions
 */
import { t } from '../../i18n/index.js';
import { PanelAction } from './ActionRegistry.js';
/** Require a session-operation payload to match the detail view on the card
 * that emitted it. Card values are input, not authority. */
function isCurrentSessionDetail(ctx, action, sessionId) {
    const view = ctx.panelViewFor(action.chatId);
    const matches = view.kind === 'session-detail' && view.sessionId === sessionId;
    if (!matches)
        ctx.services.logger.info(`ignoring ${action.value.kind} for a session outside the current detail view`);
    return matches;
}
/** `resume-session` — resume a persisted session and rebind the chat. */
export class ResumeSessionAction extends PanelAction {
    kind = 'resume-session';
    allowedWhileWorking = false;
    busyTitle() {
        return t('sessions.detail.title');
    }
    work(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        // Resume comes from the session detail view. The card callback's message
        // id is the OPEN message id (never equal to the stored message id), so
        // the guard checks the panel view instead.
        if (!isCurrentSessionDetail(ctx, action, sessionId)) {
            return;
        }
        // The detail row carries the session's cwd so the resumed chat adopts it
        // as its pinned working directory.
        return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
    }
    async finish(ctx, action) {
        await ctx.popToMenu(action.chatId);
    }
}
/** `session-archive` — archive a session through the host workspace seam. */
export class SessionArchiveAction extends PanelAction {
    kind = 'session-archive';
    allowedWhileWorking = false;
    busyTitle() {
        return t('sessions.detail.title');
    }
    async work(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        if (!isCurrentSessionDetail(ctx, action, sessionId) ||
            !(await ctx.canAccessSession(action.chatId, sessionId)))
            return;
        const workspace = ctx.services.getWorkspaceRegistry?.();
        if (workspace === undefined) {
            return {
                kind: 'error',
                text: t('panel.action.archiveUnavailable'),
            };
        }
        try {
            await workspace.archiveSession(sessionId);
            return { kind: 'success', text: t('panel.action.sessionArchived', { sessionId }) };
        }
        catch (error) {
            ctx.services.logger.warn(`session archive failed: ${String(error)}`);
            return {
                kind: 'error',
                text: t('panel.action.archiveFailed', {
                    message: error instanceof Error ? error.message : String(error),
                }),
            };
        }
    }
    async finish(ctx, action) {
        await ctx.replacePanel(action.chatId, { kind: 'sessions', archived: false, page: 0 });
    }
}
/** `session-export` — export the session log as a file; stay on the detail. */
export class SessionExportAction extends PanelAction {
    kind = 'session-export';
    allowedWhileWorking = true;
    busyTitle() {
        return t('sessions.detail.title');
    }
    work(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        if (!isCurrentSessionDetail(ctx, action, sessionId))
            return;
        return ctx.exportSessionLog(action.chatId, sessionId);
    }
    async finish(ctx, action) {
        // Export keeps the user on the detail view (the busy card is replaced by
        // the detail card again).
        await ctx.popToDetail(action.chatId);
    }
}
/** `session-fork` — fork through DSH's native controller and bind the chat to the child. */
export class SessionForkAction extends PanelAction {
    kind = 'session-fork';
    allowedWhileWorking = false;
    busyTitle() {
        return t('sessions.detail.title');
    }
    work(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        if (!isCurrentSessionDetail(ctx, action, sessionId))
            return;
        return ctx.forkSession(action.chatId, sessionId, action.value.cwd);
    }
    async finish(ctx, action) {
        await ctx.popToMenu(action.chatId);
    }
}
/** `session-switch` — quick-switch from the session list without the detail step. */
export class SessionSwitchAction extends PanelAction {
    kind = 'session-switch';
    allowedWhileWorking = false;
    busyTitle() {
        return t('sessions.detail.title');
    }
    async work(ctx, action) {
        const sessionId = action.option ?? action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        if (!(await ctx.canAccessSession(action.chatId, sessionId)))
            return { kind: 'error', text: t('resume.error.sessionUnavailable') };
        return ctx.resumeSession(action.chatId, sessionId, action.value.cwd);
    }
    async finish(ctx, action) {
        await ctx.popToMenu(action.chatId);
    }
}
/** `session-history` — open the readable conversation history from the detail view. */
export class SessionHistoryAction extends PanelAction {
    kind = 'session-history';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        const view = ctx.panelViewFor(action.chatId);
        if (view.kind !== 'session-detail' || view.sessionId !== sessionId)
            return;
        if (!(await ctx.canAccessSession(action.chatId, sessionId)))
            return;
        await ctx.pushPanel(action.chatId, { kind: 'session-history', sessionId, page: 0 });
    }
}
/** `session-history-page` — move between conversation-history pages. */
export class SessionHistoryPageAction extends PanelAction {
    kind = 'session-history-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const sessionId = action.value.sessionId;
        const page = Number(action.value.page);
        if (sessionId === undefined || sessionId === '' || !Number.isInteger(page) || page < 0)
            return;
        const view = ctx.panelViewFor(action.chatId);
        if (view.kind !== 'session-history' || view.sessionId !== sessionId)
            return;
        await ctx.replacePanel(action.chatId, { kind: 'session-history', sessionId, page });
    }
}
/** All session-operation actions. */
export const SESSION_ACTIONS = [
    new SessionHistoryAction(),
    new SessionHistoryPageAction(),
    new SessionSwitchAction(),
    new ResumeSessionAction(),
    new SessionArchiveAction(),
    new SessionExportAction(),
    new SessionForkAction(),
];
