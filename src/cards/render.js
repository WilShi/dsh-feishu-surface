/**
 * Card rendering: pure functions that turn session events into Feishu card
 * JSON. No I/O here — the streaming manager owns the card pipeline and the
 * transport owns the wire.
 *
 * Layout mirrors DSH web (feedback-driven): a chronological sequence of
 * one-line rows — think rows and tool rows — each with an expand button,
 * then the complete output at the bottom, then the execution status and the
 * button area. Every row carries a stable id so a button tap can open that
 * exact row's details card.
 *
 * @module @dsh-feishu/dsh-feishu/cards/render
 */
import { basename } from 'node:path';
import { t } from '../i18n/index.js';
import { markdownToElements } from './markdown.js';
import { toolRowTitle } from './tool-summary.js';
/** Header template color per status. `stopped` uses amber — the DSH web
 *  warning semantic for interrupted work (StateDot warning). */
const STATUS_TEMPLATE = {
    // wathet is Lark's soft default blue — prettier than the flat `blue`
    // while staying "in progress"; the terminal colors stay semantic.
    working: 'wathet',
    done: 'green',
    error: 'red',
    stopped: 'orange',
};
/** Longest card body we ever send; the Feishu card cap is ~109KB. */
export const MAX_CARD_CHARS = 60_000;
/** Conservative serialized-card ceiling below Feishu's platform limit. */
export const MAX_CARD_BYTES = 90_000;
/** Maximum timeline rows rendered on one card. */
export const MAX_CARD_ROWS = 40;
/** Maximum produced-file buttons retained on one card. */
export const MAX_PRODUCED_FILES = 20;
/** Longest reasoning text kept per think row (the live line is one-liner). */
export const MAX_THINK_CHARS = 2000;
/**
 * Projects per picker card page (the button-based fallback, used only when
 * the project list exceeds the dropdown option cap).
 */
export const REPO_PAGE_SIZE = 8;
/**
 * Hard cap on `select_static` option count for the repo dropdown. Feishu
 * caps select options around this (botmux's `JUMP_PAGE_MAX_OPTIONS`); above
 * it we fall back to the numbered-button list.
 */
export const REPO_SELECT_MAX_OPTIONS = 50;
/**
 * The path of a project relative to the repoRoot it lives under, or the
 * full path when no root contains it. Repos named generically (`source`,
 * `backend`) are only meaningful through their parent path — the picker
 * shows relative paths always (feedback).
 */
export function repoRelativePath(project, roots) {
    let best;
    for (const root of roots) {
        const normalized = root.replace(/[/\\]+$/, '');
        if (project.path === normalized || project.path.startsWith(`${normalized}/`)) {
            if (best === undefined || normalized.length > best.length) {
                best = normalized;
            }
        }
    }
    if (best === undefined)
        return project.path;
    const rel = project.path.slice(best.length).replace(/^[/\\]+/, '');
    return rel === '' ? project.path : rel;
}
/**
 * Dropdown label for one project: `<relative path> (branch)` — always the
 * repoRoot-relative path, not the bare basename (feedback).
 */
export function repoOptionLabel(project, roots) {
    const rel = repoRelativePath(project, roots);
    return `${rel} (${project.branch})${project.type === 'worktree' ? ' [worktree]' : ''}`;
}
/**
 * Build the interactive repo-picker card. With up to
 * {@link REPO_SELECT_MAX_OPTIONS} projects, selection is a `select_static`
 * dropdown placed DIRECTLY inside an `action` container (botmux pattern:
 * Feishu silently drops form/select/input controls inside a `form` in this
 * card layout, but a select inside an `action` renders and fires a card
 * callback whose `option` field carries the chosen value; the select's own
 * `value` carries the `{kind:'repo-pick'}` marker). Beyond the cap, the card
 * falls back to numbered project buttons with pagination.
 * @param projects - candidate projects (recursively scanned).
 * @param roots - repoRoots, used to show relative paths in labels.
 * @param page - zero-based page index (button fallback only).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildRepoPickerCard(projects, roots, page = 0) {
    const elements = [
        {
            tag: 'markdown',
            content: t('card.repo.pickerIntro'),
        },
        { tag: 'hr' },
    ];
    if (projects.length > 0 && projects.length <= REPO_SELECT_MAX_OPTIONS) {
        // Dropdown primary (botmux `repo_switch` pattern): the select lives
        // inside an `action` container, not a `form`.
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'select_static',
                    placeholder: { tag: 'plain_text', content: t('card.repo.placeholder') },
                    options: projects.map((project, index) => ({
                        text: {
                            tag: 'plain_text',
                            content: `${index + 1}. ${repoOptionLabel(project, roots)}`,
                        },
                        value: project.path,
                    })),
                    value: { kind: 'repo-pick' },
                },
            ],
        });
    }
    else if (projects.length > REPO_SELECT_MAX_OPTIONS) {
        const start = page * REPO_PAGE_SIZE;
        const pageProjects = projects.slice(start, start + REPO_PAGE_SIZE);
        const buttons = pageProjects.map((project, index) => ({
            tag: 'button',
            text: {
                tag: 'plain_text',
                content: `${start + index + 1}. ${repoOptionLabel(project, roots)}`,
            },
            value: { kind: 'repo-pick', path: project.path },
        }));
        if (buttons.length > 0) {
            elements.push({ tag: 'action', actions: buttons });
        }
        const hasPrev = page > 0;
        const hasNext = start + pageProjects.length < projects.length;
        if (hasPrev || hasNext) {
            const nav = [];
            if (hasPrev)
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.prev') },
                    value: { kind: 'repo-page', page: String(page - 1) },
                });
            if (hasNext)
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.next') },
                    value: { kind: 'repo-page', page: String(page + 1) },
                });
            elements.push({ tag: 'action', actions: nav });
        }
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('card.repo.title') }, template: 'wathet' },
        elements,
    };
}
/** The static card a picker becomes once a project is chosen (no actions, so
 *  further taps do nothing — the picker is consumed). */
export function buildRepoPickedCard(path) {
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('card.repo.pickedTitle') },
            template: 'green',
        },
        elements: [
            { tag: 'markdown', content: t('card.repo.pickedBody', { path }) },
            { tag: 'note', elements: [{ tag: 'plain_text', content: t('card.repo.note') }] },
        ],
    };
}
/**
 * The path of a workspace relative to the root it lives under, or the full
 * path when no root contains it. Mirrors {@link repoRelativePath} but for
 * ordinary workspace directories (non-Git folders included): a workspace is
 * only meaningful through its parent path, so the picker shows the
 * root-relative path whenever one root contains it.
 * @param workspace - one workspace entry ({name, path, root}).
 * @param roots - candidate roots used to relativize the label.
 * @returns the root-relative path, or the full path as a fallback.
 */
export function workspaceRelativePath(workspace, roots = [workspace.root]) {
    let best;
    for (const root of roots) {
        const normalized = root.replace(/[/\\]+$/, '');
        const pathKey = workspace.path.replaceAll('\\', '/');
        const rootKey = normalized.replaceAll('\\', '/');
        if (pathKey === rootKey || pathKey.startsWith(`${rootKey}/`)) {
            if (best === undefined || normalized.length > best.length) {
                best = normalized;
            }
        }
    }
    if (best === undefined)
        return workspace.path;
    const rel = workspace.path.slice(best.length).replace(/^[/\\]+/, '');
    return rel === '' ? workspace.path : rel;
}
/**
 * Dropdown/button label for one workspace: the root-relative path (or the
 * full path when outside every root), always ending with the workspace name
 * so generically-named parents still read clearly. The current working
 * directory is marked with a trailing ✓ (Windows path-case tolerant).
 * @param workspace - one workspace entry ({name, path, root}).
 * @param roots - candidate roots used to relativize the label.
 * @param currentCwd - the chat's current working directory, if any.
 * @returns the display label for one option/button.
 */
