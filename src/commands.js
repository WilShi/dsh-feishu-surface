/**
 * Surface command registry: plugin-owned slash commands plus the DSH
 * passthrough fallback.
 *
 * Every command declares a button label and category so the control panel
 * can render the full command set as buttons (everything-is-a-card); the
 * button and the slash line execute the same handler.
 *
 * @module @dsh-feishu/dsh-feishu/commands
 */
/**
 * Parse a slash line: `/name rest`. Not a command when the line does not
 * start with `/` or the name is empty.
 * @param line - the trimmed message text.
 * @returns the parsed command, or `undefined`.
 */
export function parseSlash(line) {
    if (!line.startsWith('/'))
        return undefined;
    const match = /^\/([A-Za-z0-9_-]+)([\s\S]*)$/.exec(line);
    if (match === null || match[1] === undefined)
        return undefined;
    return { name: match[1].toLowerCase(), rawInput: match[2] ?? '' };
}
/**
 * Resolve a deliberately small set of exact, natural-language shortcuts to
 * surface commands. Exact matching keeps ordinary prompts such as "help me
 * refactor this" on the agent path while making the common mobile entry
 * points discoverable without remembering slash syntax.
 *
 * @param {string} line - mention-stripped inbound text.
 * @returns {{ name: string, rawInput: string } | undefined} the mapped command.
 */
export function parseQuickAction(line) {
    const key = line.trim().toLocaleLowerCase();
    const command = QUICK_ACTIONS[key];
    return command === undefined ? undefined : { name: command, rawInput: '' };
}
/** @type {Readonly<Record<string, string>>} */
const QUICK_ACTIONS = Object.freeze({
    help: 'panel',
    menu: 'panel',
    panel: 'panel',
    '帮助': 'panel',
    '菜单': 'panel',
    '面板': 'panel',
    '操作面板': 'panel',
    '工作区': 'workspaces',
    '切换工作区': 'workspaces',
    '选择工作区': 'workspaces',
    '添加工作区': 'workspaces',
    '新建工作区': 'workspaces',
    '会话': 'sessions',
    '会话列表': 'sessions',
    '会话管理': 'sessions',
    '切换会话': 'sessions',
    '新会话': 'new',
    '新对话': 'new',
    '模型': 'model',
    '切换模型': 'model',
    '权限': 'permission',
    '权限设置': 'permission',
    '计划模式': 'plan',
    '提醒': 'schedule',
    '状态': 'status',
    '插件状态': 'feishu-status',
    '停止': 'cancel',
    '导出会话': 'export',
    workspaces: 'workspaces',
    sessions: 'sessions',
    'new chat': 'new',
    model: 'model',
    mode: 'mode',
    '\u6a21\u5f0f': 'mode',
    '\u667a\u80fd\u4f53\u6a21\u5f0f': 'mode',
    '\u5207\u6362\u6a21\u5f0f': 'mode',
    permissions: 'permission',
    status: 'status',
});
/** An ordered command registry. */
export class CommandRegistry {
    byName = new Map();
    order = [];
    /** Register a command; a duplicate name replaces the previous entry. */
    register(command) {
        if (!this.byName.has(command.name))
            this.order.push(command);
        this.byName.set(command.name, command);
    }
    /** All commands, in registration order. */
    list() {
        return this.order;
    }
    /** One command by name, or `undefined`. */
    find(name) {
        return this.byName.get(name);
    }
}
