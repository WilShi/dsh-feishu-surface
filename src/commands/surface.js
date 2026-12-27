/**
 * Surface command registration: the plugin-owned slash commands (and their
 * panel buttons) behind a host seam.
 *
 * Every command declares a button label and category so the control panel
 * can render the full command set as buttons; the button and the slash line
 * execute the same handler. The Bridge implements {@link SurfaceCommandHost};
 * this module owns the command COPY and the harness passthrough, so the
 * Bridge's command block shrinks to one registration call.
 *
 * @module @dsh-feishu/dsh-feishu/commands/surface
 */
import { buildStatusCard } from '../cards/render.js';
import { resolveDirectory } from '../directory.js';
import { t } from '../i18n/index.js';
import { workspaceMainDirectory } from '../workspace-compat.js';
import { parseModelArg } from '../model-args.js';
import { sessionSelection } from '../model-switch.js';
import { buildSessionExport } from '../session-export.js';
/**
 * Surface-wrapped dsh web commands (mounted by dsh-base's command rows):
 * thin handlers that ensure an agent, then execute the dsh registry command
 * with the same arguments — the Feishu surface covers the web command set
 * in-chat, buttons included. `/export` is intentionally absent: it is a
 * Web-only command whose handler a browser download plugin observes.
 *
 * `/plan` and `/permission` are handled bespoke (state-aware): a bare
 * `/plan` toggles plan mode instead of only entering it, and `/permission`
 * opens a preset picker card instead of only reporting the current preset —
 * a button press must be able to actually choose/switch (user report).
 */
const HARNESS_COMMANDS = [
    {
        name: 'goal',
        description: 'Set or view the goal for a long-running task',
        usage: '<text>',
        buttonLabelKey: 'command.cmd.goal.label',
    },
    {
        name: 'compact',
        description: 'Compact older conversation history',
        buttonLabelKey: 'command.cmd.compact.label',
    },
    {
        name: 'feedback',
        description: 'Send feedback',
        usage: '<text>',
        buttonLabelKey: 'command.cmd.feedback.label',
    },
];
/**
 * Surface command name → its localized `/help` description key. The
 * registry-facing `description` fields stay English (contract text); `/help`
 * renders the localized copy instead. Unknown names (not ours) fall back to
 * the English description.
 */
const COMMAND_HELP_KEYS = {
    help: 'command.help.help',
    panel: 'command.help.panel',
    log: 'command.help.log',
    group: 'command.help.group',
    cancel: 'command.help.cancel',
    cd: 'command.help.cd',
    repo: 'command.help.repo',
    workspaces: 'command.help.workspaces',
    status: 'command.help.status',
    'feishu-status': 'command.help.feishuStatus',
    schedule: 'command.help.schedule',
    model: 'command.help.model',
    mode: 'command.help.mode',
    export: 'command.help.export',
    sessions: 'command.help.sessions',
    resume: 'command.help.resume',
    clear: 'command.help.clear',
    new: 'command.help.new',
    goal: 'command.help.goal',
    compact: 'command.help.compact',
    feedback: 'command.help.feedback',
    permission: 'command.help.permission',
    plan: 'command.help.plan',
};
/** Mirror the harness /plan command's outcome wording for a toggle. */
export function planModeResultText(target, outcome) {
    switch (outcome) {
        case 'committed':
            return target ? t('command.info.planOn') : t('command.info.planOff');
        case 'queued':
            return target ? t('command.info.planEnterNextStep') : t('command.info.planLeaveNextStep');
        case 'cancelled':
            return t('command.info.planEntryCancelled');
        case 'noop':
            return target ? t('command.info.planAlreadyActive') : t('command.info.planAlreadyInactive');
    }
}
/**
 * Execute one harness command through the dsh registry (shared by the
 * web-command wrappers): ensure an agent, run the line, map the result.
 */
