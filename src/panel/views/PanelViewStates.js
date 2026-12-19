/**
 * Panel view states: one renderer per panel view (Strategy objects).
 *
 * Each state declares its `asyncData` flag (whether the controller must post
 * a `⏳ Loading…` placeholder before rendering) and renders its card through
 * the {@link PanelViewContext} seam. The former `panelViewIsAsync` kind list
 * in PanelController is gone — async-ness is a property of the view itself.
 * Each picker subtype is its own state (`picker:repo` / `picker:model` /
 * `picker:permission`), so adding a picker never touches a shared router.
 *
 * @module @dsh-feishu/dsh-feishu/panel/views/PanelViewStates
 */
import { buildAgentPresetPickerCard, buildConfirmCard, buildInputCard, buildModelPickerCard, buildPermissionPickerCard, buildRepoPickerCard, buildWorkspaceDetailCard, buildWorkspacePickerCard, } from '../../cards/render.js';
import { buildSessionDetailCard, buildSessionHistoryCard, buildSessionsCard } from '../../cards/session-list.js';
import { permissionPresetLabel, t } from '../../i18n/index.js';
import { panelConfirmCopy, panelInputCopy } from '../types.js';
/** `menu` — the dashboard root: live state + recent sessions + primary actions. */
export class MenuViewState {
    key = 'menu';
    asyncData = true;
    async render(ctx, chatId, view) {
        const page = view.kind === 'menu' ? view.page : 0;
        // Reuse the same scope rule as the Sessions list. This is cached and
        // projection-title based, so recent rows load without a full title fold.
        const visibility = ctx.sessionVisibility;
        const scope = visibility === 'chat' ? 'chat' : visibility === 'workspace' ? 'workspace' : 'all';
        let rows = [];
        try {
            rows = await ctx.loadSessions(chatId, false, scope) ?? [];
        }
        catch (error) {
            // The dashboard block is additive; the menu itself must still work.
            ctx.logger?.warn?.(`dashboard session load failed: ${String(error)}`);
        }
        return ctx.buildMenuCard(chatId, page, rows);
    }
}

