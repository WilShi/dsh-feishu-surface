/** Workspace-registry mutations that require confirmation. */
import { t } from '../../i18n/index.js';
import { workspaceMainDirectory } from '../../workspace-compat.js';
import { PanelAction } from './ActionRegistry.js';

/** Remove a Workspace registration while preserving its directory and sessions. */
export class WorkspaceRemoveConfirmAction extends PanelAction {
    kind = 'workspace-remove-confirm';
    allowedWhileWorking = false;
    busyTitle() {
        return t('command.confirm.remove-workspace.title');
    }
    async work(ctx, action) {
        const workspaceId = action.value.workspaceId;
        if (workspaceId === undefined || workspaceId === '')
            return { kind: 'error', text: t('panel.action.workspaceUnknown') };
        const registry = ctx.services.getWorkspaceRegistry?.();
        if (registry === undefined)
            return { kind: 'error', text: t('panel.action.workspaceRegistryUnavailable') };
        const workspace = registry.get(workspaceId);
        if (workspace === undefined)
            return { kind: 'error', text: t('panel.action.workspaceUnknown') };
        // Read the directory before deleting: DSH 0.4 deletes the workspace's
        // default environment together with the workspace record.
        const directory = workspaceMainDirectory(registry, workspace);
        try {
            const removed = await registry.delete(workspaceId);
            if (!removed)
                return { kind: 'error', text: t('panel.action.workspaceUnknown') };
            const current = ctx.services.sessionMap.cwdFor(action.chatId);
            if (current !== undefined && directory !== undefined &&
                current.toLowerCase() === directory.toLowerCase()) {
                await ctx.services.sessionMap.clearCwd(action.chatId);
                ctx.resetChat(action.chatId);
            }
            return {
                kind: 'success',
                text: t('panel.action.workspaceRemoved', { name: workspace.title }),
            };
        }
        catch (error) {
            ctx.services.logger.warn(`workspace remove failed: ${String(error)}`);
            return {
                kind: 'error',
                text: t('panel.action.workspaceRemoveFailed', {
                    message: error instanceof Error ? error.message : String(error),
                }),
            };
        }
    }
    async finish(ctx, action) {
        await ctx.popToMenu(action.chatId);
    }
}

export const WORKSPACE_ACTIONS = [new WorkspaceRemoveConfirmAction()];