export function workspaceOptionLabel(workspace, roots, currentCwd) {
    if (workspace.registered) {
        const state = workspace.status === 'missing-dir' ? ' ⚠' : '';
        const current = currentCwd !== undefined && workspace.path.toLowerCase() === currentCwd.toLowerCase() ? ' ✓' : '';
        return `${workspace.name} · ${workspace.path}${state}${current}`;
    }
    const rel = workspaceRelativePath(workspace, roots);
    const isNested = rel !== workspace.name && rel !== workspace.path;
    const label = isNested ? `${workspace.name} (${rel})` : rel;
    const isCurrent = currentCwd !== undefined && workspace.path.toLowerCase() === currentCwd.toLowerCase();
    return isCurrent ? `${label} ✓` : label;
}
/**
 * Build the interactive workspace-picker card: ordinary workspace directories
 * (non-Git folders included). With up to {@link REPO_SELECT_MAX_OPTIONS}
 * entries, selection is a `select_static` dropdown placed DIRECTLY inside an
 * `action` container (the repo-picker/botmux pattern — a select inside a
 * `form` is silently dropped in this v1 layout); the select's own `value`
 * carries the `{kind:'workspace-pick'}` marker and the chosen workspace path
 * arrives in the callback's `option` field. Beyond the cap the card falls
 * back to 8 numbered workspace buttons per page with prev/next navigation
 * carrying `{kind:'workspace-page', page}` payloads. Distinct from the repo
 * picker: action kinds are `workspace-pick`/`workspace-page`, never the
 * repo kinds.
 * @param workspaces - candidate workspace entries ({name, path, root}).
 * @param currentCwd - the chat's current working directory, if any (marked ✓).
 * @param roots - candidate roots used to show relative paths in labels.
 * @param page - zero-based page index (button fallback only).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildWorkspacePickerCard(workspaces, currentCwd, roots, page = 0, options = {}) {
    const query = options.query?.trim() ?? '';
    const normalizedQuery = query.toLocaleLowerCase();
    const visibleWorkspaces = normalizedQuery === ''
        ? workspaces
        : workspaces.filter((workspace) => workspace.name.toLocaleLowerCase().includes(normalizedQuery) ||
            workspace.path.toLocaleLowerCase().includes(normalizedQuery));
    const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path;
    const byPath = new Map(workspaces.map((workspace) => [pathKey(workspace.path), workspace]));
    const favoritePaths = options.favoritePaths ?? [];
    const recentPaths = options.recentPaths ?? [];
    const quickButtons = (paths, kind) => paths
        .map((path) => byPath.get(pathKey(path)))
        .filter((workspace) => workspace !== undefined)
        .slice(0, 5)
        .map((workspace) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: `${kind === 'favorite' ? '★ ' : ''}${workspace.name || basename(workspace.path)}` },
        value: { kind: 'workspace-pick', path: workspace.path },
    }));
    const elements = [
        {
            tag: 'markdown',
            content: workspaces.some((workspace) => workspace.registered)
                ? t('card.workspace.registryIntro')
                : t('card.workspace.pickerIntro'),
        },
    ];
    if (currentCwd !== undefined) {
        elements.push({
            tag: 'note',
            elements: [{ tag: 'plain_text', content: t('card.workspace.current', { path: currentCwd }) }],
        });
    }
    const favoriteButtons = query === '' ? quickButtons(favoritePaths, 'favorite') : [];
    if (favoriteButtons.length > 0) {
        elements.push({ tag: 'markdown', content: t('card.workspace.favorites') });
        elements.push({ tag: 'action', actions: favoriteButtons });
    }
    const favoriteKeys = new Set(favoritePaths.map(pathKey));
    const recentButtons = query === ''
        ? quickButtons(recentPaths.filter((path) => !favoriteKeys.has(pathKey(path))), 'recent')
        : [];
    if (recentButtons.length > 0) {
        elements.push({ tag: 'markdown', content: t('card.workspace.recent') });
        elements.push({ tag: 'action', actions: recentButtons });
    }
    const utilityActions = [
        {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.workspace.add') },
            type: 'primary',
            value: actionValue({ kind: 'workspace-add' }),
        },
        {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.workspace.find') },
            value: actionValue({ kind: 'workspace-find' }),
        },
        {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.workspace.otherPath') },
            value: actionValue({ kind: 'command', name: 'cd' }),
        },
    ];
    if (currentCwd !== undefined) {
        utilityActions.push({
            tag: 'button',
            text: {
                tag: 'plain_text',
                content: favoritePaths.some((path) => pathKey(path) === pathKey(currentCwd))
                    ? t('card.workspace.unfavoriteCurrent')
                    : t('card.workspace.favoriteCurrent'),
            },
            value: actionValue({ kind: 'workspace-favorite-toggle', path: currentCwd }),
        });
    }
    elements.push({ tag: 'action', actions: utilityActions }, { tag: 'hr' });
    if (visibleWorkspaces.length === 0) {
        elements.push({
            tag: 'note',
            elements: [{
                    tag: 'plain_text',
                    content: query === '' ? t('card.workspace.none') : t('card.workspace.noMatch', { query }),
                }],
        });
    }
    else if (visibleWorkspaces.length <= REPO_SELECT_MAX_OPTIONS) {
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'select_static',
                    placeholder: { tag: 'plain_text', content: t('card.workspace.placeholder') },
                    options: visibleWorkspaces.map((workspace, index) => ({
                        text: {
                            tag: 'plain_text',
                            content: `${index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`,
                        },
                        value: workspace.path,
                    })),
                    value: { kind: 'workspace-pick' },
                },
            ],
        });
    }
    else {
        const start = page * REPO_PAGE_SIZE;
        const pageWorkspaces = visibleWorkspaces.slice(start, start + REPO_PAGE_SIZE);
        const buttons = pageWorkspaces.map((workspace, index) => ({
            tag: 'button',
            text: {
                tag: 'plain_text',
                content: `${start + index + 1}. ${workspaceOptionLabel(workspace, roots, currentCwd)}`,
            },
            value: { kind: 'workspace-pick', path: workspace.path },
        }));
        if (buttons.length > 0) {
            elements.push({ tag: 'action', actions: buttons });
        }
        const hasPrev = page > 0;
        const hasNext = start + pageWorkspaces.length < visibleWorkspaces.length;
        if (hasPrev || hasNext) {
            const nav = [];
            if (hasPrev)
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.prev') },
                    value: { kind: 'workspace-page', page: String(page - 1) },
                });
            if (hasNext)
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.next') },
                    value: { kind: 'workspace-page', page: String(page + 1) },
                });
            elements.push({ tag: 'action', actions: nav });
        }
    }
    const registered = visibleWorkspaces.filter((workspace) => workspace.registered && workspace.workspaceId !== undefined);
    if (registered.length > 0) {
        elements.push({ tag: 'hr' }, {
            tag: 'action',
            actions: [
                {
                    tag: 'select_static',
                    placeholder: { tag: 'plain_text', content: t('card.workspace.managePlaceholder') },
                    options: registered.slice(0, REPO_SELECT_MAX_OPTIONS).map((workspace) => ({
                        text: { tag: 'plain_text', content: workspace.name },
                        value: workspace.workspaceId,
                    })),
                    value: { kind: 'workspace-inspect' },
                },
            ],
        });
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('card.workspace.title') }, template: 'wathet' },
        elements,
    };
}

/** Build one authoritative DSH workspace's management detail card. */
export function buildWorkspaceDetailCard(workspace, currentCwd) {
    if (workspace === undefined) {
        return {
            config: { wide_screen_mode: true },
            header: { title: { tag: 'plain_text', content: t('card.workspace.detailTitle') }, template: 'wathet' },
            elements: [{ tag: 'markdown', content: t('card.workspace.unknown') }],
        };
    }
    const isCurrent = currentCwd !== undefined && workspace.path.toLowerCase() === currentCwd.toLowerCase();
    const status = workspace.status === 'missing-dir'
        ? t('card.workspace.statusMissing')
        : t('card.workspace.statusOk');
    const actions = [];
    if (!isCurrent && workspace.status !== 'missing-dir') {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.workspace.switch') },
            type: 'primary',
            value: actionValue({ kind: 'workspace-pick', path: workspace.path }),
        });
    }
    actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.workspace.rename') },
        value: actionValue({ kind: 'workspace-rename', workspaceId: workspace.workspaceId }),
    }, {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.workspace.remove') },
        value: actionValue({ kind: 'workspace-remove', workspaceId: workspace.workspaceId }),
    });
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('card.workspace.detailTitle') }, template: 'wathet' },
        elements: [
            {
                tag: 'markdown',
                content: [
                    `**${stripAngleBrackets(workspace.name)}**${isCurrent ? ` · ${t('card.workspace.currentMark')}` : ''}`,
                    `\`${workspace.path}\``,
                    t('card.workspace.sessionCount', { count: workspace.sessionCount ?? 0 }),
                    status,
                ].join('\n'),
            },
            { tag: 'hr' },
            { tag: 'action', actions },
        ],
    };
}
/** Encode a surface action as a button value payload (kind + extra fields). */
export function actionValue(action) {
    const value = {};
    for (const [key, entry] of Object.entries(action)) {
        if (entry !== undefined)
            value[key] = String(entry);
    }
    return value;
}
/** The button rows appended by status: row 1 = state actions (working →
 *  stop; done → copy/retry/panel; error → retry/panel), row 2 = the row
 *  view toggle when the turn has rows. Two rows keep each action row short
 *  on mobile. */
