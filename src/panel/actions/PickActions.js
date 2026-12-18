/**
 * Picker apply actions: the dropdown selection → apply → result → pop to
 * menu half of the panel principle. One template (the base class) covers
 * repo/model/permission picks; each subclass owns only its business step.
 *
 * @module @dsh-feishu/dsh-feishu/panel/actions/PickActions
 */
import { permissionPresetLabel, t } from '../../i18n/index.js';
import { PanelAction } from './ActionRegistry.js';
/** `repo-pick` — pin the working directory and remint a fresh session. */
export class RepoPickAction extends PanelAction {
    kind = 'repo-pick';
    allowedWhileWorking = false;
    busyTitle() {
        return t('card.repo.title');
    }
    async work(ctx, action) {
        const path = action.option ?? action.value.path;
        if (path === undefined || path === '') {
            return { kind: 'error', text: t('panel.action.invalidProjectPick') };
        }
        const resolved = ctx.resolveDirectory(path);
        if (!resolved.ok)
            return { kind: 'error', text: resolved.error };
        await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
        await ctx.services.sessionMap.remint(action.chatId);
        ctx.resetChat(action.chatId);
        return {
            kind: 'success',
            text: t('command.info.cwdSetRestart', { path: resolved.path }),
        };
    }
    async finish(ctx, action) {
        // A navigation card (has a parent) pops back to the menu; a standalone
        // card seeded by a typed command has no parent — it stays (shows the
        // result posted by runPanelOperation) and redraws its current view so it
        // is not left on the busy placeholder.
        if (ctx.canReturn(action.chatId)) {
            await ctx.popToMenu(action.chatId);
        }
        else {
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
        }
    }
}
/** `workspace-pick` — pin the working directory and remint a fresh session
 *  (the same apply semantics as a repo pick, for an ordinary workspace
 *  directory). */
export class WorkspacePickAction extends PanelAction {
    kind = 'workspace-pick';
    allowedWhileWorking = false;
    busyTitle() {
        return t('card.workspace.title');
    }
    async work(ctx, action) {
        const path = action.option ?? action.value.path;
        if (path === undefined || path === '') {
            return { kind: 'error', text: t('panel.action.invalidProjectPick') };
        }
        const resolved = ctx.resolveDirectory(path);
        if (!resolved.ok)
            return { kind: 'error', text: resolved.error };
        await ctx.services.sessionMap.setCwd(action.chatId, resolved.path);
        await ctx.services.sessionMap.remint(action.chatId);
        ctx.resetChat(action.chatId);
        return {
            kind: 'success',
            text: t('command.info.cwdSetRestart', { path: resolved.path }),
        };
    }
    async finish(ctx, action) {
        // A navigation card (has a parent) pops back to the menu; a standalone
        // card seeded by a typed command has no parent — it stays (shows the
        // result posted by runPanelOperation) and redraws its current view so it
        // is not left on the busy placeholder.
        if (ctx.canReturn(action.chatId)) {
            await ctx.popToMenu(action.chatId);
        }
        else {
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
        }
    }
}
/** Toggle the current workspace in the durable favourites list. */
export class WorkspaceFavoriteToggleAction extends PanelAction {
    kind = 'workspace-favorite-toggle';
    allowedWhileWorking = true;
    busyTitle() {
        return t('card.workspace.title');
    }
    async work(ctx, action) {
        const path = action.value.path;
        if (path === undefined || path === '')
            return { kind: 'error', text: t('panel.action.invalidProjectPick') };
        const resolved = ctx.resolveDirectory(path);
        if (!resolved.ok)
            return { kind: 'error', text: resolved.error };
        const favorite = await ctx.services.sessionMap.toggleFavoriteWorkspace(resolved.path);
        return {
            kind: 'success',
            text: favorite
                ? t('command.info.workspaceFavorited', { path: resolved.path })
                : t('command.info.workspaceUnfavorited', { path: resolved.path }),
        };
    }
    async finish(ctx, action) {
        await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
}
/** `permission-pick` — switch the permission preset through the service. */
export class PermissionPickAction extends PanelAction {
    kind = 'permission-pick';
    allowedWhileWorking = false;
    busyTitle() {
        return t('command.cmd.permission.label');
    }
    work(ctx, action) {
        const preset = action.option ?? action.value.preset;
        if (preset === undefined || preset === '')
            return;
        const service = ctx.services.permissionPresets;
        const agent = ctx.liveAgent(action.chatId);
        if (service === undefined || agent === undefined) {
            return {
                kind: 'error',
                text: t('panel.action.permissionPickUnavailable'),
            };
        }
        try {
            service.set(agent.session, preset);
        }
        catch (error) {
            ctx.services.logger.warn(`permission pick failed: ${String(error)}`);
            return {
                kind: 'error',
                text: t('panel.action.permissionSwitchFailed', {
                    preset,
                    detail: String(error),
                }),
            };
        }
        const option = service.optionOf(preset);
        return {
            kind: 'success',
            text: t('command.info.permissionSwitched', {
                preset: permissionPresetLabel(option.name ?? preset),
            }),
        };
    }
    async finish(ctx, action) {
        // A navigation card (has a parent) pops back to the menu; a standalone
        // card seeded by a typed command has no parent — it stays (shows the
        // result posted by runPanelOperation) and redraws its current view so it
        // is not left on the busy placeholder.
        if (ctx.canReturn(action.chatId)) {
            await ctx.popToMenu(action.chatId);
        }
        else {
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
        }
    }
}
/** `model-pick` — set the deployment default model. */
export class ModelPickAction extends PanelAction {
    kind = 'model-pick';
    allowedWhileWorking = false;
    busyTitle() {
        return t('panel.model.title');
    }
    async work(ctx, action) {
        const selection = action.option ?? action.value.selection;
        if (selection === undefined || selection === '')
            return;
        const parsed = ctx.parseModelArg(selection);
        if (!parsed.ok)
            return { kind: 'error', text: parsed.error };
        const selected = await ctx.selectModel(action.chatId, parsed.selection);
        return {
            kind: 'success',
            text: t('command.info.modelSet', {
                selection: `${selected.provider} · ${selected.model}`,
            }),
        };
    }
    async finish(ctx, action) {
        // A navigation card (has a parent) pops back to the menu; a standalone
        // card seeded by a typed command has no parent — it stays (shows the
        // result posted by runPanelOperation) and redraws its current view so it
        // is not left on the busy placeholder.
        if (ctx.canReturn(action.chatId)) {
            await ctx.popToMenu(action.chatId);
        }
        else {
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
        }
    }
}
/** `agent-preset-pick` — preserve the old session and start a new one with
 *  the selected Agent/tool composition. */
export class AgentPresetPickAction extends PanelAction {
    kind = 'agent-preset-pick';
    allowedWhileWorking = false;
    busyTitle() {
        return t('panel.agentPreset.title');
    }
    work(ctx, action) {
        const preset = action.option ?? action.value.preset;
        if (preset === undefined || preset === '')
            return { kind: 'error', text: t('panel.action.agentPresetUnknown', { preset: '' }) };
        return ctx.selectAgentPreset(action.chatId, preset);
    }
    async finish(ctx, action) {
        if (ctx.canReturn(action.chatId)) {
            await ctx.popToMenu(action.chatId);
        }
        else {
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
        }
    }
}
/** All picker apply actions. */
export const PICK_ACTIONS = [
    new RepoPickAction(),
    new WorkspacePickAction(),
    new WorkspaceFavoriteToggleAction(),
    new PermissionPickAction(),
    new ModelPickAction(),
    new AgentPresetPickAction(),
];
