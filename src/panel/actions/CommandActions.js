/**
 * Command-family panel actions: the palette button (`command`), the input
 * form submit (`panel-input-submit`) and the confirm submit
 * (`panel-confirm`). All run the SAME handler as the slash line; the base
 * class template guarantees the busy-placeholder-first patch for operations
 * and the no-busy navigation for sub-view routes.
 *
 * @module @dsh-feishu/dsh-feishu/panel/actions/CommandActions
 */
import { t } from '../../i18n/index.js';
import { workspaceMainDirectory } from '../../workspace-compat.js';
import { isPanelInputCommand, panelConfirmCopy, panelInputCopy, } from '../types.js';
import { PanelAction } from './ActionRegistry.js';
/** Run one surface command handler with an invocation (shared by all three
 *  command actions). */
function runCommand(chatId, operatorOpenId, command, rawInput) {
    return command.handler({ chatId, senderOpenId: operatorOpenId, rawInput });
}
/** Whether a palette command opens a sub-view (the router). */
function subViewFor(name) {
    if (name === 'cd' || name === 'group' || name === 'goal' || name === 'feedback') {
        return { view: 'input', command: name };
    }
    if (name === 'sessions')
        return { view: 'sessions' };
    if (name === 'repo' || name === 'model' || name === 'permission' || name === 'workspaces') {
        return { view: 'picker', picker: name === 'workspaces' ? 'workspace' : name };
    }
    if (name === 'mode')
        return { view: 'picker', picker: 'agent-preset' };
    if (name === 'clear' || name === 'compact')
        return { view: 'confirm', command: name };
    return undefined;
}
/** `command` — a panel palette button. Commands with a sub-view route to
 *  that view (a transition — no busy); everything else runs the same
 *  handler as the slash line and completes (direct-result half of the
 *  principle). */