function statusButtonRows(status, hasRows, collapsed) {
    const actions = [];
    if (status === 'working') {
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.button.stopTurn') },
            type: 'danger',
            value: actionValue({ kind: 'stop' }),
        });
        // Keep navigation distinct from stop: its button routes through the
        // mobile handler and is allowed while the original turn continues.
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.button.panel') },
            value: { kind: 'mobile-open' },
        });
    }
    else {
        if (status === 'done') {
            actions.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('card.button.copy') },
                value: actionValue({ kind: 'copy' }),
            });
        }
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.button.retry') },
            value: actionValue({ kind: 'retry' }),
        });
        actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.button.panel') },
            value: { ...actionValue({ kind: 'panel' }), mobileOrigin: 'reply' },
        });
    }
    const rows = [{ tag: 'action', actions }];
    if (hasRows) {
        rows.push({
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: {
                        tag: 'plain_text',
                        content: collapsed ? t('card.button.expand') : t('card.button.collapse'),
                    },
                    type: 'default',
                    value: actionValue({ kind: 'toggle-rows' }),
                },
            ],
        });
    }
    return rows;
}
/**
 * Truncate text to `maxChars`, keeping the newest tail (botmux behavior:
 * long output should preserve the latest lines, which is what the user is
 * waiting on). The marker is prepended so the newest content stays at the
 * end of the rendered card.
 * @param text - full text.
 * @param maxChars - maximum returned length.
 * @returns the tail of `text`, or the full text when short enough.
 */
export function truncateTail(text, maxChars = MAX_CARD_CHARS) {
    if (text.length <= maxChars)
        return text;
    const marker = `… (truncated ${text.length - maxChars} chars)\n`;
    const keep = maxChars - marker.length;
    if (keep < 1)
        return `…${text.slice(0, Math.max(1, maxChars - 1))}`;
    return `${marker}${text.slice(-keep)}`;
}
/** Truncate text to `maxChars`, keeping the head (for thinking/args). */
export function truncateHead(text, maxChars) {
    if (text.length <= maxChars)
        return text;
    return `${text.slice(0, maxChars)}…`;
}
/** Strip angle brackets from text interpolated into inline `<font>` spans so
 *  untrusted model output cannot inject card markup. */
export function stripAngleBrackets(text) {
    return text.replaceAll('<', '').replaceAll('>', '');
}
/** Extract the plain text of an assembled assistant message. */
export function assistantText(blocks) {
    return blocks
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
}
/** The one-line display text of a row, DSH web style. */
export function rowLine(row) {
    if (row.kind === 'think') {
        // Always "Thinking" — a live latest-line would flicker through
        // throttled card patches; the full text lives in the expand card.
        return t('card.row.thinking');
    }
    if (row.kind === 'steering') {
        // A steered user message injected into the running turn. The line shows
        // the compact label + a preview; the full text lives in the expand card.
        const preview = truncateTail(row.text, QUEUE_PREVIEW_CHARS).replace(/\n+/g, ' ');
        return t('card.row.steerLine', { preview });
    }
    const icon = row.status === 'running' ? '🔧' : row.status === 'done' ? '✅' : '❌';
    return truncateHead(`${icon} ${toolRowTitle(row.name)} · ${row.summary}`, 500);
}
/**
 * The minimal collapsed sequence for a turn: row names joined with
 * ` → ` (`think → bash → read`). Think rows read "think", tool rows read
 * their tool name. The full sequence is shown — no truncation.
 */
export function collapseSequence(rows) {
    const visible = rows.slice(-MAX_CARD_ROWS);
    const names = visible.map((row) => {
        if (row.kind === 'think')
            return t('card.sequence.think');
        if (row.kind === 'steering')
            return t('card.sequence.steer');
        return truncateHead(row.name, 80);
    });
    const prefix = rows.length > visible.length ? `… ${rows.length - visible.length} · ` : '';
    return truncateHead(prefix + names.map(stripAngleBrackets).join(' → '), 4_000);
}
/** One card row: the line text plus its expand button (opens row details). */
function rowElement(row) {
    const line = stripAngleBrackets(rowLine(row));
    return {
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'default',
        columns: [
            {
                tag: 'column',
                width: 'weighted',
                weight: 1,
                vertical_align: 'center',
                elements: [{ tag: 'div', text: { tag: 'lark_md', content: line } }],
            },
            {
                tag: 'column',
                width: 'auto',
                vertical_align: 'center',
                elements: [
                    {
                        tag: 'button',
                        text: { tag: 'plain_text', content: '⋯' },
                        type: 'default',
                        value: actionValue({ kind: 'row-details', id: row.id }),
                    },
                ],
            },
        ],
    };
}
/** Compact token count: 517 / 12.2K / 517K / 1.2M (one decimal under three
 *  digits), mirroring the web `StatsLine.formatTokens`. */
function formatTokenCount(n) {
    const scaled = (v) => v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
    if (n < 1_000)
        return String(n);
    if (n < 1_000_000)
        return `${scaled(n / 1_000)}K`;
    return `${scaled(n / 1_000_000)}M`;
}
/**
 * Build the terminal stats line for a session-scoped stats snapshot. Returns
 * `|`-separated groups of exact counted fields only (no timing): counts,
 * tokens + cache, and context occupancy. Empty string when there is no
 * activity or no stats provided.
 *
 * Gated on actual token activity for the token group (a session whose steps
 * all settled without billing shows its counts without a zero-token group),
 * and omits the context group when either value is unknown. Counts render
 * only when the session has recorded turns/steps.
 */
