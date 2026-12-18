/**
 * Panel view state + registry (Strategy): one state per panel view.
 *
 * A view state owns two things the old `renderPanelView` switch spread across
 * the Bridge:
 *   - `asyncData`: whether rendering needs async data (the controller posts a
 *     `⏳ Loading…` placeholder first — the callback-patch guarantee);
 *   - `render`: the card for the view, through the {@link PanelViewContext}
 *     seam.
 *
 * The registry maps a view KEY → state and answers the controller's two
 * questions (`isAsync`, `render`). The key is the view kind, except pickers
 * where it includes the picker subtype (`picker:repo` / `picker:model` /
 * `picker:permission`) so each picker is its own state (Open/Closed: a new
 * picker is one state class + one `register` line — no shared router). The
 * former `panelViewIsAsync` kind list is gone.
 *
 * @module @dsh-feishu/dsh-feishu/panel/views/PanelViewState
 */
/** The registry key for a panel view (kind, or picker subtype). */
export function panelViewKey(view) {
    if (view.kind === 'picker')
        return `picker:${view.picker}`;
    return view.kind;
}
/** Strategy registry: panel view key → view state. */
export class PanelViewRegistry {
    states = new Map();
    /** Register a view state; a duplicate key replaces the previous entry. */
    register(state) {
        this.states.set(state.key, state);
    }
    /** Whether a view renders from async data (controller posts Loading first). */
    isAsync(view) {
        return this.states.get(panelViewKey(view))?.asyncData ?? false;
    }
    /** Render one panel view through its registered state. */
    async render(ctx, chatId, view) {
        const state = this.states.get(panelViewKey(view));
        if (state === undefined) {
            throw new Error(`no panel view state registered for ${panelViewKey(view)}`);
        }
        return state.render(ctx, chatId, view);
    }
}