export class CommandAction extends PanelAction {
    kind = 'command';
    allowedWhileWorking = false;
    isTransition(_ctx, action) {
        return subViewFor(action.value.name) !== undefined;
    }
    /** The palette's operation-path commands honor the same per-command
     *  allowed-while-working set as the slash line (help/status/schedule/…
     *  stay usable mid-turn; mutations are refused). */
    isAllowedWhileWorking(ctx, action) {
        const name = action.value.name;
        return name === undefined || ctx.allowedWhileWorking(name);
    }
    async transition(ctx, action) {
        const route = subViewFor(action.value.name);
        if (route === undefined)
            return;
        if (route.view === 'input') {
            await ctx.pushPanel(action.chatId, { kind: 'input', command: route.command });
        }
        else if (route.view === 'sessions') {
            await ctx.pushPanel(action.chatId, { kind: 'sessions', archived: false, page: 0 });
        }
        else if (route.view === 'picker') {
            await ctx.pushPanel(action.chatId, { kind: 'picker', picker: route.picker, page: 0 });
        }
        else {
            await ctx.pushPanel(action.chatId, { kind: 'confirm', command: route.command });
        }
    }
    busyTitle(_ctx, action) {
        return action.value.name ?? t('panel.title');
    }
    work(ctx, action) {
        const name = action.value.name;
        const command = name === undefined ? undefined : ctx.findCommand(name);
        if (command === undefined) {
            ctx.services.logger.warn(`command button for unknown command ${name ?? '(missing)'}`);
            return;
        }
        return runCommand(action.chatId, action.operatorOpenId, command, '');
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
/** `panel-input-submit` — run a text-input command with the entered value.
 *  `find-session` is a transition (re-filter the sessions view); rename and
 *  the generic commands are operations. */
export class PanelInputSubmitAction extends PanelAction {
    kind = 'panel-input-submit';
    allowedWhileWorking = false;
    isTransition(_ctx, action) {
        return action.value.command === 'find-session' || action.value.command === 'find-workspace';
    }
    /** find-session re-filters the list (read-only, allowed mid-turn like the
     *  slash line); the rest honor the per-command allowed set. */
    isAllowedWhileWorking(ctx, action) {
        const commandName = action.value.command;
        return commandName === undefined || ctx.allowedWhileWorking(commandName);
    }
    async transition(ctx, action) {
        const rawInput = this.inputValue(action);
        const stack = ctx.panelStack(action.chatId);
        const parent = stack.length >= 2 ? stack[stack.length - 2] : undefined;
        if (action.value.command === 'find-workspace') {
            await ctx.replacePanel(action.chatId, {
                kind: 'picker',
                picker: 'workspace',
                page: 0,
                ...(parent?.kind === 'picker' && parent.picker === 'workspace' && parent.roots !== undefined
                    ? { roots: parent.roots }
                    : {}),
                query: rawInput.trim(),
            });
            return;
        }
        const archived = parent?.kind === 'sessions' ? parent.archived : false;
        const scope = parent?.kind === 'sessions' ? parent.scope : undefined;
        await ctx.replacePanel(action.chatId, {
            kind: 'sessions',
            archived,
            page: 0,
            ...(scope !== undefined ? { scope } : {}),
            query: rawInput.trim(),
        });
    }
    busyTitle(_ctx, action) {
        const name = action.value.command;
        if (isPanelInputCommand(name))
            return panelInputCopy(name).title;
        return t('panel.title');
    }
    async work(ctx, action) {
        const commandName = action.value.command;
        if (!isPanelInputCommand(commandName))
            return;
        const rawInput = this.inputValue(action);
        if (commandName === 'rename-session') {
            // Rename through the dsh session-title service (web-visible).
            const sessionId = action.value.sessionId;
            if (sessionId === undefined || sessionId === '')
                return;
            const view = ctx.panelViewFor(action.chatId);
            if (view.kind !== 'input' || view.command !== 'rename-session' ||
                view.sessionId !== sessionId ||
                !(await ctx.canAccessSession(action.chatId, sessionId))) {
                ctx.services.logger.info(`ignoring session rename payload outside the current input view`);
                return;
            }
            const sessionTitle = ctx.services.sessionTitle;
            if (sessionTitle === undefined) {
                return {
                    kind: 'error',
                    text: t('panel.action.renameUnavailable'),
                };
            }
            return (async () => {
                try {
                    // The title service needs the live Session object; a session with
                    // no live agent (e.g. after a daemon restart) is resumed first —
                    // resume loads the persisted agent without replaying history.
                    let agent = ctx.services.agentStore.get(sessionId);
                    if (agent === undefined) {
                        agent = await ctx.services.agentStore.resume(sessionId);
                    }
                    const session = agent?.session;
                    if (session === undefined) {
                        return {
                            kind: 'error',
                            text: t('panel.action.sessionNotLoaded'),
                        };
                    }
                    sessionTitle.rename(session, rawInput);
                    return { kind: 'success', text: t('panel.action.sessionRenamed', { sessionId }) };
                }
                catch (error) {
                    ctx.services.logger.warn(`session rename failed: ${String(error)}`);
                    return {
                        kind: 'error',
                        text: t('panel.action.renameFailed', {
                            message: error instanceof Error ? error.message : String(error),
                        }),
                    };
                }
            })();
        }
        if (commandName === 'add-workspace') {
            const resolved = ctx.resolveDirectory(rawInput.trim());
            if (!resolved.ok)
                return { kind: 'error', text: resolved.error };
            const registry = ctx.services.getWorkspaceRegistry?.();
            if (registry === undefined)
                return { kind: 'error', text: t('panel.action.workspaceRegistryUnavailable') };
            return (async () => {
                try {
                    const existing = await registry.resolveByPath(resolved.path);
                    const workspace = existing ?? await registry.create(resolved.path);
                    const directory = workspaceMainDirectory(registry, workspace) ?? resolved.path;
                    await ctx.services.sessionMap.setCwd(action.chatId, directory);
                    await ctx.services.sessionMap.remint(action.chatId);
                    ctx.resetChat(action.chatId);
                    return {
                        kind: 'success',
                        text: t(existing === undefined
                            ? 'panel.action.workspaceAdded'
                            : 'panel.action.workspaceSelected', {
                            name: workspace.title ?? resolved.path,
                            path: directory,
                        }),
                    };
                }
                catch (error) {
                    ctx.services.logger.warn(`workspace add failed: ${String(error)}`);
                    return {
                        kind: 'error',
                        text: t('panel.action.workspaceAddFailed', {
                            message: error instanceof Error ? error.message : String(error),
                        }),
                    };
                }
            })();
        }
        if (commandName === 'rename-workspace') {
            const workspaceId = action.value.workspaceId;
            const title = rawInput.trim();
            if (workspaceId === undefined || workspaceId === '')
                return { kind: 'error', text: t('panel.action.workspaceUnknown') };
            if (title === '')
                return { kind: 'error', text: t('panel.action.workspaceNameRequired') };
            const registry = ctx.services.getWorkspaceRegistry?.();
            if (registry === undefined)
                return { kind: 'error', text: t('panel.action.workspaceRegistryUnavailable') };
            const workspace = registry.get(workspaceId);
            if (workspace === undefined)
                return { kind: 'error', text: t('panel.action.workspaceUnknown') };
            // DSH 0.4 allows duplicate workspace titles (the name-conflict
            // error was removed); do not pre-reject a title by lookup.
            return (async () => {
                try {
                    await workspace.setTitle(title);
                    return { kind: 'success', text: t('panel.action.workspaceRenamed', { name: title }) };
                }
                catch (error) {
                    ctx.services.logger.warn(`workspace rename failed: ${String(error)}`);
                    return {
                        kind: 'error',
                        text: t('panel.action.workspaceRenameFailed', {
                            message: error instanceof Error ? error.message : String(error),
                        }),
                    };
                }
            })();
        }
        const command = ctx.findCommand(commandName);
        if (command === undefined)
            return;
        return runCommand(action.chatId, action.operatorOpenId, command, rawInput);
    }
    async finish(ctx, action) {
        const commandName = action.value.command;
        const canReturn = ctx.canReturn(action.chatId);
        if (commandName === 'rename-session') {
            if (canReturn)
                await ctx.popToDetail(action.chatId);
            else
                await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
            return;
        }
        if (commandName === 'rename-workspace') {
            if (canReturn)
                await ctx.popPanel(action.chatId);
            else
                await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
            return;
        }
        if (commandName === 'add-workspace') {
            if (canReturn)
                await ctx.popToMenu(action.chatId);
            else
                await ctx.replacePanel(action.chatId, { kind: 'picker', picker: 'workspace', page: 0 });
            return;
        }
        if (canReturn)
            await ctx.popToMenu(action.chatId);
        else
            await ctx.replacePanel(action.chatId, ctx.panelViewFor(action.chatId));
    }
    /** The typed value from the form callback for this command's field. */
    inputValue(action) {
        const commandName = action.value.command;
        if (!isPanelInputCommand(commandName))
            return '';
        const fieldName = panelInputCopy(commandName).fieldName;
        return action.formValue?.[fieldName] ?? '';
    }
}
/** `panel-confirm` — run a destructive command after confirmation. */
export class PanelConfirmAction extends PanelAction {
    kind = 'panel-confirm';
    allowedWhileWorking = false;
    busyTitle(_ctx, action) {
        const name = action.value.command;
        if (name === 'clear' || name === 'compact')
            return panelConfirmCopy(name).title;
        return t('panel.title');
    }
    work(ctx, action) {
        const commandName = action.value.command;
        const command = commandName === 'clear' || commandName === 'compact'
            ? ctx.findCommand(commandName)
            : undefined;
        if (command === undefined)
            return;
        return runCommand(action.chatId, action.operatorOpenId, command, '');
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
/** All command-family actions. */
export const COMMAND_ACTIONS = [
    new CommandAction(),
    new PanelInputSubmitAction(),
    new PanelConfirmAction(),
];