export function statsGrouperText(stats) {
    if (stats === undefined)
        return '';
    const groups = [];
    if (stats.stepCount > 0) {
        const counts = [
            t('card.stats.turns', { count: stats.turnCount }),
            t('card.stats.steps', { count: stats.stepCount }),
        ];
        if (stats.toolCount > 0)
            counts.push(t('card.stats.tools', { count: stats.toolCount }));
        groups.push(counts.join(' · '));
    }
    const usage = stats.tokenUsage;
    const billedInput = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    if (billedInput > 0 || usage.outputTokens > 0) {
        const cacheHit = billedInput > 0 ? Math.round((usage.cacheReadTokens / billedInput) * 100) : 0;
        const tokenGroup = t('card.stats.tokens', {
            input: formatTokenCount(billedInput),
            output: formatTokenCount(usage.outputTokens),
        });
        groups.push(cacheHit > 0 ? t('card.stats.cache', { percent: cacheHit, tokens: tokenGroup }) : tokenGroup);
    }
    if (stats.contextWindow !== undefined &&
        stats.currentContextTokens !== undefined &&
        stats.currentContextTokens > 0) {
        const percent = Math.min(100, Math.round((stats.currentContextTokens / stats.contextWindow) * 100));
        groups.push(t('card.stats.context', { percent }));
    }
    return groups.join(' | ');
}
/**
 * Build the card JSON for one snapshot. Element order: think/tool rows
 * (chronological, all of them) → complete output at the bottom (markdown
 * rendered) → status → buttons. Mirrors DSH web's message flow.
 * @param snapshot - title, content, rows, and status.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildCard(snapshot) {
    const elements = [];
    const collapsed = snapshot.collapsed ?? false;
    const visibleRows = snapshot.rows.slice(-MAX_CARD_ROWS);
    if (collapsed && visibleRows.length > 0) {
        // The minimal sequence, one line: `think → bash → read → …`.
        elements.push({ tag: 'markdown', content: collapseSequence(snapshot.rows) });
    }
    else {
        for (const row of visibleRows) {
            elements.push(rowElement(row));
        }
    }
    if (elements.length > 0 && snapshot.content.trim() !== '') {
        elements.push({ tag: 'hr' });
    }
    const body = truncateTail(snapshot.content, 45_000).trim();
    if (body !== '') {
        elements.push(...markdownToElements(body));
    }
    const stopping = snapshot.stopRequested === true && snapshot.status === 'working';
    if (snapshot.status !== 'working' || stopping || elements.length === 0) {
        elements.push({ tag: 'hr' });
        if (snapshot.status === 'working') {
            // In-progress state stays a visible markdown line (the user is waiting
            // on it); terminal states move to a quiet `note` — the header template
            // color already carries the semantic.
            elements.push({
                tag: 'markdown',
                content: stopping ? t('card.status.line.stopping') : t('card.status.line.working'),
            });
        }
        else {
            const terminalNote = snapshot.status === 'error'
                ? t('card.status.note.error')
                : snapshot.status === 'stopped'
                    ? t('card.status.note.stopped')
                    : t('card.status.note.done');
            elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: terminalNote }] });
            // The failure reason, surfaced as a readable line instead of the dead
            // "see the card for details" — a MISSING_CREDENTIAL tells the admin
            // exactly what to fix; an unknown error stays the raw message.
            if (snapshot.status === 'error' && snapshot.errorText !== undefined) {
                elements.push({ tag: 'markdown', content: snapshot.errorText });
            }
            // On a failed turn offer a one-tap "Export log" so the user can forward
            // the dsh-feishu log to the admin (English label — no i18n yet).
            if (snapshot.status === 'error') {
                elements.push({
                    tag: 'action',
                    actions: [
                        {
                            tag: 'button',
                            text: { tag: 'plain_text', content: t('card.button.exportLog') },
                            type: 'default',
                            value: { kind: 'send-log' },
                        },
                    ],
                });
            }
        }
    }
    // Turn-produced files: render a `📎 Produced` chip row on the TERMINAL card
    // (done/stopped/error — after the content, once the turn has settled). Each
    // chip is a button that sends the file to the chat (send-produced action).
    const produced = (snapshot.producedPaths ?? [])
        .filter((path) => typeof path === 'string' && path.length > 0 && path.length <= 2_048)
        .slice(0, MAX_PRODUCED_FILES);
    if (snapshot.status !== 'working' && produced.length > 0) {
        elements.push({ tag: 'hr' });
        elements.push({
            tag: 'markdown',
            content: t('card.details.produced'),
        });
        const producedButtons = produced.map((path) => ({
                tag: 'button',
                text: { tag: 'plain_text', content: truncateHead(basename(path), 80) },
                type: 'primary',
                value: { kind: 'send-produced', path },
            }));
        for (let index = 0; index < producedButtons.length; index += 5)
            elements.push({ tag: 'action', actions: producedButtons.slice(index, index + 5) });
    }
    // Session stats line: on the TERMINAL card, a compact `|`-separated line of
    // exact counted fields (counts + tokens + cache + context occupancy). No
    // timing group — the host cannot see the web's `node.timing`. Rendered only
    // when there is activity; omitted while working / with no stats.
    const statsText = statsGrouperText(snapshot.sessionStats);
    if (snapshot.status !== 'working' && statsText !== '') {
        elements.push({ tag: 'hr' });
        elements.push({ tag: 'markdown', content: statsText });
    }
    // Two button rows: row 1 = state actions (Stop / Copy·Retry·Panel), row 2
    // = the row view toggle — one row of 4 wrapped awkwardly on mobile.
    elements.push(...statusButtonRows(snapshot.status, visibleRows.length > 0, collapsed));
    const card = {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: truncateHead(snapshot.title, 80) },
            template: STATUS_TEMPLATE[snapshot.status],
        },
        // v1 layout (root elements, no schema field): the only layout that
        // supports the interactive action buttons (schema 2.0 rejects `action`).
        elements,
    };
    if (new TextEncoder().encode(JSON.stringify(card)).byteLength <= MAX_CARD_BYTES)
        return card;
    // Last-resort safety net for adversarially large row ids/metadata. Keep the
    // answer tail and core controls instead of letting Feishu reject the card.
    const compactBody = truncateTail(snapshot.content, 30_000).trim();
    return {
        ...card,
        elements: [
            ...(compactBody === '' ? [] : [{ tag: 'markdown', content: compactBody }]),
            { tag: 'note', elements: [{ tag: 'plain_text', content: t('card.status.note.done') }] },
            ...statusButtonRows(snapshot.status, false, true),
        ],
    };
}
/**
 * Wrap text in a fenced code block for a Feishu markdown element. If the
 * content itself contains a longer backtick run, the fence lengthens so the
 * block cannot close early.
 * @param text - code text.
 * @param lang - fence language tag (e.g. `json`), or empty for none.
 * @returns fenced markdown.
 */