/** `input` — a text-input sub-view (sync; copy lives in types.ts). */
export class InputViewState {
    key = 'input';
    asyncData = false;
    render(_ctx, _chatId, view) {
        if (view.kind !== 'input')
            return Promise.resolve(this.fallback());
        const spec = panelInputCopy(view.command);
        return Promise.resolve(buildInputCard({
            title: spec.title,
            hint: spec.hint,
            fieldName: spec.fieldName,
            placeholder: spec.placeholder,
            submitLabel: spec.submitLabel,
            command: view.command,
            ...(view.kind === 'input' && view.sessionId !== undefined
                ? { sessionId: view.sessionId }
                : {}),
            ...(view.kind === 'input' && view.workspaceId !== undefined
                ? { workspaceId: view.workspaceId }
                : {}),
        }));
    }
    /** Defensive fallback for a malformed view (unreachable in practice). */
    fallback() {
        return buildInputCard({
            title: t('panel.input.fallback.title'),
            hint: t('panel.input.fallback.hint'),
            fieldName: 'value',
            placeholder: t('panel.input.fallback.placeholder'),
            submitLabel: t('panel.input.fallback.submit'),
            command: 'cd',
        });
    }
}
/** `confirm` — a destructive-action confirmation sub-view (sync). */
export class ConfirmViewState {
    key = 'confirm';
    asyncData = false;
    render(_ctx, _chatId, view) {
        if (view.kind !== 'confirm')
            return Promise.resolve(this.fallback());
        const spec = panelConfirmCopy(view.command);
        return Promise.resolve(buildConfirmCard({
            title: spec.title,
            message: spec.message,
            confirmLabel: spec.confirmLabel,
            command: view.command,
        }));
    }
    /** Defensive fallback for a malformed view (unreachable in practice). */
    fallback() {
        return buildConfirmCard({
            title: t('panel.confirm.fallback.title'),
            message: t('panel.confirm.fallback.message'),
            confirmLabel: t('panel.confirm.fallback.submit'),
            command: 'clear',
        });
    }
}
/** `sessions` — the session list (async: loads the session corpus). */
export class SessionsViewState {
    key = 'sessions';
    asyncData = true;
    async render(ctx, chatId, view) {
        const archived = view.kind === 'sessions' ? view.archived : false;
        const query = view.kind === 'sessions' ? view.query : undefined;
        const requestedScope = view.kind === 'sessions' ? view.scope : undefined;
        const scope = ctx.sessionVisibility === 'chat'
            ? 'chat'
            : ctx.sessionVisibility === 'workspace' && (requestedScope === undefined || requestedScope === 'all')
                ? 'workspace'
                : (requestedScope ?? 'all');
        const availableScopes = ctx.sessionVisibility === 'chat'
            ? ['chat']
            : ctx.sessionVisibility === 'workspace'
                ? ['workspace', 'chat']
                : ['all', 'workspace', 'chat'];
        const page = view.kind === 'sessions' && Number.isInteger(view.page) ? view.page : 0;
        const rows = await ctx.loadSessions(chatId, archived, scope, query);
        return buildSessionsCard(rows ?? [], archived, query, {
            scope,
            availableScopes,
            workspacePath: ctx.workspaceCwd(chatId),
            page,
        });
    }
}
/** `session-detail` — one session's detail sub-view (async: reads the log). */
export class SessionDetailViewState {
    key = 'session-detail';
    asyncData = true;
    async render(ctx, chatId, view) {
        const sessionId = view.kind === 'session-detail' ? view.sessionId : t('panel.view.unknownSession');
        const detail = await ctx.sessionDetail(chatId, sessionId);
        if (detail === undefined)
            return this.unknown(sessionId, ctx);
        return buildSessionDetailCard(detail, ctx.canMutateSessions, ctx.canForkSessions);
    }
    /** The session is unknown (stale list): render an inert placeholder. */
    unknown(sessionId, ctx) {
        return buildSessionDetailCard({
            sessionId,
            title: t('panel.view.unknownSession'),
            cwd: undefined,
            createdAt: 0,
            messageCount: 0,
            lastSummary: undefined,
            live: false,
            current: false,
            archived: false,
        }, ctx.canMutateSessions, ctx.canForkSessions);
    }
}
/** `session-history` — readable conversation messages for one session. */
export class SessionHistoryViewState {
    key = 'session-history';
    asyncData = true;
    async render(ctx, chatId, view) {
        const sessionId = view.kind === 'session-history' ? view.sessionId : t('panel.view.unknownSession');
        const page = view.kind === 'session-history' && Number.isInteger(view.page) ? view.page : 0;
        const detail = await ctx.sessionDetail(chatId, sessionId);
        if (detail === undefined) {
            return buildSessionHistoryCard({
                sessionId,
                title: t('panel.view.unknownSession'),
                messages: [],
            }, 0);
        }
        return buildSessionHistoryCard(detail, page);
    }
}
/** `picker:repo` — the project-directory picker (async: scans the roots). */
export class RepoPickerViewState {
    key = 'picker:repo';
    asyncData = true;
    async render(ctx, _chatId, view) {
        // A typed `/repo <path>` passes a custom root to scan; bare uses the
        // deployment's default repoRoots. Both open the picker card.
        const roots = view.kind === 'picker' && view.picker === 'repo' ? (view.roots ?? ctx.repoRoots) : [];
        const page = view.kind === 'picker' && view.picker === 'repo' ? view.page : 0;
        const projects = await ctx.listProjects(roots);
        return buildRepoPickerCard(projects, roots, page);
    }
}
/** `picker:workspace` — the ordinary-workspace picker (async: scans the
 *  roots for non-Git workspace directories). */
