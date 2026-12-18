/**
 * Panel action context: the capability surface a panel action may use.
 *
 * The Bridge implements this seam (see `bridge.ts` → `panelContext()`);
 * actions depend only on the interface, never on Bridge internals, so each
 * action is unit-testable with a fake context and the dispatch stays
 * decoupled from the surface implementation.
 *
 * @module @dsh-feishu/dsh-feishu/panel/actions/PanelAction
 */
export {};