function fencedCode(text, lang = '') {
    let fence = '```';
    while (text.includes(fence))
        fence += '`';
    return `${fence}${lang}\n${text.replace(/\n+$/, '')}\n${fence}`;
}
/** Pretty-print JSON args for the IN block; raw text when unparseable. */
function formatArgs(args) {
    try {
        const parsed = JSON.parse(args);
        return JSON.stringify(parsed, null, 2);
    }
    catch {
        return args;
    }
}
/**
 * Build the details card for one row, opened by its ⋯ button: a think row
 * shows the full reasoning in a code block; a tool row shows the formatted
 * JSON input in a `json` code block and the result in a code block.
 * @param row - the row to expand.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildRowDetailsCard(row) {
    const elements = [];
    if (row.kind === 'steering') {
        const text = row.text.trim();
        elements.push({
            tag: 'markdown',
            content: text === ''
                ? t('card.details.emptySteered')
                : fencedCode(truncateHead(text, MAX_CARD_CHARS)),
        });
    }
    else if (row.kind === 'think') {
        const text = row.text.trim();
        elements.push({
            tag: 'markdown',
            content: text === ''
                ? t('card.details.noReasoning')
                : fencedCode(truncateHead(text, MAX_CARD_CHARS)),
        });
    }
    else {
        elements.push({
            tag: 'markdown',
            content: `${row.status === 'error' ? '❌' : '✅'} **${toolRowTitle(row.name)}** — ${row.name}`,
        });
        if (row.args !== '') {
            elements.push({
                tag: 'markdown',
                content: `${t('card.details.input')}\n${fencedCode(truncateHead(formatArgs(row.args), 25_000), 'json')}`,
            });
        }
        if (row.result !== '') {
            elements.push({
                tag: 'markdown',
                content: `${t('card.details.output')}\n${fencedCode(truncateHead(row.result, 25_000))}`,
            });
        }
        if (row.args === '' && row.result === '') {
            elements.push({ tag: 'markdown', content: t('card.details.empty') });
        }
    }
    return {
        config: { wide_screen_mode: true },
        header: {
            title: {
                tag: 'plain_text',
                content: row.kind === 'steering'
                    ? t('card.details.title.steer')
                    : row.kind === 'think'
                        ? t('card.details.title.think')
                        : t('card.details.title.tool', { name: truncateHead(toolRowTitle(row.name), 80) }),
            },
            template: 'wathet',
        },
        elements,
    };
}
/** Command buttons per panel page (Feishu wraps the row; the repo-picker
 *  button fallback uses the same 8-per-page pattern). */
export const PANEL_PAGE_SIZE = 8;
/**
 * Paginate the panel command palette. Commands are grouped by category in
 * input order; a category header precedes its first button (and rides to the
 * next page when the break lands between the header and that button, so a
 * page never shows an unlabeled command group).
 * @param commands - panel commands (already grouped by category).
 * @param pageSize - buttons per page.
 * @returns pages of entries (headers + buttons).
 */
export function panelPages(commands, pageSize = PANEL_PAGE_SIZE) {
    // Group commands into whole category blocks (header + its buttons). A
    // category is NEVER split across pages — the page boundary falls between
    // blocks, and a block larger than the page size simply takes its own page
    // (user report: '⚙️ System' must not be torn apart).
    const blocks = [];
    let block = [];
    let lastCategory;
    for (const command of commands) {
        if (command.category !== lastCategory) {
            if (block.length > 0)
                blocks.push(block);
            block = [{ type: 'header', label: command.category }];
            lastCategory = command.category;
        }
        block.push({ type: 'button', name: command.name, label: command.buttonLabel });
    }
    if (block.length > 0)
        blocks.push(block);
    // Pack whole blocks into pages; only start a new page when the NEXT block
    // would overflow the page size.
    const pages = [];
    let page = [];
    let buttons = 0;
    for (const next of blocks) {
        const nextButtons = next.filter((entry) => entry.type === 'button').length;
        if (buttons > 0 && buttons + nextButtons > pageSize) {
            pages.push(page);
            page = [];
            buttons = 0;
        }
        page.push(...next);
        buttons += nextButtons;
    }
    if (page.length > 0)
        pages.push(page);
    return pages;
}
/** Category icon per panel group, making sections scannable. */
/** Capitalize a category id for display ('session' → '🧩 Session'). */
function categoryLabel(category) {
    // Known categories come from the catalog; an unknown id keeps the
    // capitalized fallback so a future category still renders labeled.
    if (category === 'session')
        return t('panel.category.session');
    if (category === 'chat')
        return t('panel.category.chat');
    if (category === 'config')
        return t('panel.category.config');
    if (category === 'diagnostics')
        return t('panel.category.diagnostics');
    if (category === 'system')
        return t('panel.category.system');
    const name = category === '' ? category : `${category.charAt(0).toUpperCase()}${category.slice(1)}`;
    return name;
}
/**
 * Build the control-panel card: a standing operation surface the user can
 * click without typing a slash command. The first action row carries the
 * core buttons (Stop while running / Retry / Copy); below it the full
 * command palette — every registered surface command as a button, grouped by
 * category and paginated (everything-is-a-card: the button executes the same
 * handler as the slash line).
 * @param statusLine - a short current-state line for the panel body.
 * @param running - whether a turn is actively running (show Stop).
 * @param commands - the full command palette (registration order).
 * @param page - zero-based palette page.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildPanelCard(statusLine, running, commands = [], page = 0, dashboard) {
    const core = [];
    if (running) {
        core.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.panel.stopTurn') },
            type: 'danger',
            value: actionValue({ kind: 'stop' }),
        });
    }
    core.push({
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.panel.retryLast') },
        value: actionValue({ kind: 'retry' }),
    }, {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.panel.copyLast') },
        value: actionValue({ kind: 'copy' }),
    }, {
        tag: 'button',
        text: { tag: 'plain_text', content: t('card.panel.refresh') },
        value: actionValue({ kind: 'panel-refresh' }),
    });
    const elements = [{ tag: 'markdown', content: statusLine }];
    // Dashboard header (menu root): current session plus up to three recent
    // one-tap switches. The data is loaded by MenuViewState.
    if (dashboard?.current !== undefined) {
        const title = truncateHead((dashboard.current.title ?? '').trim() || t('common.untitled'), 80);
        elements.push({
            tag: 'markdown',
            content: '**' + t('panel.dashboard.current') + '**\n**' + stripAngleBrackets(title) + '** · `' + dashboard.current.sessionId + '`',
        });
    }
    if (Array.isArray(dashboard?.recent) && dashboard.recent.length > 0) {
        elements.push({ tag: 'markdown', content: '**' + t('panel.dashboard.recent') + '**' });
        elements.push({
            tag: 'action',
            actions: dashboard.recent.slice(0, 3).map((row) => ({
                tag: 'button',
                text: { tag: 'plain_text', content: truncateHead((row.title ?? '').trim() || t('common.untitled'), 40) },
                value: actionValue({
                    kind: 'session-switch',
                    sessionId: row.sessionId,
                    ...(row.cwd !== undefined ? { cwd: row.cwd } : {}),
                }),
            })),
        });
    }
    elements.push({ tag: 'hr' }, { tag: 'action', actions: core });
    if (commands.length > 0) {
        const pages = panelPages(commands);
        const total = pages.length;
        const index = Math.min(Math.max(page, 0), total - 1);
        const entries = pages[index] ?? [];
        // Quiet page indicator — a note, not another bold line.
        elements.push({
            tag: 'note',
            elements: [{
                    tag: 'plain_text',
                    content: t('panel.menu.page', { current: index + 1, total }),
                }],
        });
        const pageButtons = [];
        // Each category renders as its own block: the header markdown line
        // followed by THAT category's button row — headers must never stack
        // before all buttons (user report: '🧩 Session' / '💬 Chat' with nothing
        // between them).
        const flushButtons = () => {
            if (pageButtons.length > 0) {
                elements.push({ tag: 'action', actions: [...pageButtons] });
                pageButtons.length = 0;
            }
        };
        for (const entry of entries) {
            if (entry.type === 'header') {
                flushButtons();
                elements.push({ tag: 'markdown', content: `**${categoryLabel(entry.label)}**` });
            }
            else {
                pageButtons.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: entry.label },
                    value: actionValue({ kind: 'command', name: entry.name }),
                });
            }
        }
        flushButtons();
        if (total > 1) {
            const nav = [];
            if (index > 0) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.prevFull') },
                    value: actionValue({ kind: 'panel-page', page: String(index - 1) }),
                });
            }
            if (index < total - 1) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.nextFull') },
                    value: actionValue({ kind: 'panel-page', page: String(index + 1) }),
                });
            }
            elements.push({ tag: 'action', actions: nav });
        }
    }
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('panel.title') },
            template: 'wathet',
        },
        elements,
    };
}
/**
 * A panel text-input card: a root-level v1 `form` with ONE `input` plus a
 * `form_submit` button (botmux v1 schema, verified on device — the form
 * holds ONLY input+button; labels stay outside, or the whole card renders
 * empty), followed by a Back action row. The submit callback carries
 * `formValue[fieldName]` and the command marker in `value`.
 */