export async function runHarnessCommand(host, invocation, name) {
    if (host.executeCommand === undefined) {
        return {
            kind: 'error',
            text: t('command.error.cmdUnavailableRegistry', { name }),
        };
    }
    const agent = await host.ensureAgent(invocation.chatId);
    const result = await host.executeCommand(agent, `/${name}${invocation.rawInput}`);
    if (result !== undefined)
        return result;
    return { kind: 'error', text: t('command.error.cmdUnavailableDeployment', { name }) };
}
/** Localize a group-mention mode id for the /status report. */
function mentionModeLabel(mode) {
    switch (mode) {
        case 'always':
            return t('command.status.mention.always');
        case 'never':
            return t('command.status.mention.never');
        case 'ambient':
            return t('command.status.mention.ambient');
        case 'topic':
            return t('command.status.mention.topic');
        default:
            return t('command.status.mention.always');
    }
}
/**
 * Register the built-in surface commands.
 * @param commands - the surface command registry.
 * @param host - the surface seam (Bridge implements it).
 */
export function registerSurfaceCommands(commands, host) {
    const options = host;
    commands.register({
        name: 'help',
        description: 'List all surface commands',
        category: 'system',
        buttonLabel: t('command.cmd.help.label'),
        handler: () => {
            const lines = commands
                .list()
                .map((command) => {
                const helpKey = COMMAND_HELP_KEYS[command.name];
                return `/${command.name}${command.usage === undefined ? '' : ` ${command.usage}`} — ${helpKey === undefined ? command.description : t(helpKey)}`;
            })
                .join('\n');
            return {
                kind: 'success',
                text: `${t('command.help.title')}\n${lines}\n\n${t('command.help.hint')}`,
            };
        },
    });
    commands.register({
        name: 'panel',
        description: 'Open the control panel card (all commands as buttons)',
        category: 'system',
        hiddenFromPanel: true,
        handler: async (invocation) => {
            await options.openPanel(invocation.chatId);
            return { kind: 'success', text: '' };
        },
    });
    commands.register({
        name: 'log',
        description: 'Send the dsh-feishu log file to this chat',
        category: 'system',
        buttonLabel: t('command.cmd.log.label'),
        handler: (invocation) => options.sendLog(invocation.chatId),
    });
    commands.register({
        name: 'group',
        description: 'Create a group chat with you and the bot',
        usage: '<name>',
        category: 'chat',
        buttonLabel: t('command.cmd.group.label'),
        handler: async (invocation) => {
            // A bare /group opens the same text-input card as the panel's "New
            // group" button (the user types the group name); /group <name> creates
            // it directly.
            if (invocation.rawInput.trim() === '') {
                await options.pushPanel(invocation.chatId, { kind: 'input', command: 'group' });
                return { kind: 'success', text: '' };
            }
            const name = invocation.rawInput.trim() || 'dsh-feishu';
            try {
                const { chatId } = await options.transport.createGroup(name, [invocation.senderOpenId]);
                return { kind: 'success', text: t('command.info.groupCreated', { name, chatId }) };
            }
            catch (error) {
                return {
                    kind: 'error',
                    text: t('command.error.groupCreateFailed', { detail: String(error) }),
                };
            }
        },
    });
    commands.register({
        name: 'cancel',
        description: 'Stop the current turn',
        category: 'session',
        buttonLabel: t('command.cmd.cancel.label'),
        handler: (invocation) => {
            const sessionId = options.sessionMap.get(invocation.chatId);
            const agent = sessionId === undefined ? undefined : options.agentStore.get(sessionId);
            if (agent !== undefined) {
                agent.cancel({ kind: 'user' }, { keepInbox: true });
                return { kind: 'success', text: t('command.result.stopped') };
            }
            return { kind: 'error', text: t('command.error.noSessionStop') };
        },
    });
    commands.register({
        name: 'cd',
        description: 'Set this chat\u2019s working directory (session restarts in it)',
        usage: '<path>',
        category: 'session',
        buttonLabel: t('command.cmd.cd.label'),
        handler: async (invocation) => {
            const target = invocation.rawInput.trim();
            if (target === '') {
                // Consistency: a bare /cd opens the same text-input card the panel's
                // "Change dir" button shows (the user types the absolute path).
                await options.pushPanel(invocation.chatId, { kind: 'input', command: 'cd' });
                return { kind: 'success', text: '' };
            }
            const resolved = resolveDirectory(target);
            if (!resolved.ok)
                return { kind: 'error', text: resolved.error };
            await options.sessionMap.setCwd(invocation.chatId, resolved.path);
            // A live session keeps its old cwd; rebind so the next message starts
            // a fresh session in the new directory (mirrors botmux /cd).
            await options.sessionMap.remint(invocation.chatId);
            options.resetChat(invocation.chatId);
            return {
                kind: 'success',
                text: t('command.info.cwdSetRestart', { path: resolved.path }),
            };
        },
    });
    commands.register({
        name: 'repo',
        description: 'Pick a project directory (bare scans the default roots; /repo <path> scans that path)',
        usage: '[path]',
        category: 'session',
        buttonLabel: t('command.cmd.repo.label'),
        handler: async (invocation) => {
            // /repo ALWAYS opens the picker card (the only command whose arg form
            // does too). `/repo <path>` scans that path as the repo root; bare uses
            // the deployment's default repoRoots. It never sets the cwd — use /cd
            // for that (that's the distinction between the two).
            const raw = invocation.rawInput.trim();
            let roots;
            if (raw !== '') {
                const resolved = resolveDirectory(raw);
                if (!resolved.ok)
                    return { kind: 'error', text: resolved.error };
                roots = [resolved.path];
            }
            await options.pushPanel(invocation.chatId, {
                kind: 'picker',
                picker: 'repo',
                page: 0,
                ...(roots === undefined ? {} : { roots }),
            });
            return { kind: 'success', text: '' };
        },
    });
    commands.register({
        name: 'workspaces',
        description: 'List and manage DSH workspaces; /workspaces <path> adds and switches to that directory',
        usage: '[path]',
        category: 'session',
        buttonLabel: t('command.cmd.workspaces.label'),
        handler: async (invocation) => {
            // Bare /workspaces opens the authoritative DSH workspace manager.
            // With a path it registers/reuses that directory and switches the
            // chat immediately. Directory discovery is only a compatibility
            // fallback when the host has no workspace registry.
            const raw = invocation.rawInput.trim();
            if (raw !== '') {
                const resolved = resolveDirectory(raw);
                if (!resolved.ok)
                    return { kind: 'error', text: resolved.error };
                const registry = options.getWorkspaceRegistry?.();
                if (registry !== undefined) {
                    try {
                        const existing = await registry.resolveByPath(resolved.path);
                        const workspace = existing ?? await registry.create(resolved.path);
                        const directory = workspaceMainDirectory(registry, workspace) ?? resolved.path;
                        await options.sessionMap.setCwd(invocation.chatId, directory);
                        await options.sessionMap.remint(invocation.chatId);
                        options.resetChat(invocation.chatId);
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
                        return {
                            kind: 'error',
                            text: t('panel.action.workspaceAddFailed', {
                                message: error instanceof Error ? error.message : String(error),
                            }),
                        };
                    }
                }
                await options.pushPanel(invocation.chatId, { kind: 'picker', picker: 'workspace', page: 0, roots: [resolved.path] });
                return { kind: 'success', text: '' };
            }
            await options.pushPanel(invocation.chatId, { kind: 'picker', picker: 'workspace', page: 0 });
            return { kind: 'success', text: '' };
        },
    });
    commands.register({
        name: 'status',
        description: 'Show this chat’s session status',
        category: 'system',
        buttonLabel: t('command.cmd.status.label'),
        handler: async (invocation) => {
            const sessionId = options.sessionMap.get(invocation.chatId);
            const agent = sessionId === undefined ? undefined : options.agentStore.get(sessionId);
            const output = options.lastOutput(invocation.chatId);
            const cwd = options.sessionMap.cwdFor(invocation.chatId);
            let workspace = cwd ?? t('command.status.unknown');
            if (cwd !== undefined) {
                try {
                    const registered = await options.getWorkspaceRegistry?.()?.resolveByPath(cwd);
                    if (registered !== undefined) {
                        const directory = workspaceMainDirectory(options.getWorkspaceRegistry?.(), registered) ?? cwd;
                        workspace = `${registered.title ?? cwd} (${directory})`;
                    }
                }
                catch (error) {
                    options.logger.warn(`status workspace lookup failed: ${String(error)}`);
                }
            }
            const model = options.currentModelSelection?.(invocation.chatId) ?? t('command.status.unknown');
            const mode = await options.currentAgentPreset?.(invocation.chatId) ?? t('command.status.unknown');
            const lines = [
                t('command.status.chat', { id: invocation.chatId }),
                t('command.status.session', {
                    id: sessionId === undefined ? t('command.status.sessionNone') : sessionId,
                }),
                t('command.status.workspace', { workspace }),
                t('command.status.model', { model }),
                t('command.status.mode', { mode }),
                t('command.status.agent', {
                    state: agent !== undefined ? t('command.status.agentLive') : t('command.status.agentIdle'),
                }),
                t('command.status.lastOutput', {
                    summary: output === undefined
                        ? t('command.status.lastOutputNone')
                        : t('command.status.lastOutputChars', { count: output.length }),
                }),
                t('command.status.mentionMode', { mode: mentionModeLabel(options.groupMentionMode) }),
            ];
            return { kind: 'success', text: lines.join('\n') };
        },
    });
    commands.register({
        name: 'feishu-status',
        description: 'Show the surface diagnostic card (connection, sessions, activity)',
        category: 'system',
        buttonLabel: t('command.cmd.feishuStatus.label'),
        handler: async (invocation) => {
            const raw = options.transport.connectionState?.();
            const connection = options.transportMode === 'memory' ? 'memory' : (raw ?? 'unknown');
            await options.transport.sendCard(invocation.chatId, buildStatusCard({
                appId: options.appId ?? t('status.notConfigured'),
                connection,
                sessionCount: options.sessionMap.size,
                lastInboundAt: options.lastInboundAt,
            }));
            return { kind: 'success', text: '' };
        },
    });
    // /schedule: list this chat's active reminders through the official Host
    // schedule service. The service is optional at runtime; absence degrades
    // loudly while leaving the model-facing schedule tools independent.
    commands.register({
        name: 'schedule',
        description: 'List active reminders for this chat',
        category: 'system',
        buttonLabel: t('command.cmd.schedule.label'),
        handler: async (invocation) => {
            const sessionId = options.sessionMap.get(invocation.chatId);
            if (sessionId === undefined) {
                return { kind: 'error', text: t('command.error.noSession') };
            }
            if (options.listSchedules === undefined) {
                return {
                    kind: 'error',
                    text: t('command.error.scheduleUnavailable'),
                };
            }
            try {
                const active = await options.listSchedules(sessionId);
                if (active.length === 0) {
                    return {
                        kind: 'success',
                        text: t('command.info.noReminders'),
                    };
                }
                const now = Date.now();
                const lines = active.map((record) => {
                    const state = now >= Date.parse(record.scheduledAt)
                        ? t('command.schedule.state.overdue')
                        : t('command.schedule.state.scheduled');
                    const prompt = record.prompt === '' ? t('status.noPrompt') : record.prompt;
                    let rule;
                    switch (record.kind) {
                        case 'after':
                            rule = t('command.schedule.rule.after', { seconds: record.afterSeconds });
                            break;
                        case 'at':
                            rule = t('command.schedule.rule.at', { at: record.scheduledAt });
                            break;
                        case 'every':
                            rule = t('command.schedule.rule.every', { seconds: record.everySeconds });
                            break;
                        case 'daily':
                            rule = t('command.schedule.rule.daily', {
                                time: record.time ?? '', timeZone: record.timeZone ?? '',
                            });
                            break;
                        case 'weekly': {
                            const weekdays = (record.weekdays ?? []).map((day) => day >= 1 && day <= 7
                                ? t(`command.schedule.weekday.${day}`)
                                : String(day)).join(', ');
                            rule = t('command.schedule.rule.weekly', {
                                weekdays, time: record.time ?? '', timeZone: record.timeZone ?? '',
                            });
                            break;
                        }
                        case 'cron':
                            rule = t('command.schedule.rule.cron', {
                                expression: record.expression ?? '', timeZone: record.timeZone ?? '',
                            });
                            break;
                        default:
                            rule = t('command.schedule.rule.at', { at: record.scheduledAt });
                            break;
                    }
                    return `${rule} · ${prompt} (${state})`;
                });
                return { kind: 'success', text: `${t('command.schedule.title')}\n${lines.join('\n')}` };
            }
            catch (error) {
                options.logger.warn(`schedule listing unavailable: ${String(error)}`);
                return {
                    kind: 'error',
                    text: t('command.error.scheduleFallback'),
                };
            }
        },
    });
    commands.register({
        name: 'model',
        description: 'Switch this session\u2019s model (bare opens the picker); /model <provider>/<model> switches directly',
        usage: '<provider/model>',
        category: 'system',
        buttonLabel: t('command.cmd.model.label'),
        handler: async (invocation) => {
            const raw = invocation.rawInput.trim();
            if (raw === '') {
                if (options.llm !== undefined) {
                    // A bare /model (or the panel button) opens the picker INSIDE
                    // the panel state machine.
                    await options.pushPanel(invocation.chatId, { kind: 'picker', picker: 'model', page: 0 });
                    return { kind: 'success', text: '' };
                }
                // No catalog: fall back to the text display. The session-switched model
                // (via /model, dsh web parity) wins over the live agent's static
                // options (which a switch does NOT mutate); otherwise the deployment
                // default.
                const live = options.liveAgent(invocation.chatId);
                const switched = sessionSelection(live?.ctx)?.current;
                const liveSelection = switched !== undefined
                    ? { provider: switched.provider, model: switched.model }
                    : live !== undefined &&
                        live.options?.provider !== undefined &&
                        live.options?.model !== undefined
                        ? { provider: live.options.provider, model: live.options.model }
                        : undefined;
                const selection = liveSelection ?? options.agentDefaultModel?.currentSelection();
                if (selection === undefined) {
                    return {
                        kind: 'error',
                        text: t('command.error.modelSelectionUnavailable'),
                    };
                }
                const effort = selection.reasoningEffort === undefined
                    ? ''
                    : t('status.effortSuffix', { effort: selection.reasoningEffort });
                return {
                    kind: 'success',
                    text: t('command.info.modelLine', {
                        selection: `${selection.provider} · ${selection.model}`,
                        effort,
                    }),
                };
            }
            if (options.isWorking(invocation.chatId)) {
                return { kind: 'error', text: t('command.error.turnRunning') };
            }
            const parsed = parseModelArg(raw);
            if (!parsed.ok)
                return { kind: 'error', text: parsed.error };
            const selected = await options.selectModel(invocation.chatId, parsed.selection);
            return {
                kind: 'success',
                text: t('command.info.modelSet', {
                    selection: `${selected.provider} · ${selected.model}`,
                }),
            };
        },
    });
    commands.register({
        name: 'mode',
        description: 'Choose the Agent mode for a new conversation (standard, Codex, Claude Code, or a custom preset)',
        usage: '[preset]',
        category: 'system',
        buttonLabel: t('command.cmd.mode.label'),
        handler: async (invocation) => {
            const preset = invocation.rawInput.trim();
            if (preset === '') {
                if (options.agentPresets === undefined) {
                    return { kind: 'error', text: t('panel.action.agentPresetUnavailable') };
                }
                await options.pushPanel(invocation.chatId, {
                    kind: 'picker',
                    picker: 'agent-preset',
                    page: 0,
                });
                return { kind: 'success', text: '' };
            }
            return options.selectAgentPreset(invocation.chatId, preset);
        },
    });
    commands.register({
        name: 'export',
        description: 'Export this chat’s session log as a file',
        category: 'system',
        buttonLabel: t('command.cmd.export.label'),
        handler: async (invocation) => {
            const sessionId = options.sessionMap.get(invocation.chatId);
            if (sessionId === undefined) {
                return { kind: 'error', text: t('command.error.exportNoSession') };
            }
            if (options.readSession === undefined) {
                return {
                    kind: 'error',
                    text: t('command.error.exportUnavailable'),
                };
            }
            try {
                const log = await options.readSession(sessionId);
                const transcript = buildSessionExport(log.events);
                const fileName = `session-${sessionId}.md`;
                await options.transport.sendFile(invocation.chatId, fileName, new TextEncoder().encode(transcript));
                return {
                    kind: 'success',
                    text: t('command.info.exportedEvents', { count: log.events.length, file: fileName }),
                };
            }
            catch (error) {
                options.logger.warn(`session export failed: ${String(error)}`);
                const detail = String(error);
                const scopeHint = detail.includes('im:resource') ? t('inbound.unavailableUploadScope') : '';
                return { kind: 'error', text: t('command.error.exportFailed', { detail }) + scopeHint };
            }
        },
    });
    commands.register({
        name: 'sessions',
        description: 'List saved sessions and act on one in this chat',
        category: 'session',
        buttonLabel: t('command.cmd.sessions.label'),
        handler: async (invocation) => {
            // The panel state machine owns the session list/detail flow.
            await options.pushPanel(invocation.chatId, { kind: 'sessions', archived: false });
            return { kind: 'success', text: '' };
        },
    });
    commands.register({
        name: 'resume',
        description: 'Resume a saved session (bare opens the session list to pick one)',
        usage: '<id>',
        category: 'session',
        buttonLabel: t('command.cmd.resume.label'),
        // The Sessions button owns the list/detail flow; a separate resume
        // button is redundant (user report).
        hiddenFromPanel: true,
        handler: async (invocation) => {
            const target = invocation.rawInput.trim();
            if (target === '') {
                await options.pushPanel(invocation.chatId, { kind: 'sessions', archived: false });
                return { kind: 'success', text: '' };
            }
            const result = await options.resumeSession(invocation.chatId, target);
            return result;
        },
    });
    // /clear and /new share one handler: start a fresh conversation. The old
    // session is NOT deleted — it stays saved and resumable (/sessions) — so
    // the reset never destroys user data (content-integrity rule).
    const startFresh = async (invocation) => {
        if (options.isWorking(invocation.chatId)) {
            return { kind: 'error', text: t('command.error.turnRunning') };
        }
        if (options.sessionMap.get(invocation.chatId) === undefined) {
            return { kind: 'error', text: t('command.error.nothingToClear') };
        }
        await options.sessionMap.remint(invocation.chatId);
        options.resetChat(invocation.chatId);
        return {
            kind: 'success',
            text: t('command.info.newConversation'),
        };
    };
    commands.register({
        name: 'clear',
        description: 'Start a fresh conversation (previous session stays saved)',
        category: 'session',
        buttonLabel: t('command.cmd.clear.label'),
        // /new IS the panel button; /clear stays a slash-only alias (the two
        // commands are the same action — duplicate buttons confuse (user report)).
        hiddenFromPanel: true,
        handler: startFresh,
    });
    commands.register({
        name: 'new',
        description: 'Start a new conversation (alias of /clear)',
        category: 'session',
        buttonLabel: t('command.cmd.new.label'),
        handler: startFresh,
    });
    for (const spec of HARNESS_COMMANDS) {
        commands.register({
            name: spec.name,
            description: spec.description,
            ...(spec.usage === undefined ? {} : { usage: spec.usage }),
            category: 'system',
            buttonLabel: t(spec.buttonLabelKey),
            handler: async (invocation) => {
                // A bare /goal /feedback opens the panel text-input card (matching
                // the panel palette button). /compact stays direct: it is a harness
                // command, and the panel's confirm button also invokes this handler
                // with an empty arg — routing a bare /compact to the confirm view
                // would re-open the confirm view instead of running the compaction.
                if (invocation.rawInput.trim() === '' &&
                    (spec.name === 'goal' || spec.name === 'feedback')) {
                    await options.pushPanel(invocation.chatId, { kind: 'input', command: spec.name });
                    return { kind: 'success', text: '' };
                }
                if (options.isWorking(invocation.chatId)) {
                    return { kind: 'error', text: t('command.error.turnRunning') };
                }
                if (options.executeCommand === undefined) {
                    return {
                        kind: 'error',
                        text: t('command.error.cmdUnavailableRegistry', { name: spec.name }),
                    };
                }
                const agent = await options.ensureAgent(invocation.chatId);
                const result = await options.executeCommand(agent, `/${spec.name}${invocation.rawInput}`);
                if (result !== undefined)
                    return result;
                return {
                    kind: 'error',
                    text: t('command.error.cmdUnavailableDeployment', { name: spec.name }),
                };
            },
        });
    }
    // /permission: typed presets pass through to the harness command; a bare
    // /permission (or the panel button) opens the preset picker card so the
    // user can actually choose — the bare harness command only reports.
    commands.register({
        name: 'permission',
        description: 'Switch the permission preset — sandbox mode + approval policy',
        usage: '<preset>',
        category: 'system',
        buttonLabel: t('command.cmd.permission.label'),
        handler: async (invocation) => {
            const raw = invocation.rawInput.trim();
            if (raw !== '')
                return runHarnessCommand(options, invocation, 'permission');
            if (options.isWorking(invocation.chatId)) {
                return { kind: 'error', text: t('command.error.turnRunning') };
            }
            if (options.permissionPresets === undefined) {
                // Degraded: no picker data source — fall back to the harness report.
                options.logger.warn('[feishu] permissionPresets service unavailable; /permission degraded to report');
                return runHarnessCommand(options, invocation, 'permission');
            }
            // The picker renders INSIDE the panel state machine.
            await options.pushPanel(invocation.chatId, {
                kind: 'picker',
                picker: 'permission',
                page: 0,
            });
            return { kind: 'success', text: '' };
        },
    });
    // /plan: `off` and message forms pass through; a bare /plan (or the
    // panel button) TOGGLES plan mode through ctx.planMode — pressing it
    // again leaves plan mode (user report: bare /plan only ever entered).
    commands.register({
        name: 'plan',
        description: 'Enter or leave plan mode (bare toggles; /plan on|off sets it)',
        usage: '[on|off]',
        category: 'system',
        buttonLabel: t('command.cmd.plan.label'),
        handler: async (invocation) => {
            const raw = invocation.rawInput.trim();
            // A bare /plan toggles plan mode; /plan on|off sets it explicitly. The
            // surface handles on/off directly — deferring a bare arg to the harness
            // echoed it as a message (the `/plan on` bug). An unrecognized arg still
            // falls back to the harness.
            const explicit = raw === 'on' ? true : raw === 'off' ? false : undefined;
            if (explicit === undefined && raw !== '') {
                return runHarnessCommand(options, invocation, 'plan');
            }
            if (options.isWorking(invocation.chatId)) {
                return { kind: 'error', text: t('command.error.turnRunning') };
            }
            const planMode = options.planMode;
            if (planMode === undefined) {
                // Degraded: no controller — fall back to the harness behavior.
                options.logger.warn('[feishu] planMode service unavailable; bare /plan degraded to harness behavior');
                return runHarnessCommand(options, invocation, 'plan');
            }
            const agent = await options.ensureAgent(invocation.chatId);
            const state = planMode.get(agent);
            const target = explicit ?? !(state.pending ?? state.active);
            const outcome = planMode.set(agent, target);
            return { kind: 'success', text: planModeResultText(target, outcome) };
        },
    });
}
