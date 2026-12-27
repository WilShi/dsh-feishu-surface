/**
 * Navigator panel actions: pure stack navigation (push/replace/pop) with no
 * async business work — the "jump to a new panel view" half of the panel
 * principle (a button that needs more interaction moves the panel). These
 * are TRANSITION actions: no busy placeholder, no result card, no completion
 * exit — the navigation IS the action.
 *
 * @module @dsh-feishu/dsh-feishu/panel/actions/NavigatorActions
 */
import { PanelAction } from './ActionRegistry.js';
/** `panel` — the streaming card's ⚙️ Panel button: OPEN the control panel as
 *  a FRESH card. (A stale panel card may be scrolled far up the chat;
 *  popToMenu would silently update that off-screen card and the tap would
 *  look dead — user report.) */
export class PanelHomeAction extends PanelAction {
    kind = 'panel';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const runtime=ctx.services.mobileRuntime;
        if(runtime && action.value.mobileOrigin==='reply')return runtime.home(action.chatId);
        await ctx.openPanel(action.chatId);
    }
}
/** `panel-page` — flip the palette page at the menu root only. */
export class PanelPageAction extends PanelAction {
    kind = 'panel-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        if (ctx.panelViewFor(action.chatId).kind !== 'menu')
            return;
        await ctx.replacePanel(action.chatId, { kind: 'menu', page });
    }
}
/** `panel-back` — pop one stack level (the menu root never pops). */
export class PanelBackAction extends PanelAction {
    kind = 'panel-back';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        await ctx.popPanel(action.chatId);
    }
}
/** `session-select` — open a session's detail sub-view. */
export class SessionSelectAction extends PanelAction {
    kind = 'session-select';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const sessionId = action.option ?? action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        if (!(await ctx.canAccessSession(action.chatId, sessionId))) {
            ctx.services.logger.info(`ignoring session selection outside the configured visibility scope`);
            return;
        }
        await ctx.pushPanel(action.chatId, { kind: 'session-detail', sessionId });
    }
}
/** `session-page` — flip to another 20-row page of the sessions list. */
export class SessionPageAction extends PanelAction {
    kind = 'session-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const view = ctx.panelViewFor(action.chatId);
        if (view.kind !== 'sessions')
            return;
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        await ctx.replacePanel(action.chatId, { ...view, page });
    }
}
/** `sessions-archived-toggle` — flip active ⇄ archived on the sessions view. */
export class SessionsArchivedToggleAction extends PanelAction {
    kind = 'sessions-archived-toggle';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const view = ctx.panelViewFor(action.chatId);
        const archived = view.kind === 'sessions' ? !view.archived : false;
        const scope = view.kind === 'sessions' ? view.scope : undefined;
        const query = view.kind === 'sessions' ? view.query : undefined;
        await ctx.replacePanel(action.chatId, {
            kind: 'sessions',
            archived,
            page: 0,
            ...(scope !== undefined ? { scope } : {}),
            ...(query !== undefined ? { query } : {}),
        });
    }
}
/** `session-find` — open the find-session input (reach any session). */
export class SessionFindAction extends PanelAction {
    kind = 'session-find';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        await ctx.pushPanel(action.chatId, { kind: 'input', command: 'find-session' });
    }
}
/** `session-scope` — switch between all sessions and the current workspace. */
export class SessionScopeAction extends PanelAction {
    kind = 'session-scope';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        let requested = action.value.scope;
        if (requested !== 'all' && requested !== 'workspace' && requested !== 'chat')
            return;
        if (ctx.services.sessionVisibility === 'chat')
            requested = 'chat';
        else if (ctx.services.sessionVisibility === 'workspace' && requested === 'all')
            requested = 'workspace';
        const view = ctx.panelViewFor(action.chatId);
        const archived = view.kind === 'sessions' ? view.archived : false;
        const query = view.kind === 'sessions' ? view.query : undefined;
        await ctx.replacePanel(action.chatId, {
            kind: 'sessions',
            archived,
            scope: requested,
            page: 0,
            ...(query !== undefined ? { query } : {}),
        });
    }
}
/** `workspace-find` — open the workspace name/path search input. */
export class WorkspaceFindAction extends PanelAction {
    kind = 'workspace-find';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        await ctx.pushPanel(action.chatId, { kind: 'input', command: 'find-workspace' });
    }
}
/** Open the add-workspace path input. */
export class WorkspaceAddAction extends PanelAction {
    kind = 'workspace-add';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        await ctx.pushPanel(action.chatId, { kind: 'input', command: 'add-workspace' });
    }
}
/** Open one registered workspace's management detail. */
export class WorkspaceInspectAction extends PanelAction {
    kind = 'workspace-inspect';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const workspaceId = action.option ?? action.value.workspaceId;
        if (workspaceId === undefined || workspaceId === '')
            return;
        await ctx.pushPanel(action.chatId, { kind: 'workspace-detail', workspaceId });
    }
}
/** Open the rename form for one registered workspace. */
export class WorkspaceRenameAction extends PanelAction {
    kind = 'workspace-rename';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const workspaceId = action.value.workspaceId;
        if (workspaceId === undefined || workspaceId === '')
            return;
        await ctx.pushPanel(action.chatId, { kind: 'input', command: 'rename-workspace', workspaceId });
    }
}
/** Open the destructive confirmation for removing a workspace registration. */
export class WorkspaceRemoveAction extends PanelAction {
    kind = 'workspace-remove';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const workspaceId = action.value.workspaceId;
        if (workspaceId === undefined || workspaceId === '')
            return;
        await ctx.pushPanel(action.chatId, { kind: 'workspace-remove-confirm', workspaceId });
    }
}
/** `session-rename` — open the rename-session input for one session. */
export class SessionRenameAction extends PanelAction {
    kind = 'session-rename';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const sessionId = action.value.sessionId;
        if (sessionId === undefined || sessionId === '')
            return;
        const view = ctx.panelViewFor(action.chatId);
        if (view.kind !== 'session-detail' || view.sessionId !== sessionId ||
            !(await ctx.canAccessSession(action.chatId, sessionId))) {
            ctx.services.logger.info(`ignoring session rename outside the current detail view`);
            return;
        }
        await ctx.pushPanel(action.chatId, { kind: 'input', command: 'rename-session', sessionId });
    }
}
/** `repo-page` — flip the repo picker page. */
export class RepoPageAction extends PanelAction {
    kind = 'repo-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        const view = ctx.panelViewFor(action.chatId);
        await ctx.replacePanel(action.chatId, {
            kind: 'picker',
            picker: 'repo',
            page,
            ...(view.kind === 'picker' && view.picker === 'repo' && view.roots !== undefined
                ? { roots: view.roots }
                : {}),
        });
    }
}
/** `workspace-page` — flip the workspace picker page. */
export class WorkspacePageAction extends PanelAction {
    kind = 'workspace-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        const view = ctx.panelViewFor(action.chatId);
        await ctx.replacePanel(action.chatId, {
            kind: 'picker',
            picker: 'workspace',
            page,
            ...(view.kind === 'picker' && view.picker === 'workspace' && view.roots !== undefined
                ? { roots: view.roots }
                : {}),
            ...(view.kind === 'picker' && view.picker === 'workspace' && view.query !== undefined
                ? { query: view.query }
                : {}),
        });
    }
}
/** `model-page` — flip the model picker page. */
export class ModelPageAction extends PanelAction {
    kind = 'model-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        await ctx.replacePanel(action.chatId, { kind: 'picker', picker: 'model', page });
    }
}
/** `agent-preset-page` — flip the Agent mode picker page. */
export class AgentPresetPageAction extends PanelAction {
    kind = 'agent-preset-page';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        const page = Number(action.value.page);
        if (!Number.isInteger(page) || page < 0)
            return;
        await ctx.replacePanel(action.chatId, { kind: 'picker', picker: 'agent-preset', page });
    }
}
/** panel-refresh — re-render the current panel view from live state. */
export class PanelRefreshAction extends PanelAction {
    kind = 'panel-refresh';
    allowedWhileWorking = true;
    isTransition() {
        return true;
    }
    async transition(ctx, action) {
        await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
}
/** All navigator actions (registered together). */
export const NAVIGATOR_ACTIONS = [
    new PanelHomeAction(),
    new PanelPageAction(),
    new PanelBackAction(),
    new PanelRefreshAction(),
    new SessionSelectAction(),
    new SessionsArchivedToggleAction(),
    new SessionPageAction(),
    new SessionFindAction(),
    new SessionScopeAction(),
    new SessionRenameAction(),
    new RepoPageAction(),
    new WorkspacePageAction(),
    new WorkspaceFindAction(),
    new WorkspaceAddAction(),
    new WorkspaceInspectAction(),
    new WorkspaceRenameAction(),
    new WorkspaceRemoveAction(),
    new ModelPageAction(),
    new AgentPresetPageAction(),
];