export function buildInputCard(options) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: options.title }, template: 'wathet' },
        elements: [
            { tag: 'markdown', content: options.hint },
            { tag: 'hr' },
            {
                tag: 'form',
                name: 'panel-input',
                elements: [
                    {
                        tag: 'input',
                        name: options.fieldName,
                        placeholder: { tag: 'plain_text', content: options.placeholder },
                    },
                    {
                        tag: 'button',
                        text: { tag: 'plain_text', content: options.submitLabel },
                        type: 'primary',
                        // Feishu requires a name for form-container buttons (ErrCode
                        // 200530, user-tested).
                        name: 'panel-input-submit',
                        action_type: 'form_submit',
                        value: actionValue({
                            kind: 'panel-input-submit',
                            command: options.command,
                            ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
                            ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
                        }),
                    },
                ],
            },
        ],
    };
}
/** One destructive-action confirmation card (panel confirm sub-view). */
export function buildConfirmCard(options) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: options.title }, template: 'wathet' },
        elements: [
            { tag: 'markdown', content: options.message },
            { tag: 'hr' },
            {
                tag: 'action',
                actions: [
                    {
                        tag: 'button',
                        text: { tag: 'plain_text', content: options.confirmLabel },
                        type: 'primary',
                        value: actionValue({
                            kind: options.kind ?? 'panel-confirm',
                            command: options.command,
                            ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
                        }),
                    },
                ],
            },
        ],
    };
}
/**
 * A pure-information panel sub-view card (no interactive controls — e.g. a
 * text-input step that awaits the next chat message, or a notice). Feishu's
 * v1 layout rejects `form`/`input` (HTTP 400 on send — user-tested), so
 * text entry goes through the chat message instead.
 */
export function buildPanelNoticeCard(options) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: options.title }, template: 'wathet' },
        elements: [{ tag: 'markdown', content: options.hint }, { tag: 'hr' }],
    };
}
/**
 * The inbound-file receipt card: posted when a user sends a file message
 * (or a bare attachment message registered as pending — inbound-wait-
 * instruction). The file bytes are saved under the chat's working directory
 * (`<cwd>/.dsh_feishu/attachments/…`) and the card shows the path so the
 * user knows where it landed; the agent receives the path too and reads the
 * file with its workspace tools. Each file posts its OWN card — the running
 * `count` (1, 2, …) tells the user how many files are awaiting an
 * instruction; the previous cards stay in chat history. NO action buttons:
 * the single interaction model is "send an instruction".
 * @param name - the file display name.
 * @param savedPath - the real on-disk path, when the save succeeded.
 * @param count - the number of files pending an instruction (1 for a single
 *   file message; N for the N-th bare attachment awaiting follow-up).
 */
export function buildInboundFileCard(name, savedPath, count = 1) {
    const pendingLine = count > 1 ? `\n\n${t('card.file.pending', { count })}` : '';
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('card.file.receivedTitle') },
            template: 'blue',
        },
        elements: [
            {
                tag: 'markdown',
                content: savedPath === undefined
                    ? `${t('card.file.tellUnsaved', { name })}${pendingLine}`
                    : `${t('card.file.tellSaved', { name, path: savedPath })}${pendingLine}`,
            },
        ],
    };
}
/**
 * A busy/operating placeholder card (NO buttons — blocks mis-taps while an
 * async panel operation runs). Posted FIRST in the callback so the panel
 * always carries an immediate patch (Lark otherwise restores the pre-click
 * card while the work awaits — the root of the "panel reverts mid-action"
 * bugs).
 */
export function buildPanelBusyCard(title) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: title }, template: 'wathet' },
        elements: [{ tag: 'markdown', content: t('panel.operating') }],
    };
}
/**
 * A pure-information RESULT card (no buttons/inputs — the final outcome of a
 * panel action posts as a NEW card, per the panel principle: intermediate
 * steps live in the panel card, results leave it as an inert card).
 */
export function buildResultCard(title, text, error = false) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: title }, template: error ? 'red' : 'green' },
        elements: [{ tag: 'markdown', content: text }],
    };
}
/**
 * Build the `/permission` preset picker card: one row per switchable preset
 * (label + description) with a Select button; the current preset is marked
 * ★ and offers no button. Mirrors the sessions picker's proven v1
 * `column_set` row layout.
 * @param presets - the switchable presets, declaration order.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildPermissionPickerCard(presets) {
    const elements = [
        {
            tag: 'markdown',
            content: t('panel.permission.intro'),
        },
        { tag: 'hr' },
    ];
    const current = presets.find((preset) => preset.current);
    if (presets.length === 0) {
        elements.push({ tag: 'markdown', content: t('panel.permission.noneConfigured') });
        return {
            config: { wide_screen_mode: true },
            header: {
                title: { tag: 'plain_text', content: t('panel.permission.title') },
                template: 'wathet',
            },
            elements,
        };
    }
    // A single-choice dropdown (repo-picker pattern: select_static DIRECTLY
    // inside an `action` container — v1 cards drop it inside a `form`). The
    // select's own `value` carries the {kind:'permission-pick'} marker and the
    // chosen preset arrives in the callback's `option` field. `initial_option`
    // preselects the current preset; a `custom` effective state (not in the
    // table) cannot be preselected, so the placeholder shows instead.
    const currentName = current?.name;
    const optionValues = new Set(presets.map((preset) => preset.name));
    const canPreselect = currentName !== undefined && optionValues.has(currentName);
    elements.push({
        tag: 'action',
        actions: [
            {
                tag: 'select_static',
                placeholder: { tag: 'plain_text', content: t('panel.permission.placeholder') },
                ...(canPreselect ? { initial_option: currentName } : {}),
                options: presets.map((preset) => ({
                    text: { tag: 'plain_text', content: preset.label },
                    value: preset.name,
                })),
                value: actionValue({ kind: 'permission-pick' }),
            },
        ],
    });
    // The current preset stays visible even when it is `custom` (no option).
    elements.push({
        tag: 'note',
        elements: [
            {
                tag: 'plain_text',
                content: current === undefined
                    ? t('panel.permission.noneSelected')
                    : t('card.currentNote', { label: current.label }),
            },
        ],
    });
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('panel.permission.title') },
            template: 'wathet',
        },
        elements,
    };
}
/** Agent-mode rows per page. */
export const AGENT_PRESET_PAGE_SIZE = 8;
/**
 * Build the Agent mode picker. Every healthy preset can be selected; broken
 * presets stay visible with their diagnostic so configuration problems never
 * disappear silently. Switching modes starts a new conversation and retains
 * the previous session.
 */
