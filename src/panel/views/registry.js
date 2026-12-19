/**
 * Panel view wiring: register every view state in one place.
 *
 * @module @dsh-feishu/dsh-feishu/panel/views/registry
 */
import { PanelViewRegistry } from './PanelViewState.js';
import { AgentPresetPickerViewState, ConfirmViewState, InputViewState, MenuViewState, ModelPickerViewState, PermissionPickerViewState, RepoPickerViewState, SessionDetailViewState, SessionHistoryViewState, SessionsViewState, WorkspaceDetailViewState, WorkspacePickerViewState, WorkspaceRemoveConfirmViewState, } from './PanelViewStates.js';
/** Build the panel view registry with every registered view state. */
export function buildPanelViewRegistry() {
    const registry = new PanelViewRegistry();
    for (const state of [
        new MenuViewState(),
        new InputViewState(),
        new ConfirmViewState(),
        new SessionsViewState(),
        new SessionDetailViewState(),
        new SessionHistoryViewState(),
        new RepoPickerViewState(),
        new WorkspacePickerViewState(),
        new WorkspaceDetailViewState(),
        new WorkspaceRemoveConfirmViewState(),
        new ModelPickerViewState(),
        new AgentPresetPickerViewState(),
        new PermissionPickerViewState(),
    ]) {
        registry.register(state);
    }
    return registry;
}
