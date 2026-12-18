/**
 * Panel view context: the capability surface one panel view state needs to
 * render its card.
 *
 * The Bridge implements this seam (see `bridge.ts` → `panelViewContext()`);
 * view states depend only on the interface, never on Bridge internals. Each
 * business helper hides one data source (session list, project scan, model
 * catalog, …) so a view state stays a pure renderer.
 *
 * @module @dsh-feishu/dsh-feishu/panel/views/PanelViewContext
 */
export {};