export function buildAgentPresetPickerCard(presets, page = 0) {
    const elements = [
        { tag: 'markdown', content: t('panel.agentPreset.intro') },
        { tag: 'hr' },
    ];
    if (presets.length === 0) {
        elements.push({ tag: 'markdown', content: t('panel.agentPreset.noneConfigured') });
    }
    else {
        const total = Math.max(1, Math.ceil(presets.length / AGENT_PRESET_PAGE_SIZE));
        const index = Math.min(Math.max(page, 0), total - 1);
        const start = index * AGENT_PRESET_PAGE_SIZE;
        for (const preset of presets.slice(start, start + AGENT_PRESET_PAGE_SIZE)) {
            const state = preset.current
                ? t('panel.agentPreset.current')
                : preset.broken !== undefined
                    ? t('panel.agentPreset.broken')
                    : '';
            const detail = preset.broken ?? preset.description ?? t('panel.agentPreset.noDescription');
            elements.push({
                tag: 'markdown',
                content: `**${stripAngleBrackets(preset.label)}**${state === '' ? '' : ` · ${state}`}\n${stripAngleBrackets(detail)}`,
            });
            if (!preset.current && preset.broken === undefined) {
                elements.push({
                    tag: 'action',
                    actions: [{
                            tag: 'button',
                            text: { tag: 'plain_text', content: t('panel.agentPreset.select') },
                            type: 'primary',
                            value: actionValue({ kind: 'agent-preset-pick', preset: preset.id }),
                        }],
                });
            }
        }
        if (total > 1) {
            const nav = [];
            if (index > 0) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.prevFull') },
                    value: actionValue({ kind: 'agent-preset-page', page: String(index - 1) }),
                });
            }
            if (index < total - 1) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.nextFull') },
                    value: actionValue({ kind: 'agent-preset-page', page: String(index + 1) }),
                });
            }
            elements.push({ tag: 'action', actions: nav });
        }
    }
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('panel.agentPreset.title') },
            template: 'wathet',
        },
        elements,
    };
}
/** Model buttons per page in the >50-option fallback. */
export const MODEL_PAGE_SIZE = 8;
/**
 * Build the /model picker card: a dropdown of the available models
 * (selection = `provider/model`), preselecting the current one, with a
 * quiet note spelling out the current model. Beyond the select option cap
 * it falls back to paginated Select buttons (repo-picker pattern).
 * @param options - the model catalog (provider/model entries).
 * @param currentSelection - the current `provider/model`, or `undefined`.
 * @param page - zero-based page index (button fallback only).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildModelPickerCard(options, currentSelection, page = 0) {
    const elements = [
        {
            tag: 'markdown',
            content: t('panel.model.intro'),
        },
        { tag: 'hr' },
    ];
    const current = options.find((option) => option.current);
    if (options.length === 0) {
        elements.push({
            tag: 'markdown',
            content: t('panel.model.noneConfigured'),
        });
    }
    else if (options.length <= REPO_SELECT_MAX_OPTIONS) {
        const canPreselect = currentSelection !== undefined && options.some((option) => option.value === currentSelection);
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'select_static',
                    placeholder: { tag: 'plain_text', content: t('panel.model.placeholder') },
                    ...(canPreselect ? { initial_option: currentSelection } : {}),
                    options: options.map((option) => ({
                        text: { tag: 'plain_text', content: option.label },
                        value: option.value,
                    })),
                    value: actionValue({ kind: 'model-pick' }),
                },
            ],
        });
    }
    else {
        const total = Math.ceil(options.length / MODEL_PAGE_SIZE);
        const index = Math.min(Math.max(page, 0), total - 1);
        const start = index * MODEL_PAGE_SIZE;
        const pageOptions = options.slice(start, start + MODEL_PAGE_SIZE);
        const buttons = pageOptions.map((option) => ({
            tag: 'button',
            text: { tag: 'plain_text', content: option.label },
            value: actionValue({ kind: 'model-pick', selection: option.value }),
        }));
        if (buttons.length > 0)
            elements.push({ tag: 'action', actions: buttons });
        if (total > 1) {
            const nav = [];
            if (index > 0) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.prev') },
                    value: actionValue({ kind: 'model-page', page: String(index - 1) }),
                });
            }
            if (index < total - 1) {
                nav.push({
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.page.next') },
                    value: actionValue({ kind: 'model-page', page: String(index + 1) }),
                });
            }
            elements.push({ tag: 'action', actions: nav });
        }
    }
    elements.push({
        tag: 'note',
        elements: [
            {
                tag: 'plain_text',
                content: current === undefined
                    ? currentSelection === undefined
                        ? t('panel.model.noneSelected')
                        : t('card.currentNote', { label: currentSelection })
                    : t('card.currentNote', { label: current.label }),
            },
        ],
    });
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('panel.model.title') }, template: 'wathet' },
        elements,
    };
}
/**
 * Build the approval card for one `approval/request`: the tool and the
 * asker's reason, with Allow-once / Reject buttons. The card is a standalone
 * interaction (not part of the streaming-card state machine).
 * @param toolName - the tool the approval is about.
 * @param reason - the asker's human-readable explanation, or undefined.
 * @param requestId - the approval request id echoed in the button values.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildApprovalCard(toolName, reason, requestId, mention = '') {
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('card.approval.neededTitle') },
            template: 'orange',
        },
        elements: [
            {
                tag: 'markdown',
                content: reason === undefined || reason === ''
                    ? mention + t('card.approval.wantRunPlain', { tool: stripAngleBrackets(toolName) })
                    : mention +
                        t('card.approval.wantRunReason', {
                            tool: stripAngleBrackets(toolName),
                            reason: stripAngleBrackets(reason),
                        }),
            },
            { tag: 'hr' },
            {
                tag: 'action',
                actions: [
                    {
                        tag: 'button',
                        text: { tag: 'plain_text', content: t('card.approval.allowOnce') },
                        type: 'primary',
                        value: actionValue({ kind: 'approval', decision: 'allow', id: requestId }),
                    },
                    {
                        tag: 'button',
                        text: { tag: 'plain_text', content: t('card.approval.reject') },
                        type: 'danger',
                        value: actionValue({ kind: 'approval', decision: 'reject', id: requestId }),
                    },
                ],
            },
        ],
    };
}
/** The static card an approval card becomes once a decision is made (no
 *  buttons — further taps do nothing). */