export class WorkspacePickerViewState {
    key = 'picker:workspace';
    asyncData = true;
    async render(ctx, chatId, view) {
        // A typed `/workspaces <path>` passes a custom root to scan; bare uses
        // the deployment's default repoRoots. Both open the picker card.
        const roots = view.kind === 'picker' && view.picker === 'workspace' ? (view.roots ?? ctx.repoRoots) : [];
        const page = view.kind === 'picker' && view.picker === 'workspace' ? view.page : 0;
        const query = view.kind === 'picker' && view.picker === 'workspace' ? view.query : undefined;
        const workspaces = await ctx.listWorkspaces(roots);
        const currentCwd = ctx.workspaceCwd(chatId);
        return buildWorkspacePickerCard(workspaces, currentCwd, roots, page, {
            query,
            recentPaths: ctx.recentWorkspaces(),
            favoritePaths: ctx.favoriteWorkspaces(),
        });
    }
}
/** `workspace-detail` — inspect and manage one registered DSH workspace. */
export class WorkspaceDetailViewState {
    key = 'workspace-detail';
    asyncData = true;
    async render(ctx, chatId, view) {
        const workspaceId = view.kind === 'workspace-detail' ? view.workspaceId : '';
        const workspace = workspaceId === '' ? undefined : await ctx.workspaceDetail(workspaceId);
        return buildWorkspaceDetailCard(workspace, ctx.workspaceCwd(chatId));
    }
}
/** Confirmation before removing a workspace registration. */
export class WorkspaceRemoveConfirmViewState {
    key = 'workspace-remove-confirm';
    asyncData = true;
    async render(ctx, _chatId, view) {
        const workspaceId = view.kind === 'workspace-remove-confirm' ? view.workspaceId : '';
        const workspace = workspaceId === '' ? undefined : await ctx.workspaceDetail(workspaceId);
        return buildConfirmCard({
            title: t('command.confirm.remove-workspace.title'),
            message: workspace === undefined
                ? t('card.workspace.unknown')
                : t('command.confirm.remove-workspace.message', { name: workspace.name, path: workspace.path }),
            confirmLabel: t('command.confirm.remove-workspace.submit'),
            command: 'remove-workspace',
            kind: 'workspace-remove-confirm',
            workspaceId,
        });
    }
}
/** `picker:model` — the model picker (async: loads the provider catalog). */
export class ModelPickerViewState {
    key = 'picker:model';
    asyncData = true;
    async render(ctx, chatId, _view) {
        const options = await ctx.loadModelOptions();
        const current = ctx.currentModelSelection(chatId);
        const withCurrent = (options ?? []).map((option) => ({
            ...option,
            current: option.value === current,
        }));
        return buildModelPickerCard(withCurrent, current);
    }
}
/** `picker:permission` — the permission-preset picker (async: resolves the
 *  live agent + preset service). */
export class AgentPresetPickerViewState {
    key = 'picker:agent-preset';
    asyncData = true;
    async render(ctx, chatId, view) {
        const page = view.kind === 'picker' && view.picker === 'agent-preset' ? view.page : 0;
        const presets = await ctx.loadAgentPresetOptions(chatId);
        return buildAgentPresetPickerCard(presets ?? [], page);
    }
}
export class PermissionPickerViewState {
    key = 'picker:permission';
    asyncData = true;
    async render(ctx, chatId, _view) {
        const service = ctx.permissionPresets();
        if (service === undefined) {
            return {
                config: { wide_screen_mode: true },
                header: {
                    title: { tag: 'plain_text', content: t('command.cmd.permission.label') },
                    template: 'wathet',
                },
                elements: [
                    {
                        tag: 'markdown',
                        content: t('panel.permission.serviceUnavailable'),
                    },
                ],
            };
        }
        const agent = await ctx.ensureAgent(chatId);
        const currentPreset = service.current(agent.session);
        const presets = service.names.map((name) => {
            const option = service.optionOf(name);
            return {
                name,
                label: permissionPresetLabel(option.name ?? name),
                description: option.description,
                current: name === currentPreset,
            };
        });
        return buildPermissionPickerCard(presets);
    }
}