export function buildApprovalDecidedCard(outcome) {
    const label = outcome === 'allowed-once'
        ? t('card.approval.outcome.allowedOnce')
        : outcome === 'rejected'
            ? t('card.approval.outcome.rejected')
            : outcome === 'unavailable'
                ? t('card.approval.outcome.unavailable')
                : t('card.approval.outcome.cancelled');
    return {
        config: { wide_screen_mode: true },
        header: {
            title: { tag: 'plain_text', content: t('card.approval.doneTitle') },
            template: 'wathet',
        },
        elements: [{ tag: 'note', elements: [{ tag: 'plain_text', content: label }] }],
    };
}
/**
 * Build the question card for one `AskUserQuestionItem`. Single-select
 * questions answer on the first option tap; multi-select questions toggle
 * options (re-posted with checkmarks) and confirm via a Submit button;
 * free-text questions (no options) ask the user to reply with a message.
 * @param question - the question to display (its id is echoed in the button
 *   values — the bridge prefixes it into the registry key).
 * @param selected - currently selected option labels (multi-select re-post).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildQuestionCard(question, selected = [], mention = '') {
    const planReview = question.intent?.kind === 'plan-review' &&
        question.detail !== undefined &&
        question.multiSelect === false &&
        question.options.length <= 2 &&
        question.options.some((option) => option.label === question.intent.approve);
    const title = question.header === undefined || question.header.trim() === ''
        ? planReview ? t('card.question.planReviewTitle') : t('card.question.title')
        : truncateHead(stripAngleBrackets(question.header.trim()), 80);
    const detail = question.detail === undefined || question.detail === ''
        ? ''
        : `\n\n${truncateHead(stripAngleBrackets(question.detail), 20_000)}`;
    const elements = [
        {
            tag: 'markdown',
            content: `${mention}**${truncateHead(stripAngleBrackets(question.question), 2_000)}**${detail}`,
        },
        { tag: 'hr' },
    ];
    if (question.options.length === 0) {
        elements.push({
            tag: 'markdown',
            content: t('card.question.freeTextHint'),
        });
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.question.cancel') },
                    type: 'default',
                    value: actionValue({ kind: 'question-cancel', id: question.id }),
                },
            ],
        });
        return {
            config: { wide_screen_mode: true },
            header: {
                title: { tag: 'plain_text', content: title },
                template: planReview ? 'orange' : 'wathet',
            },
            elements,
        };
    }
    const described = question.options.filter((option) => option.description !== undefined && option.description !== '');
    if (described.length > 0) {
        elements.push({
            tag: 'markdown',
            content: described
                .map((option) => `**${stripAngleBrackets(option.label)}** — ${truncateHead(stripAngleBrackets(option.description ?? ''), 1_000)}`)
                .join('\n\n'),
        });
    }
    const buttons = question.options.map((option) => {
        const isSelected = selected.includes(option.label);
        const isApproval = planReview && option.label === question.intent.approve;
        return {
            tag: 'button',
            text: {
                tag: 'plain_text',
                content: isSelected
                    ? t('card.question.selectedOption', { label: option.label })
                    : option.label,
            },
            type: isSelected || isApproval ? 'primary' : planReview ? 'danger' : 'default',
            value: question.multiSelect
                ? actionValue({ kind: 'question-toggle', id: question.id, option: option.label })
                : actionValue({ kind: 'question', id: question.id, answer: option.label }),
        };
    });
    for (let index = 0; index < buttons.length; index += 5) {
        elements.push({ tag: 'action', actions: buttons.slice(index, index + 5) });
    }
    if (question.multiSelect) {
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.question.submit') },
                    type: 'primary',
                    value: actionValue({ kind: 'question-submit', id: question.id }),
                },
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.question.cancel') },
                    type: 'default',
                    value: actionValue({ kind: 'question-cancel', id: question.id }),
                },
            ],
        });
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: title }, template: planReview ? 'orange' : 'wathet' },
        elements,
    };
}
/** The static card a question card becomes once answered (no buttons). */
export function buildQuestionAnsweredCard(question, answer) {
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('card.question.title') }, template: 'wathet' },
        elements: [
            { tag: 'markdown', content: `**${stripAngleBrackets(question)}**` },
            {
                tag: 'note',
                elements: [{ tag: 'plain_text', content: t('card.question.answeredNote', { answer }) }],
            },
        ],
    };
}
/** The connection line label per state — resolved at CALL time so the
 *  active locale's wording is used (a module-load lookup would freeze the
 *  default locale before `apply()` configures it). */
function connectionLabel(connection) {
    return t(`card.status.conn.${connection}`);
}
/**
 * Build the `/feishu-status` diagnostic card: app id, live connection
 * state, session count, and last inbound activity — the health of the
 * surface at a glance.
 * @param view - the current status snapshot.
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildStatusCard(view) {
    const last = view.lastInboundAt === undefined
        ? t('card.status.never')
        : new Date(view.lastInboundAt).toISOString();
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: t('card.status.title') }, template: 'wathet' },
        elements: [
            {
                tag: 'markdown',
                content: [
                    t('card.status.app', { appId: view.appId }),
                    t('card.status.connection', { state: connectionLabel(view.connection) }),
                    t('card.status.sessions', { count: view.sessionCount }),
                    t('card.status.lastInbound', { time: last }),
                ].join('\n'),
            },
        ],
    };
}
/** Longest item preview shown on a queue card. */
export const QUEUE_PREVIEW_CHARS = 200;
/** Longest preview folded into a queue-card header. */
const QUEUE_HEADER_CHARS = 40;
/** Catalog key per non-queued lifecycle state (message-queue). */
const QUEUE_STATUS_TITLE = {
    editing: 'card.queue.title.editing',
    steering: 'card.queue.title.steering',
    steered: 'card.queue.title.steered',
    sent: 'card.queue.title.sent',
    removed: 'card.queue.title.removed',
};
/** The catalog key of the status marker shown on a terminal/in-progress
 *  queue card. */
const QUEUE_STATUS_MARKER = {
    steering: 'card.queue.marker.steering',
    steered: 'card.queue.marker.steered',
    sent: 'card.queue.marker.sent',
    removed: 'card.queue.marker.removed',
};
/**
 * Build ONE queue item's dedicated card (message-queue): a card per queued
 * message, a state machine per card — no shared "N queued" card and no
 * recall/re-post single-card invariant. The card renders the item's preview
 * plus the actions (only while `queued`) or the lifecycle marker (steering /
 * steered / sent / removed). The inline edit form is shown only in the
 * `editing` state: a single `input` + a `form_submit` Submit + a Cancel
 * button, with NO `default_value` (the verified `buildInputCard` shape — a
 * `default_value` on the input is what produced the Feishu 400).
 * @param item - the queue item to render.
 * @param running - whether a turn is currently running (Steer availability).
 * @returns Feishu interactive card JSON (v1 layout).
 */
export function buildQueueItemCard(item, running) {
    const title = item.status === 'queued'
        ? `⏳ ${truncateTail(item.text, QUEUE_HEADER_CHARS)}`
        : `⏳ ${t(QUEUE_STATUS_TITLE[item.status])}`;
    const elements = [];
    const marker = QUEUE_STATUS_MARKER[item.status];
    if (marker !== undefined)
        elements.push({ tag: 'markdown', content: t(marker) });
    if (!running && item.status === 'queued') {
        elements.push({
            tag: 'markdown',
            content: t('card.queue.steerUnavailable'),
        });
    }
    elements.push({ tag: 'markdown', content: truncateTail(item.text, QUEUE_PREVIEW_CHARS) });
    elements.push({ tag: 'hr' });
    if (item.status === 'queued') {
        const buttons = [];
        if (running) {
            buttons.push({
                tag: 'button',
                text: { tag: 'plain_text', content: t('card.queue.steerButton') },
                value: actionValue({ kind: 'queue-steer', id: item.id }),
            });
        }
        buttons.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.queue.edit') },
            value: actionValue({ kind: 'queue-edit', id: item.id }),
        });
        buttons.push({
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.queue.remove') },
            type: 'default',
            value: actionValue({ kind: 'queue-remove', id: item.id }),
        });
        elements.push({ tag: 'action', actions: buttons });
    }
    else if (item.status === 'editing') {
        // The edit form holds ONLY input + form_submit (botmux v1 rule — other
        // elements render the whole card empty); the Cancel button lives in its
        // own action row OUTSIDE the form (same split as buildInputCard).
        elements.push({
            tag: 'form',
            name: 'queue-edit',
            elements: [
                {
                    tag: 'input',
                    name: 'text',
                    placeholder: { tag: 'plain_text', content: t('card.queue.editPlaceholder') },
                },
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.queue.submit') },
                    type: 'primary',
                    // Feishu requires a name for form-container buttons (ErrCode 200530).
                    name: 'queue-edit-submit',
                    action_type: 'form_submit',
                    value: actionValue({ kind: 'queue-edit-submit', id: item.id }),
                },
            ],
        });
        elements.push({
            tag: 'action',
            actions: [
                {
                    tag: 'button',
                    text: { tag: 'plain_text', content: t('card.queue.cancel') },
                    type: 'default',
                    value: actionValue({ kind: 'queue-edit-cancel', id: item.id }),
                },
            ],
        });
    }
    return {
        config: { wide_screen_mode: true },
        header: { title: { tag: 'plain_text', content: title }, template: 'wathet' },
        elements,
    };
}
